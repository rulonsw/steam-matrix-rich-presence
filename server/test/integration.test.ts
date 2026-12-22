import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { MockMatrixServer, MockSteamServer } from "./helpers/mock-servers";

interface RunningServer {
    child: ChildProcess;
    port: number;
    output: () => string;
    exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function delay(ms: number): Promise<void> {
    return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

async function waitFor<T>(predicate: () => T | undefined, timeoutMs: number, label: string): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = predicate();
        if (value !== undefined) {
            return value;
        }
        if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for ${label}`);
        }
        await delay(100);
    }
}

function startServer(cwd: string, env: NodeJS.ProcessEnv): Promise<RunningServer> {
    const child = spawn(process.execPath, [resolve(cwd, "dist", "index.js")], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"]
    });

    let output = "";
    child.stdout?.on("data", chunk => {
        output += String(chunk);
    });
    child.stderr?.on("data", chunk => {
        output += String(chunk);
    });

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolveExit => {
        child.once("exit", (code, signal) => resolveExit({ code, signal }));
    });

    return new Promise<RunningServer>((resolveStart, rejectStart) => {
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            rejectStart(new Error(`Timed out waiting for server startup:\n${output}`));
        }, 15_000);

        const checkOutput = () => {
            const match = output.match(/Server API listening on port (\d+)/);
            if (match) {
                clearTimeout(timer);
                resolveStart({
                    child,
                    port: Number(match[1]),
                    output: () => output,
                    exited
                });
            }
        };

        child.stdout?.on("data", checkOutput);
        child.stderr?.on("data", checkOutput);
        child.once("exit", (code, signal) => {
            clearTimeout(timer);
            rejectStart(new Error(`Server exited before listening (code=${code}, signal=${signal}):\n${output}`));
        });
    });
}

function assertNotice(message: { body: Record<string, unknown> }, expectedParts: string[]): void {
    assert.equal(message.body.msgtype, "m.notice");
    const combined = `${message.body.body ?? ""}\n${message.body.formatted_body ?? ""}`;
    for (const part of expectedParts) {
        assert.ok(combined.includes(part), `Expected notice to contain "${part}", got:\n${combined}`);
    }
}

test("full server process works end-to-end with mock Matrix and Steam endpoints", { timeout: 45_000 }, async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "steam-matrix-integration-"));
    const serverDir = resolve(__dirname, "..");
    const matrix = new MockMatrixServer();
    const steam = new MockSteamServer();
    const runningServers: RunningServer[] = [];

    await matrix.start();
    await steam.start();

    const env: NodeJS.ProcessEnv = {
        ...process.env,
        MATRIX_HOMESERVER_URL: `http://127.0.0.1:${matrix.port}`,
        MATRIX_ACCESS_TOKEN: "smoke-token",
        MATRIX_ROOM_ID: "!smoke:mock",
        API_SECRET: "smoke-secret",
        MATRIX_STORAGE_PATH: join(tempDir, "bot.json"),
        STATE_DB_PATH: join(tempDir, "presence.db"),
        STEAM_API_KEY: "smoke-steam-key",
        STEAM_USERS: "alice:Alice",
        STEAM_API_BASE_URL: `http://127.0.0.1:${steam.port}`,
        STEAM_POLL_INTERVAL: "15000",
        OUTBOX_RETRY_INTERVAL: "1000",
        PORT: "0"
    };

    let apiBase = "";

    async function postPresence(payload: Record<string, unknown>): Promise<{ status: number; text: string }> {
        const response = await fetch(`${apiBase}/presence`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload)
        });
        return { status: response.status, text: await response.text() };
    }

    try {
        const first = await startServer(serverDir, env);
        runningServers.push(first);
        apiBase = `http://127.0.0.1:${first.port}`;

        // 1. Startup poll resolves the vanity name and announces the current game.
        await waitFor(() => matrix.messages.length >= 1 ? matrix.messages : undefined, 10_000, "startup Steam notice");
        assertNotice(matrix.messages[0], ["Alice", "Hades", "is now playing"]);

        // 2. Steam transition is picked up on the next poll interval.
        steam.game = "Celeste";
        await waitFor(() => matrix.messages.length >= 2 ? matrix.messages : undefined, 20_000, "Steam transition notice");
        assertNotice(matrix.messages[1], ["Alice", "Celeste", "is now playing"]);

        // 3. Local client endpoint: auth, validation, play/stop, dedupe.
        assert.equal((await postPresence({ secret: "wrong", user: "Bob", game: "Doom", status: "playing" })).status, 403);
        assert.equal((await postPresence({ secret: "smoke-secret", user: "Bob", game: "", status: "playing" })).status, 400);
        assert.equal((await postPresence({ secret: "smoke-secret", user: "Bob", game: "Doom", status: "playing" })).status, 200);
        await waitFor(() => matrix.messages.length >= 3 ? matrix.messages : undefined, 5_000, "client playing notice");
        assertNotice(matrix.messages[2], ["Bob", "Doom", "is now playing"]);

        assert.equal((await postPresence({ secret: "smoke-secret", user: "Bob", game: "Doom", status: "playing" })).status, 200);
        await delay(300);
        assert.equal(matrix.messages.length, 3, "duplicate /presence update should be deduped");

        assert.equal((await postPresence({ secret: "smoke-secret", user: "Bob", game: "Doom", status: "stopped" })).status, 200);
        await waitFor(() => matrix.messages.length >= 4 ? matrix.messages : undefined, 5_000, "client stopped notice");
        assertNotice(matrix.messages[3], ["Bob", "Doom", "stopped playing"]);

        // 4. Failed Matrix delivery is queued durably across a crash.
        matrix.failMessages = true;
        const queued = await postPresence({
            secret: "smoke-secret",
            user: "Carol",
            game: "Hollow Knight",
            status: "playing"
        });
        assert.equal(queued.status, 202);
        assert.equal(queued.text, "Queued");
        await delay(300);
        assert.equal(matrix.messages.length, 4);

        first.child.kill("SIGKILL");
        await first.exited;

        matrix.failMessages = false;
        const second = await startServer(serverDir, env);
        runningServers.push(second);
        apiBase = `http://127.0.0.1:${second.port}`;

        await waitFor(() => matrix.messages.length >= 5 ? matrix.messages : undefined, 8_000, "queued notice after restart");
        assertNotice(matrix.messages[4], ["Carol", "Hollow Knight", "is now playing"]);

        // 5. Persisted presence prevents duplicate announcements after restart.
        await delay(1_000);
        assert.equal(matrix.messages.length, 5, "restart re-announced persisted state");
        const duplicateStopped = await postPresence({
            secret: "smoke-secret",
            user: "Bob",
            game: "Doom",
            status: "stopped"
        });
        assert.equal(duplicateStopped.status, 200);
        await delay(300);
        assert.equal(matrix.messages.length, 5, "persisted state did not dedupe after restart");

        // 6. Graceful shutdown on POSIX (Windows can only force-kill child processes).
        if (process.platform !== "win32") {
            second.child.kill("SIGTERM");
            const exit = await second.exited;
            assert.equal(exit.code, 0);
            assert.match(second.output(), /Received SIGTERM; shutting down gracefully/);
        }
    } finally {
        for (const running of runningServers) {
            if (running.child.exitCode === null && running.child.signalCode === null) {
                running.child.kill("SIGKILL");
                await running.exited;
            }
        }
        await matrix.stop();
        await steam.stop();
        rmSync(tempDir, { recursive: true, force: true });
    }
});
