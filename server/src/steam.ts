export class SteamConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SteamConfigError";
    }
}

export class SteamTransientError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SteamTransientError";
    }
}

export interface SteamUserEntry {
    identifier: string;
    label?: string;
}

export interface ConfiguredSteamUser {
    steamId: string;
    label?: string;
}

export interface SteamPlayerSummary {
    steamid: string;
    personaname?: string;
    communityvisibilitystate?: number;
    gameid?: string;
    gameextrainfo?: string;
}

export interface HttpResponseLike {
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
}

export type FetchLike = (url: URL, init: { signal: AbortSignal }) => Promise<HttpResponseLike>;

const defaultFetch = fetch as unknown as FetchLike;
export const DEFAULT_STEAM_API_BASE_URL = "https://api.steampowered.com";
const STEAM_PROFILE_URL = /^(?:https?:\/\/)?(?:www\.)?steamcommunity\.com\/(id|profiles)\/([^/?#\s:]+)\/?(?::(.*))?$/i;

function steamApiUrl(baseUrl: string, endpoint: string): URL {
    const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    return new URL(endpoint, normalizedBase);
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Parses comma/newline separated entries in the form:
 *   <SteamID64 | custom URL name | steamcommunity.com profile URL>[:Display Name]
 */
export function parseSteamUsers(raw: string): SteamUserEntry[] {
    return raw
        .split(/[,\n]+/)
        .map(entry => entry.trim())
        .filter(Boolean)
        .map(entry => {
            const profileMatch = entry.match(STEAM_PROFILE_URL);
            if (profileMatch) {
                const [, kind, value, rawLabel] = profileMatch;
                const identifier = kind.toLowerCase() === "profiles" && !/^\d{17}$/.test(value)
                    ? (() => {
                        throw new SteamConfigError(
                            `Invalid Steam profile URL "${entry}": /profiles/ URLs must contain a 17-digit SteamID64.`
                        );
                    })()
                    : value;
                return {
                    identifier,
                    label: rawLabel?.trim() || undefined
                };
            }

            if (/^(?:https?:\/\/|[^:\s]*steamcommunity\.com\/)/i.test(entry)) {
                throw new SteamConfigError(
                    `Unsupported Steam profile URL "${entry}". Use a steamcommunity.com/id/<name> or /profiles/<SteamID64> URL.`
                );
            }

            const separatorIndex = entry.indexOf(":");
            const identifier = separatorIndex === -1 ? entry.trim() : entry.slice(0, separatorIndex).trim();
            const label = separatorIndex === -1 ? undefined : entry.slice(separatorIndex + 1).trim() || undefined;

            if (!identifier || /\s/.test(identifier)) {
                throw new SteamConfigError(
                    `Invalid STEAM_USERS entry "${entry}". Use <SteamID64 or custom URL name>[:Display Name].`
                );
            }

            return { identifier, label };
        });
}

export async function resolveSteamIdentifier(
    identifier: string,
    apiKey: string,
    fetchImpl: FetchLike = defaultFetch,
    baseUrl: string = DEFAULT_STEAM_API_BASE_URL
): Promise<string | null> {
    if (/^\d{17}$/.test(identifier)) {
        return identifier;
    }

    const url = steamApiUrl(baseUrl, "ISteamUser/ResolveVanityURL/v1/");
    url.searchParams.set("key", apiKey);
    url.searchParams.set("vanityurl", identifier);

    let response: HttpResponseLike;
    try {
        response = await fetchImpl(url, { signal: AbortSignal.timeout(15000) });
    } catch (e) {
        throw new SteamTransientError(`Steam ResolveVanityURL request failed for "${identifier}": ${errorMessage(e)}`);
    }
    if (!response.ok) {
        throw new SteamTransientError(`Steam ResolveVanityURL returned HTTP ${response.status} for "${identifier}"`);
    }

    let data: { response?: { success?: number; steamid?: string; message?: string } };
    try {
        data = await response.json() as typeof data;
    } catch (e) {
        throw new SteamTransientError(`Steam ResolveVanityURL returned invalid JSON for "${identifier}": ${errorMessage(e)}`);
    }
    if (data.response?.success !== 1 || !data.response.steamid) {
        return null;
    }
    return data.response.steamid;
}

export async function fetchPlayerSummaries(
    ids: string[],
    apiKey: string,
    fetchImpl: FetchLike = defaultFetch,
    baseUrl: string = DEFAULT_STEAM_API_BASE_URL
): Promise<SteamPlayerSummary[]> {
    const players: SteamPlayerSummary[] = [];

    // GetPlayerSummaries accepts at most 100 steamids per request.
    for (let i = 0; i < ids.length; i += 100) {
        const url = steamApiUrl(baseUrl, "ISteamUser/GetPlayerSummaries/v2/");
        url.searchParams.set("key", apiKey);
        url.searchParams.set("steamids", ids.slice(i, i + 100).join(","));

        let response: HttpResponseLike;
        try {
            response = await fetchImpl(url, { signal: AbortSignal.timeout(15000) });
        } catch (e) {
            throw new SteamTransientError(`Steam GetPlayerSummaries request failed: ${errorMessage(e)}`);
        }
        if (!response.ok) {
            throw new SteamTransientError(`Steam GetPlayerSummaries returned HTTP ${response.status}`);
        }

        let data: { response?: { players?: SteamPlayerSummary[] } };
        try {
            data = await response.json() as typeof data;
        } catch (e) {
            throw new SteamTransientError(`Steam GetPlayerSummaries returned invalid JSON: ${errorMessage(e)}`);
        }
        players.push(...(data.response?.players ?? []));
    }

    return players;
}

export function currentGameFromSummary(summary: SteamPlayerSummary): string | null {
    const gameName = summary.gameextrainfo?.trim();
    if (gameName) {
        return gameName;
    }
    return summary.gameid ? `App ${summary.gameid}` : null;
}
