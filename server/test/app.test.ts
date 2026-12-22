import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import test from "node:test";
import { createApp } from "../src/app";
import { OutboxDispatcher } from "../src/outbox";
import { PresenceStore, type OutboxNotice } from "../src/state";

async function withApp(
    options: { failFirst?: boolean },
    run: (
        baseUrl: string,
        sent: OutboxNotice[],
        store: PresenceStore,
        setFail: (value: boolean) => void
    ) => Promise<void>
): Promise<void> {
    const store = new PresenceStore(":memory:");
    const sent: OutboxNotice[] = [];
    let fail = options.failFirst ?? false;
    const dispatcher = new OutboxDispatcher(store, async notice => {
        if (fail) {
            throw new Error("Matrix down");
        }
        sent.push(notice);
    });
    const app = createApp({ store, dispatcher, apiSecret: "secret" });
    const server: Server = app.listen(0);
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;

    try {
        await run(`http://127.0.0.1:${port}`, sent, store, value => {
            fail = value;
        });
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        dispatcher.stop();
        store.close();
    }
}

function postPresence(baseUrl: string, body: Record<string, unknown>): Promise<Response> {
    return fetch(`${baseUrl}/presence`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
    });
}

test("POST /presence enforces auth and validation, then dedupes repeat updates", async () => {
    await withApp({}, async (baseUrl, sent) => {
        const forbidden = await postPresence(baseUrl, {
            secret: "wrong",
            user: "Alice",
            game: "Hades",
            status: "playing"
        });
        assert.equal(forbidden.status, 403);

        const invalid = await postPresence(baseUrl, {
            secret: "secret",
            user: "Alice",
            game: "",
            status: "playing"
        });
        assert.equal(invalid.status, 400);

        const playing = await postPresence(baseUrl, {
            secret: "secret",
            user: " Alice ",
            game: " Hades ",
            status: "playing"
        });
        assert.equal(playing.status, 200);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].displayName, "Alice");
        assert.equal(sent[0].game, "Hades");
        assert.equal(sent[0].status, "playing");

        const duplicate = await postPresence(baseUrl, {
            secret: "secret",
            user: "Alice",
            game: "Hades",
            status: "playing"
        });
        assert.equal(duplicate.status, 200);
        assert.equal(sent.length, 1);

        const stopped = await postPresence(baseUrl, {
            secret: "secret",
            user: "Alice",
            game: "Hades",
            status: "stopped"
        });
        assert.equal(stopped.status, 200);
        assert.equal(sent.length, 2);
        assert.equal(sent[1].status, "stopped");
    });
});

test("POST /presence queues notices when Matrix delivery fails and retries later", async () => {
    await withApp({ failFirst: true }, async (baseUrl, sent, store, setFail) => {
        const queued = await postPresence(baseUrl, {
            secret: "secret",
            user: "Alice",
            game: "Hades",
            status: "playing"
        });
        assert.equal(queued.status, 202);
        assert.equal(sent.length, 0);
        assert.equal(store.listPendingNotices().length, 1);
        assert.equal(store.listPendingNotices()[0].attempts, 1);

        setFail(false);
        const ok = await postPresence(baseUrl, {
            secret: "secret",
            user: "Bob",
            game: "Portal 2",
            status: "playing"
        });
        assert.equal(ok.status, 200);
        assert.equal(store.listPendingNotices().length, 0);
        assert.deepEqual(
            sent.map(notice => [notice.displayName, notice.game, notice.status]),
            [["Alice", "Hades", "playing"], ["Bob", "Portal 2", "playing"]]
        );
    });
});
