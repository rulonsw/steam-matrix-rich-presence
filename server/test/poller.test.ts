import assert from "node:assert/strict";
import test from "node:test";
import { OutboxDispatcher } from "../src/outbox";
import { SteamPoller, type PollerLogger } from "../src/poller";
import { PresenceStore, type OutboxNotice } from "../src/state";
import { SteamTransientError, type SteamPlayerSummary } from "../src/steam";

const silentLogger: PollerLogger = {
    log: () => {},
    warn: () => {},
    error: () => {}
};

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

test("SteamPoller runs transitions, dedupes unchanged games, and flushes its outbox", async () => {
    const store = new PresenceStore(":memory:");
    const sent: OutboxNotice[] = [];
    const dispatcher = new OutboxDispatcher(store, async notice => {
        sent.push(notice);
    });
    let fetchCalls = 0;
    let players: SteamPlayerSummary[] = [];

    const poller = new SteamPoller({
        store,
        dispatcher,
        apiKey: "key",
        entries: [{ identifier: "76561198000000001", label: "Alice" }],
        intervalMs: 60000,
        fetchSummaries: async () => {
            fetchCalls++;
            return players;
        },
        logger: silentLogger
    });

    try {
        players = [{ steamid: "76561198000000001", gameextrainfo: "Hades", communityvisibilitystate: 3 }];
        await poller.runCycle();
        assert.equal(fetchCalls, 1);
        assert.deepEqual(sent.map(notice => [notice.displayName, notice.game, notice.status]), [
            ["Alice", "Hades", "playing"]
        ]);

        await poller.runCycle();
        assert.equal(sent.length, 1);

        players = [{ steamid: "76561198000000001", communityvisibilitystate: 3 }];
        await poller.runCycle();
        assert.deepEqual(sent.map(notice => [notice.displayName, notice.game, notice.status]), [
            ["Alice", "Hades", "playing"],
            ["Alice", "Hades", "stopped"]
        ]);
    } finally {
        poller.stop();
        store.close();
    }
});

test("SteamPoller retries transient vanity resolution failures on later cycles", async () => {
    const store = new PresenceStore(":memory:");
    const sent: OutboxNotice[] = [];
    const dispatcher = new OutboxDispatcher(store, async notice => {
        sent.push(notice);
    });
    let resolveCalls = 0;
    let fetchCalls = 0;

    const poller = new SteamPoller({
        store,
        dispatcher,
        apiKey: "key",
        entries: [{ identifier: "alice", label: "Alice" }],
        intervalMs: 60000,
        resolveIdentifier: async () => {
            resolveCalls++;
            if (resolveCalls === 1) {
                throw new SteamTransientError("Steam is unreachable");
            }
            return "76561198000000001";
        },
        fetchSummaries: async () => {
            fetchCalls++;
            return [{ steamid: "76561198000000001", gameextrainfo: "Celeste", communityvisibilitystate: 3 }];
        },
        logger: silentLogger
    });

    try {
        assert.equal(poller.active, true);
        assert.equal(poller.unresolvedCount, 1);

        await poller.runCycle();
        assert.equal(fetchCalls, 0);
        assert.equal(sent.length, 0);
        assert.equal(poller.unresolvedCount, 1);

        await poller.runCycle();
        assert.equal(resolveCalls, 2);
        assert.equal(fetchCalls, 1);
        assert.equal(poller.unresolvedCount, 0);
        assert.deepEqual(sent.map(notice => [notice.displayName, notice.game, notice.status]), [
            ["Alice", "Celeste", "playing"]
        ]);
    } finally {
        poller.stop();
        store.close();
    }
});

test("SteamPoller drops invalid vanity names and stops being active", async () => {
    const store = new PresenceStore(":memory:");
    const dispatcher = new OutboxDispatcher(store, async () => {});
    let fetchCalls = 0;

    const poller = new SteamPoller({
        store,
        dispatcher,
        apiKey: "key",
        entries: [{ identifier: "nobody_here", label: "Nobody" }],
        intervalMs: 60000,
        resolveIdentifier: async () => null,
        fetchSummaries: async () => {
            fetchCalls++;
            return [];
        },
        logger: silentLogger
    });

    try {
        await poller.runCycle();
        assert.equal(fetchCalls, 0);
        assert.equal(poller.active, false);
        assert.equal(poller.resolvedCount, 0);
        assert.equal(poller.unresolvedCount, 0);
    } finally {
        poller.stop();
        store.close();
    }
});

test("SteamPoller schedules cycles on its interval and stops cleanly", async () => {
    const store = new PresenceStore(":memory:");
    const dispatcher = new OutboxDispatcher(store, async () => {});
    let fetchCalls = 0;

    const poller = new SteamPoller({
        store,
        dispatcher,
        apiKey: "key",
        entries: [{ identifier: "76561198000000001", label: "Alice" }],
        intervalMs: 10,
        fetchSummaries: async () => {
            fetchCalls++;
            return [];
        },
        logger: silentLogger
    });

    try {
        poller.start();
        await delay(55);
        poller.stop();
        assert.ok(fetchCalls >= 2, `expected at least 2 cycles, got ${fetchCalls}`);

        const callsAfterStop = fetchCalls;
        await delay(30);
        assert.equal(fetchCalls, callsAfterStop);
    } finally {
        poller.stop();
        store.close();
    }
});
