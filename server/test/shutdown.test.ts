import assert from "node:assert/strict";
import test from "node:test";
import { createShutdownHandler } from "../src/shutdown";

test("Graceful shutdown stops polling, closes HTTP, flushes outbox, closes client/store, then exits", async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];

    const shutdown = createShutdownHandler({
        stopPolling: () => events.push("stopPolling"),
        closeServer: async () => {
            events.push("closeServer");
        },
        flushOutbox: async () => {
            events.push("flushOutbox");
        },
        stopClient: () => events.push("stopClient"),
        closeStore: () => events.push("closeStore"),
        exit: code => {
            exitCodes.push(code);
            events.push(`exit:${code}`);
        },
        logger: { log: () => {}, error: () => {} },
        graceMs: 200
    });

    await shutdown("SIGTERM");
    assert.deepEqual(exitCodes, [0]);
    assert.deepEqual(events, [
        "stopPolling",
        "closeServer",
        "flushOutbox",
        "stopClient",
        "closeStore",
        "exit:0"
    ]);
});

test("A second signal during shutdown forces an immediate exit", async () => {
    let releaseServer!: () => void;
    const serverGate = new Promise<void>(resolve => {
        releaseServer = resolve;
    });
    const exits: number[] = [];

    const shutdown = createShutdownHandler({
        closeServer: () => serverGate,
        exit: code => exits.push(code),
        logger: { log: () => {}, error: () => {} },
        graceMs: 1000
    });

    const first = shutdown("SIGINT");
    await shutdown("SIGINT");
    assert.deepEqual(exits, [1]);

    releaseServer();
    await first;
    assert.deepEqual(exits, [1]);
});

test("Shutdown proceeds after the grace timeout when the HTTP server hangs", async () => {
    const events: string[] = [];
    const shutdown = createShutdownHandler({
        closeServer: () => new Promise<void>(() => {}),
        flushOutbox: async () => {
            events.push("flushOutbox");
        },
        closeStore: () => events.push("closeStore"),
        exit: code => events.push(`exit:${code}`),
        logger: { log: () => {}, error: () => {} },
        graceMs: 15
    });

    await shutdown("SIGTERM");
    assert.deepEqual(events, ["flushOutbox", "closeStore", "exit:0"]);
});
