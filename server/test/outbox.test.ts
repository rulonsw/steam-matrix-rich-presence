import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OutboxDispatcher } from "../src/outbox";
import { PresenceStore, type OutboxNotice } from "../src/state";

test("A failed delivery does not block other notices and is retried later", async () => {
    const store = new PresenceStore(":memory:");
    try {
        const first = store.recordSteamPresence("steam:1", "Alice", "Hades")!;
        store.recordSteamPresence("steam:2", "Bob", "Portal 2");

        const sent: number[] = [];
        const failedOnce = new Set<number>();
        const dispatcher = new OutboxDispatcher(store, async notice => {
            if (notice.id === first.id && !failedOnce.has(notice.id)) {
                failedOnce.add(notice.id);
                throw new Error("Matrix temporarily unavailable");
            }
            sent.push(notice.id);
        });

        assert.equal(await dispatcher.flush(), 1);
        assert.equal(sent.length, 1);
        assert.equal(sent[0] !== first.id, true);

        const pending = store.listPendingNotices();
        assert.equal(pending.length, 1);
        assert.equal(pending[0].id, first.id);
        assert.equal(pending[0].attempts, 1);
        assert.match(pending[0].lastError ?? "", /Matrix temporarily unavailable/);

        assert.equal(await dispatcher.flush(), 0);
        assert.equal(sent.length, 2);
        assert.equal(store.listPendingNotices().length, 0);
    } finally {
        store.close();
    }
});

test("Concurrent flush calls do not send the same notice twice", async () => {
    const store = new PresenceStore(":memory:");
    try {
        store.recordClientPresence("client:alice", "Alice", "Hades", "playing");

        const deliveries: OutboxNotice[] = [];
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });

        const dispatcher = new OutboxDispatcher(store, async notice => {
            await gate;
            deliveries.push(notice);
        });

        const first = dispatcher.flush();
        const second = dispatcher.flush();
        await Promise.resolve();
        release();

        const [firstRemaining, secondRemaining] = await Promise.all([first, second]);
        assert.equal(firstRemaining, 0);
        assert.equal(secondRemaining, 0);
        assert.equal(deliveries.length, 1);
    } finally {
        store.close();
    }
});

test("Outbox dead-letters a notice after the maximum number of failed attempts", async () => {
    const store = new PresenceStore(":memory:");
    const originalError = console.error;
    const logs: string[] = [];
    console.error = (...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
    };

    try {
        store.recordClientPresence("client:alice", "Alice", "Hades", "playing");
        let sendAttempts = 0;
        const dispatcher = new OutboxDispatcher(store, async () => {
            sendAttempts++;
            throw new Error("Bot was kicked from the room");
        }, { maxAttempts: 2 });

        assert.equal(await dispatcher.flush(), 1);
        assert.equal(store.listPendingNotices()[0].attempts, 1);
        assert.equal(store.listDeadLetters().length, 0);

        assert.equal(await dispatcher.flush(), 0);
        assert.equal(sendAttempts, 2);
        assert.equal(store.listPendingNotices().length, 0);

        const deadLetters = store.listDeadLetters();
        assert.equal(deadLetters.length, 1);
        assert.equal(deadLetters[0].displayName, "Alice");
        assert.equal(deadLetters[0].game, "Hades");
        assert.equal(deadLetters[0].attempts, 2);
        assert.match(deadLetters[0].lastError ?? "", /kicked from the room/);
        assert.ok(logs.some(line => line.includes("Dead-lettering")));

        assert.equal(await dispatcher.flush(), 0);
        assert.equal(sendAttempts, 2);
    } finally {
        console.error = originalError;
        store.close();
    }
});

test("A notice queued before restart is delivered after reopening the database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "steam-presence-outbox-"));
    const file = join(dir, "presence.db");
    try {
        let store = new PresenceStore(file);
        store.recordClientPresence("client:alice", "Alice", "Hades", "playing");
        store.close();

        store = new PresenceStore(file);
        const sent: OutboxNotice[] = [];
        const dispatcher = new OutboxDispatcher(store, async notice => {
            sent.push(notice);
        });

        assert.equal(await dispatcher.flush(), 0);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].displayName, "Alice");
        assert.equal(sent[0].game, "Hades");
        assert.equal(store.listPendingNotices().length, 0);
        store.close();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
