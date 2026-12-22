import assert from "node:assert/strict";
import test from "node:test";
import { applySteamSummaries } from "../src/presence";
import { PresenceStore } from "../src/state";

const users = [
    { steamId: "76561198000000001", label: "Alice" },
    { steamId: "76561198000000002", label: "Bob" }
];

test("applySteamSummaries records transitions and queues notices in order", () => {
    const store = new PresenceStore(":memory:");
    try {
        const playing = applySteamSummaries(store, users, [
            { steamid: "76561198000000001", gameextrainfo: "Hades", communityvisibilitystate: 3 },
            { steamid: "76561198000000002", communityvisibilitystate: 3, personaname: "Bobby" }
        ]);
        assert.deepEqual(
            playing.map(notice => [notice.displayName, notice.game, notice.status]),
            [["Alice", "Hades", "playing"]]
        );
        assert.equal(store.listPendingNotices().length, 1);

        // Same game after a restart: no new notice.
        const unchanged = applySteamSummaries(store, users, [
            { steamid: "76561198000000001", gameextrainfo: "Hades", communityvisibilitystate: 3 },
            { steamid: "76561198000000002", communityvisibilitystate: 3, personaname: "Bobby" }
        ]);
        assert.equal(unchanged.length, 0);

        const changes = applySteamSummaries(store, users, [
            { steamid: "76561198000000001", communityvisibilitystate: 3 },
            { steamid: "76561198000000002", gameextrainfo: "Portal 2", communityvisibilitystate: 3, personaname: "Bobby" }
        ]);
        assert.deepEqual(
            changes.map(notice => [notice.displayName, notice.game, notice.status]),
            [["Alice", "Hades", "stopped"], ["Bob", "Portal 2", "playing"]]
        );
    } finally {
        store.close();
    }
});

test("applySteamSummaries skips missing summaries and warns once about private profiles", () => {
    const store = new PresenceStore(":memory:");
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
    };

    try {
        const summary = {
            steamid: "76561198000000001",
            gameextrainfo: "Hades",
            communityvisibilitystate: 1
        };

        const warned = new Set<string>();
        applySteamSummaries(store, users, [summary], warned);
        applySteamSummaries(store, users, [summary], warned);
        assert.equal(warnings.filter(line => line.includes("Alice")).length, 1);
        assert.equal(store.getPresence("steam:76561198000000002"), undefined);
    } finally {
        console.warn = originalWarn;
        store.close();
    }
});
