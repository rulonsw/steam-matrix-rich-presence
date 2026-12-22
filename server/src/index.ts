import { MatrixClient, SimpleFsStorageProvider, AutojoinRoomsMixin } from "matrix-bot-sdk";
import type { Server } from "http";
import * as dotenv from "dotenv";
import { createApp } from "./app";
import { buildPresenceMessage } from "./messages";
import { OutboxDispatcher } from "./outbox";
import { SteamPoller } from "./poller";
import { createShutdownHandler } from "./shutdown";
import { PresenceStore } from "./state";
import { parseSteamUsers, type SteamUserEntry } from "./steam";

dotenv.config();

const homeserverUrl = process.env.MATRIX_HOMESERVER_URL || "https://matrix.org";
const accessToken = process.env.MATRIX_ACCESS_TOKEN;
const parsedPort = parseInt(process.env.PORT || "3000", 10);
const port = Number.isFinite(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 3000;
const apiSecret = process.env.API_SECRET;
const targetRoomId = process.env.MATRIX_ROOM_ID;
const storagePath = process.env.MATRIX_STORAGE_PATH || "bot.json";
const stateDbPath = process.env.STATE_DB_PATH || "presence.db";
const steamApiKey = process.env.STEAM_API_KEY;
const steamApiBaseUrl = process.env.STEAM_API_BASE_URL || undefined;
const steamUsersRaw = process.env.STEAM_USERS || "";
const parsedPollInterval = parseInt(process.env.STEAM_POLL_INTERVAL || "60000", 10);
const steamPollInterval = Number.isFinite(parsedPollInterval)
    ? Math.max(15000, parsedPollInterval)
    : 60000;
const parsedOutboxRetry = parseInt(process.env.OUTBOX_RETRY_INTERVAL || "15000", 10);
const outboxRetryInterval = Number.isFinite(parsedOutboxRetry) && parsedOutboxRetry > 0
    ? Math.max(1000, parsedOutboxRetry)
    : 15000;
const parsedOutboxMaxAttempts = parseInt(process.env.OUTBOX_MAX_ATTEMPTS || "10", 10);
const outboxMaxAttempts = Number.isFinite(parsedOutboxMaxAttempts) && parsedOutboxMaxAttempts > 0
    ? parsedOutboxMaxAttempts
    : 10;
const parsedClientStateTtl = parseInt(process.env.CLIENT_STATE_TTL_MS || "300000", 10);
const clientStateTtlMs = Number.isFinite(parsedClientStateTtl) && parsedClientStateTtl > 0
    ? parsedClientStateTtl
    : 300000;

if (!accessToken || !apiSecret || !targetRoomId) {
    console.error("Missing required environment variables.");
    process.exit(1);
}

const matrixAccessToken = accessToken;
const matrixApiSecret = apiSecret;
const matrixRoomId = targetRoomId;

let matrixClient: MatrixClient | undefined;
let store: PresenceStore | undefined;
let dispatcher: OutboxDispatcher | undefined;
let poller: SteamPoller | undefined;
let httpServer: Server | undefined;
let shutdownHandler: ((signal: string) => Promise<void>) | undefined;

function closeHttpServer(server: Server | undefined): Promise<void> {
    if (!server) {
        return Promise.resolve();
    }
    return new Promise(resolve => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        setTimeout(() => {
            server.closeAllConnections?.();
        }, 2000).unref();
    });
}

async function main(): Promise<void> {
    let entries: SteamUserEntry[];
    try {
        entries = parseSteamUsers(steamUsersRaw);
    } catch (e) {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
        return;
    }

    if (entries.length > 0 && !steamApiKey) {
        console.error("STEAM_USERS is set but STEAM_API_KEY is missing.");
        process.exit(1);
        return;
    }

    store = new PresenceStore(stateDbPath, { clientStateTtlMs });
    const activeStore = store;

    const storage = new SimpleFsStorageProvider(storagePath);
    const client = new MatrixClient(homeserverUrl, matrixAccessToken, storage);
    matrixClient = client;
    AutojoinRoomsMixin.setupOnClient(client);

    const activeDispatcher = new OutboxDispatcher(
        activeStore,
        async notice => {
            await client.sendMessage(matrixRoomId, buildPresenceMessage(notice));
        },
        { retryIntervalMs: outboxRetryInterval, maxAttempts: outboxMaxAttempts }
    );
    dispatcher = activeDispatcher;

    shutdownHandler = createShutdownHandler({
        stopPolling: () => poller?.stop(),
        closeServer: () => closeHttpServer(httpServer),
        flushOutbox: async () => {
            await dispatcher?.flush();
        },
        stopClient: () => matrixClient?.stop(),
        closeStore: () => store?.close(),
        exit: code => process.exit(code),
        logger: console,
        graceMs: 5000
    });

    const app = createApp({
        store: activeStore,
        dispatcher: activeDispatcher,
        apiSecret: matrixApiSecret
    });

    await client.start();
    console.log("Matrix bot started!");

    httpServer = app.listen(port, () => {
        const address = httpServer?.address();
        const listeningPort = address && typeof address === "object" ? address.port : port;
        console.log(`Server API listening on port ${listeningPort}`);
    });
    httpServer.on("error", e => {
        console.error("Server API error:", e instanceof Error ? e.message : e);
        process.exit(1);
    });

    // Deliver anything that was queued before a crash or restart.
    activeDispatcher.flush().catch(e => {
        console.error("Outbox flush failed:", e instanceof Error ? e.message : e);
    });

    if (entries.length > 0) {
        const steamPoller = new SteamPoller({
            store: activeStore,
            dispatcher: activeDispatcher,
            apiKey: steamApiKey!,
            entries,
            intervalMs: steamPollInterval,
            steamApiBaseUrl
        });
        poller = steamPoller;
        console.log(
            `Steam poller enabled: ${steamPoller.resolvedCount} resolved, ${steamPoller.unresolvedCount} pending, ` +
            `every ${steamPollInterval}ms`
        );
        steamPoller.start();
    } else {
        console.log("STEAM_USERS not set; Steam poller disabled.");
    }
}

async function handleSignal(signal: string): Promise<void> {
    if (!shutdownHandler) {
        console.log(`Received ${signal}; exiting.`);
        process.exit(0);
    }
    await shutdownHandler(signal);
}

process.on("SIGINT", () => { void handleSignal("SIGINT"); });
process.on("SIGTERM", () => { void handleSignal("SIGTERM"); });

main().catch(e => {
    console.error("Failed to start server:", e instanceof Error ? e.message : e);
    process.exit(1);
});
