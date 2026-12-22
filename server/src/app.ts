import express from "express";
import type { OutboxDispatcher } from "./outbox";
import type { PresenceStore } from "./state";

export interface AppDependencies {
    store: PresenceStore;
    dispatcher: OutboxDispatcher;
    apiSecret: string;
}

export function createApp({ store, dispatcher, apiSecret }: AppDependencies): express.Express {
    const app = express();
    app.use(express.json());

    app.post("/presence", async (req, res) => {
        const { secret, user, game, status } = req.body ?? {};

        if (secret !== apiSecret) {
            return res.status(403).send("Forbidden");
        }
        if (
            typeof user !== "string" || !user.trim() ||
            typeof game !== "string" || !game.trim() ||
            (status !== "playing" && status !== "stopped")
        ) {
            return res.status(400).send("Bad Request");
        }

        const displayName = user.trim();
        const gameName = game.trim();
        console.log(`Received update: ${displayName} is ${status} ${gameName}`);

        const notice = store.recordClientPresence(
            `client:${displayName.toLowerCase()}`,
            displayName,
            gameName,
            status
        );
        if (!notice) {
            return res.send("OK");
        }

        await dispatcher.flush();
        if (store.isNoticePending(notice.id)) {
            return res.status(202).send("Queued");
        }
        return res.send("OK");
    });

    return app;
}
