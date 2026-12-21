import { MatrixClient, SimpleFsStorageProvider, AutojoinRoomsMixin } from "matrix-bot-sdk";
import express from "express";
import * as dotenv from "dotenv";

dotenv.config();

const homeserverUrl = process.env.MATRIX_HOMESERVER_URL || "https://matrix.org";
const accessToken = process.env.MATRIX_ACCESS_TOKEN;
const port = process.env.PORT || 3000;
const apiSecret = process.env.API_SECRET;
const targetRoomId = process.env.MATRIX_ROOM_ID;
const storagePath = process.env.MATRIX_STORAGE_PATH || "bot.json";
const steamApiKey = process.env.STEAM_API_KEY;
const steamUsersRaw = process.env.STEAM_USERS || "";
const parsedPollInterval = parseInt(process.env.STEAM_POLL_INTERVAL || "60000", 10);
const steamPollInterval = Number.isFinite(parsedPollInterval)
    ? Math.max(15000, parsedPollInterval)
    : 60000;

if (!accessToken || !apiSecret || !targetRoomId) {
    console.error("Missing required environment variables.");
    process.exit(1);
}

const storage = new SimpleFsStorageProvider(storagePath);
const client = new MatrixClient(homeserverUrl, accessToken, storage);
AutojoinRoomsMixin.setupOnClient(client);

const app = express();
app.use(express.json());

type PresenceStatus = "playing" | "stopped";

interface ConfiguredSteamUser {
    steamId: string;
    label?: string;
}

interface SteamPlayerSummary {
    steamid: string;
    personaname?: string;
    communityvisibilitystate?: number;
    gameid?: string;
    gameextrainfo?: string;
}

const steamUsers: ConfiguredSteamUser[] = [];
const lastGameBySteamId = new Map<string, string | null>();
const warnedPrivateProfiles = new Set<string>();

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

async function announcePresence(user: string, game: string, status: PresenceStatus): Promise<void> {
    const message = status === "playing"
        ? `🎮 ${user} is now playing **${game}**`
        : `🛑 ${user} stopped playing **${game}**`;
    const formattedMessage = status === "playing"
        ? `🎮 ${escapeHtml(user)} is now playing <b>${escapeHtml(game)}</b>`
        : `🛑 ${escapeHtml(user)} stopped playing <b>${escapeHtml(game)}</b>`;

    await client.sendMessage(targetRoomId!, {
        msgtype: "m.notice",
        body: message,
        format: "org.matrix.custom.html",
        formatted_body: formattedMessage
    });
}

function parseSteamUsers(raw: string): Array<{ identifier: string; label?: string }> {
    return raw
        .split(/[,\n]+/)
        .map(entry => entry.trim())
        .filter(Boolean)
        .map(entry => {
            const separatorIndex = entry.indexOf(":");
            if (separatorIndex === -1) {
                return { identifier: entry };
            }
            const identifier = entry.slice(0, separatorIndex).trim();
            const label = entry.slice(separatorIndex + 1).trim() || undefined;
            return { identifier, label };
        })
        .filter(entry => entry.identifier.length > 0);
}

async function resolveSteamId(identifier: string, apiKey: string): Promise<string | null> {
    if (/^\d{17}$/.test(identifier)) {
        return identifier;
    }

    const url = new URL("https://api.steampowered.com/ISteamUser/ResolveVanityURL/v1/");
    url.searchParams.set("key", apiKey);
    url.searchParams.set("vanityurl", identifier);

    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) {
        throw new Error(`Steam ResolveVanityURL returned HTTP ${response.status}`);
    }

    const data = await response.json() as {
        response?: { success?: number; steamid?: string; message?: string };
    };
    if (data.response?.success !== 1 || !data.response.steamid) {
        return null;
    }
    return data.response.steamid;
}

