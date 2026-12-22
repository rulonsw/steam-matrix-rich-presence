import type { OutboxNotice, PresenceStore } from "./state";

export type NoticeSender = (notice: OutboxNotice) => Promise<void>;

export interface OutboxDispatcherOptions {
    retryIntervalMs?: number;
    /** Notices are moved to dead_letter after this many failed attempts. */
    maxAttempts?: number;
}

const DEFAULT_MAX_ATTEMPTS = 10;

export class OutboxDispatcher {
    private chain: Promise<unknown> = Promise.resolve();
    private retryTimer: NodeJS.Timeout | undefined;
    private stopped = false;
    private readonly maxAttempts: number;

    constructor(
        private readonly store: PresenceStore,
        private readonly sender: NoticeSender,
        private readonly options: OutboxDispatcherOptions = {}
    ) {
        this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    }

    /**
     * Sends pending notices in order. Calls are serialized so a poll and an API
     * request cannot deliver the same notice twice concurrently.
     */
    flush(): Promise<number> {
        const run = this.chain.then(() => this.flushOnce());
        this.chain = run.then(() => undefined, () => undefined);
        return run.then(remaining => {
            this.scheduleRetry(remaining);
            return remaining;
        });
    }

    stop(): void {
        this.stopped = true;
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
    }

    private async flushOnce(): Promise<number> {
        const failed = new Set<number>();

        for (;;) {
            const pending = this.store.listPendingNotices().filter(notice => !failed.has(notice.id));
            if (pending.length === 0) {
                break;
            }

            for (const notice of pending) {
                try {
                    await this.sender(notice);
                    this.store.markNoticeSent(notice.id);
                } catch (e) {
                    failed.add(notice.id);
                    const message = e instanceof Error ? e.message : String(e);
                    const attempts = this.store.markNoticeFailed(notice.id, message);

                    if (this.maxAttempts > 0 && attempts >= this.maxAttempts) {
                        this.store.deadLetterNotice(notice.id, message);
                        console.error(
                            `Dead-lettering Matrix notice ${notice.id} after ${attempts} attempts ` +
                            `(source=${notice.source}, status=${notice.status}, game=${notice.game}): ${message}`
                        );
                    } else {
                        console.error(
                            `Failed to send Matrix notice ${notice.id} ` +
                            `(attempt ${attempts}/${this.maxAttempts}): ${message}`
                        );
                    }
                }
            }
        }

        return this.store.listPendingNotices().length;
    }

    private scheduleRetry(remaining: number): void {
        const interval = this.options.retryIntervalMs;
        if (!interval || this.stopped) {
            return;
        }
        if (remaining === 0) {
            if (this.retryTimer) {
                clearTimeout(this.retryTimer);
                this.retryTimer = undefined;
            }
            return;
        }
        if (!this.retryTimer) {
            this.retryTimer = setTimeout(() => {
                this.retryTimer = undefined;
                void this.flush().catch(e => {
                    console.error("Outbox retry failed:", e instanceof Error ? e.message : e);
                });
            }, interval);
        }
    }
}
