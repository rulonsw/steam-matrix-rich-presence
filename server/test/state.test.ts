import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PresenceStore } from "../src/state";

function createTempDb(): { dir: string; file: string } {
    const dir = mkdtempSync(join(tmpdir(), "steam-presence-state-"));
    return { dir, file: join(dir, "presence.db") };
}

test("Steam presence survives restarts without re-announcing unchanged games", () => {
    const { dir, file } = createTempDb();
    try {
        let store = new PresenceStore(file);
        const playing = store.recordSteamPresence("steam:76561198000000000", "Alice", "Hades");
        assert.equal(playing?.status, "playing");
        assert.equal(playing?.game, "Hades");
        store.markNoticeSent(playing!.id);
        assert.equal(store.listPendingNotices().length, 0);
        store.close();

        // Simulate a restart while Alice is still in Hades.
        store = new PresenceStore(file);
        assert.equal(store.recordSteamPresence("steam:76561198000000000", "Alice", "Hades"), null);
        assert.equal(store.listPendingNotices().length, 0);
        assert.deepEqual(store.getPresence("steam:76561198000000000"), {
            source: "steam:76561198000000000",
            displayName: "Alice",
            game: "Hades",
            status: "playing",
            updatedAt: store.getPresence("steam:76561198000000000")!.updatedAt
        });

        const stopped = store.recordSteamPresence("steam:76561198000000000", "Alice", null);
        assert.equal(stopped?.status, "stopped");
        assert.equal(stopped?.game, "Hades");
        store.markNoticeSent(stopped!.id);
        store.close();

        // A restart after stopping must not repeat the stopped notice or miss the next start.
        store = new PresenceStore(file);
        assert.equal(store.recordSteamPresence("steam:76561198000000000", "Alice", null), null);
        const nextGame = store.recordSteamPresence("steam:76561198000000000", "Alice", "Celeste");
        assert.equal(nextGame?.status, "playing");
        assert.equal(nextGame?.game, "Celeste");
        store.close();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Pending outbox notices survive a crash before delivery", async () => {
    const { dir, file } = createTempDb();
    try {
        let store = new PresenceStore(file);
        const notice = store.recordSteamPresence("steam:1", "Alice", "Portal 2");
        assert.equal(notice?.status, "playing");

        // Crash: close without sending, then reopen.
        store.close();
        store = new PresenceStore(file);

        const pending = store.listPendingNotices();
        assert.equal(pending.length, 1);
        assert.equal(pending[0].displayName, "Alice");
        assert.equal(pending[0].game, "Portal 2");
        assert.equal(pending[0].status, "playing");
        assert.equal(pending[0].attempts, 0);

        store.markNoticeSent(pending[0].id);
        assert.equal(store.listPendingNotices().length, 0);
        store.close();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Client presence updates dedupe identical states", () => {
    const store = new PresenceStore(":memory:");
    try {
        const playing = store.recordClientPresence("client:alice", "Alice", "Hades", "playing");
        assert.equal(playing?.status, "playing");
        assert.equal(store.recordClientPresence("client:alice", "Alice", "Hades", "playing"), null);
        assert.equal(store.listPendingNotices().length, 1);

        const stopped = store.recordClientPresence("client:alice", "Alice", "Hades", "stopped");
        assert.equal(stopped?.status, "stopped");
        assert.equal(store.recordClientPresence("client:alice", "Alice", "Hades", "stopped"), null);
        assert.equal(store.listPendingNotices().length, 2);
    } finally {
        store.close();
    }
});

test("Stale client presence expires so the same game is announced again", () => {
    let now = 0;
    const store = new PresenceStore(":memory:", {
        clientStateTtlMs: 60_000,
        now: () => now
    });
    try {
        const first = store.recordClientPresence("client:alice", "Alice", "Hades", "playing");
        assert.equal(first?.status, "playing");
        assert.equal(store.recordClientPresence("client:alice", "Alice", "Hades", "playing"), null);

        now = 30_000;
        assert.equal(store.recordClientPresence("client:alice", "Alice", "Hades", "playing"), null);

        // Client crashed while in-game; after the TTL a relaunch of the same game must announce.
        now = 120_000;
        const announcedAgain = store.recordClientPresence("client:alice", "Alice", "Hades", "playing");
        assert.equal(announcedAgain?.status, "playing");
        assert.equal(announcedAgain?.game, "Hades");
        assert.equal(store.listPendingNotices().length, 2);
    } finally {
        store.close();
    }
});
