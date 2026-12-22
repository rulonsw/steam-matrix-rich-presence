import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface CapturedMatrixMessage {
    path: string;
    body: Record<string, unknown> & {
        msgtype?: string;
        body?: string;
        format?: string;
        formatted_body?: string;
    };
}

function readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise(resolve => {
        let data = "";
        req.on("data", chunk => {
            data += chunk;
        });
        req.on("end", () => resolve(data));
    });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    if (res.writableEnded || res.destroyed) {
        return;
    }
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body)
    });
    res.end(body);
}

async function listen(server: http.Server): Promise<number> {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return (server.address() as AddressInfo).port;
}

async function close(server: http.Server): Promise<void> {
    await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
    });
}

/**
 * Minimal Matrix client-server API mock used by the integration harness.
 * It supports the calls matrix-bot-sdk makes while syncing and sending notices.
 */
export class MockMatrixServer {
    private readonly server: http.Server;
    port = 0;
    messages: CapturedMatrixMessage[] = [];
    failMessages = false;

    constructor() {
        this.server = http.createServer((req, res) => {
            void this.handle(req, res);
        });
    }

    async start(): Promise<void> {
        this.port = await listen(this.server);
    }

    async stop(): Promise<void> {
        await close(this.server);
    }

    private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = new URL(req.url ?? "/", "http://mock-matrix");
        const path = url.pathname;
        const rawBody = await readBody(req);
        let body: Record<string, unknown> = {};
        if (rawBody) {
            try {
                body = JSON.parse(rawBody) as Record<string, unknown>;
            } catch {
                body = {};
            }
        }

        if (path === "/_matrix/client/versions") {
            sendJson(res, 200, { versions: ["v1.11"] });
            return;
        }
        if (path === "/_matrix/client/v3/account/whoami") {
            sendJson(res, 200, { user_id: "@steam:smoke" });
            return;
        }
        if (path.includes("/account_data/")) {
            sendJson(res, 404, { errcode: "M_NOT_FOUND", error: "Not found" });
            return;
        }
        if (path === "/_matrix/client/v3/joined_rooms") {
            sendJson(res, 200, { joined_rooms: [] });
            return;
        }
        if (path === "/_matrix/client/v3/sync") {
            setTimeout(() => {
                sendJson(res, 200, {
                    next_batch: `s${Date.now()}`,
                    rooms: { join: {}, invite: {}, leave: {} },
                    account_data: { events: [] },
                    presence: { events: [] },
                    to_device: { events: [] },
                    device_lists: { changed: [], left: [] }
                });
            }, 250);
            return;
        }
        if (req.method === "PUT" && path.includes("/send/")) {
            if (this.failMessages) {
                sendJson(res, 500, { errcode: "M_UNKNOWN", error: "mock send failure" });
                return;
            }
            this.messages.push({ path, body });
            sendJson(res, 200, { event_id: `$mock${this.messages.length}` });
            return;
        }

        sendJson(res, 200, {});
    }
}

/**
 * Minimal Steam Web API mock: ResolveVanityURL and GetPlayerSummaries.
 */
export class MockSteamServer {
    private readonly server: http.Server;
    port = 0;
    game: string | null = "Hades";
    readonly steamId = "76561198000000001";
    readonly vanity = "alice";

    constructor() {
        this.server = http.createServer((req, res) => {
            void this.handle(req, res);
        });
    }

    async start(): Promise<void> {
        this.port = await listen(this.server);
    }

    async stop(): Promise<void> {
        await close(this.server);
    }

    private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = new URL(req.url ?? "/", "http://mock-steam");

        if (url.pathname.endsWith("/ResolveVanityURL/v1/")) {
            const vanity = url.searchParams.get("vanityurl");
            if (vanity === this.vanity) {
                sendJson(res, 200, { response: { success: 1, steamid: this.steamId } });
            } else {
                sendJson(res, 200, { response: { success: 42, message: "No match" } });
            }
            return;
        }

        if (url.pathname.endsWith("/GetPlayerSummaries/v2/")) {
            const ids = (url.searchParams.get("steamids") ?? "").split(",").filter(Boolean);
            const players = ids.map(steamid => ({
                steamid,
                personaname: "Alice",
                communityvisibilitystate: 3,
                ...(steamid === this.steamId && this.game
                    ? { gameextrainfo: this.game, gameid: "1145360" }
                    : {})
            }));
            sendJson(res, 200, { response: { players } });
            return;
        }

        sendJson(res, 200, { ok: true });
    }
}