async function resolveConfiguredSteamUsers(): Promise<void> {
    const entries = parseSteamUsers(steamUsersRaw);
    if (entries.length === 0) {
        return;
    }
    if (!steamApiKey) {
        console.error("STEAM_USERS is set but STEAM_API_KEY is missing.");
        process.exit(1);
    }

    for (const entry of entries) {
        try {
            const steamId = await resolveSteamId(entry.identifier, steamApiKey);
            if (!steamId) {
                console.error(`Could not resolve Steam user "${entry.identifier}". Use a SteamID64 or a custom profile URL name.`);
                process.exit(1);
            }
            steamUsers.push({ steamId, label: entry.label });
        } catch (e) {
            console.error(`Failed to resolve Steam user "${entry.identifier}":`, e instanceof Error ? e.message : e);
            process.exit(1);
        }
    }
}

async function fetchPlayerSummaries(ids: string[]): Promise<SteamPlayerSummary[]> {
    const players: SteamPlayerSummary[] = [];
    // GetPlayerSummaries accepts at most 100 steamids per request.
    for (let i = 0; i < ids.length; i += 100) {
        const url = new URL("https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/");
        url.searchParams.set("key", steamApiKey!);
        url.searchParams.set("steamids", ids.slice(i, i + 100).join(","));

        const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!response.ok) {
            throw new Error(`Steam GetPlayerSummaries returned HTTP ${response.status}`);
        }
        const data = await response.json() as { response?: { players?: SteamPlayerSummary[] } };
        players.push(...(data.response?.players ?? []));
    }
    return players;
}

async function pollSteamPlayers(): Promise<void> {
    try {
        const summaries = await fetchPlayerSummaries(steamUsers.map(user => user.steamId));
        const summaryBySteamId = new Map(summaries.map(player => [player.steamid, player]));

        for (const configuredUser of steamUsers) {
            const summary = summaryBySteamId.get(configuredUser.steamId);
            if (!summary) {
                continue;
            }

            const displayName = configuredUser.label || summary.personaname || `Steam user ${configuredUser.steamId.slice(-4)}`;
            if (summary.communityvisibilitystate !== 3 && !warnedPrivateProfiles.has(configuredUser.steamId)) {
                warnedPrivateProfiles.add(configuredUser.steamId);
                console.warn(`Steam profile for ${displayName} is not public; game activity may be hidden.`);
            }

            const currentGame = summary.gameextrainfo || (summary.gameid ? `App ${summary.gameid}` : null);
            const lastGame = lastGameBySteamId.get(configuredUser.steamId) ?? null;

            if (currentGame === lastGame) {
                continue;
            }

            if (currentGame) {
                console.log(`Steam: ${displayName} started playing ${currentGame}`);
                await announcePresence(displayName, currentGame, "playing");
            } else if (lastGame) {
                console.log(`Steam: ${displayName} stopped playing ${lastGame}`);
                await announcePresence(displayName, lastGame, "stopped");
            }

            lastGameBySteamId.set(configuredUser.steamId, currentGame);
        }
    } catch (e) {
        console.error("Steam poll failed:", e instanceof Error ? e.message : e);
    } finally {
        if (steamUsers.length > 0) {
            setTimeout(() => { void pollSteamPlayers(); }, steamPollInterval);
        }
    }
}

app.post("/presence", async (req, res) => {
    const { secret, user, game, status } = req.body ?? {};

    if (secret !== apiSecret) {
        return res.status(403).send("Forbidden");
    }
    if (
        typeof user !== "string" || !user.trim() ||
        typeof game !== "string" || !game.trim() ||
        (status !== "playing" && status !== "stopped")
    ) {
        return res.status(400).send("Bad Request");
    }

    console.log(`Received update: ${user} is ${status} ${game}`);

    try {
        await announcePresence(user, game, status);
        res.send("OK");
    } catch (e) {
        console.error("Failed to send Matrix message:", e);
        res.status(500).send("Error");
    }
});

async function main(): Promise<void> {
    await resolveConfiguredSteamUsers();

    await client.start();
    console.log("Matrix bot started!");

    app.listen(port, () => {
        console.log(`Server API listening on port ${port}`);
    });

    if (steamUsers.length > 0) {
        console.log(`Polling Steam for ${steamUsers.length} user(s) every ${steamPollInterval}ms`);
        void pollSteamPlayers();
    } else {
        console.log("STEAM_USERS not set; Steam poller disabled.");
    }
}

main().catch(e => {
    console.error("Failed to start server:", e instanceof Error ? e.message : e);
    process.exit(1);
});
