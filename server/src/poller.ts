import { applySteamSummaries } from "./presence";
import type { OutboxDispatcher } from "./outbox";
import type { PresenceStore } from "./state";
import {
    fetchPlayerSummaries,
    resolveSteamIdentifier,
    SteamTransientError,
    type ConfiguredSteamUser,
    type SteamPlayerSummary,
    type SteamUserEntry
} from "./steam";

export interface PollerLogger {
    log: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
}

export type SteamIdentifierResolver = (identifier: string, apiKey: string) => Promise<string | null>;
export type SteamSummaryFetcher = (ids: string[], apiKey: string) => Promise<SteamPlayerSummary[]>;

export interface SteamPollerOptions {
    store: PresenceStore;
    dispatcher: OutboxDispatcher;
    apiKey: string;
    entries: SteamUserEntry[];
    intervalMs: number;
    steamApiBaseUrl?: string;
    resolveIdentifier?: SteamIdentifierResolver;
    fetchSummaries?: SteamSummaryFetcher;
    logger?: PollerLogger;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isSteamId64(value: string): boolean {
    return /^\d{17}$/.test(value);
}

export class SteamPoller {
    private readonly store: PresenceStore;
    private readonly dispatcher: OutboxDispatcher;
    private readonly apiKey: string;
    private readonly intervalMs: number;
    private readonly resolveIdentifier: SteamIdentifierResolver;
    private readonly fetchSummaries: SteamSummaryFetcher;
    private readonly logger: PollerLogger;

    private readonly resolvedUsers: ConfiguredSteamUser[] = [];
    private unresolvedUsers: SteamUserEntry[] = [];
    private readonly warnedPrivateProfiles = new Set<string>();

    private timer: NodeJS.Timeout | undefined;
    private stopped = false;

    constructor(options: SteamPollerOptions) {
        this.store = options.store;
        this.dispatcher = options.dispatcher;
        this.apiKey = options.apiKey;
        this.intervalMs = options.intervalMs;
        const steamApiBaseUrl = options.steamApiBaseUrl;
        this.resolveIdentifier = options.resolveIdentifier ?? (
            (identifier, apiKey) => resolveSteamIdentifier(identifier, apiKey, undefined, steamApiBaseUrl)
        );
        this.fetchSummaries = options.fetchSummaries ?? (
            (ids, apiKey) => fetchPlayerSummaries(ids, apiKey, undefined, steamApiBaseUrl)
        );
        this.logger = options.logger ?? console;

        for (const entry of options.entries) {
            if (isSteamId64(entry.identifier)) {
                this.resolvedUsers.push({ steamId: entry.identifier, label: entry.label });
            } else {
                this.unresolvedUsers.push(entry);
            }
        }
    }

    get active(): boolean {
        return this.resolvedUsers.length > 0 || this.unresolvedUsers.length > 0;
    }

    get resolvedCount(): number {
        return this.resolvedUsers.length;
    }

    get unresolvedCount(): number {
        return this.unresolvedUsers.length;
    }

    start(): void {
        if (this.stopped || !this.active) {
            return;
        }
        void this.loop();
    }

    stop(): void {
        this.stopped = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }

    /**
     * Runs one poll/retry/outbox-flush cycle. Exposed for deterministic tests;
     * normal scheduling happens through start()/stop().
     */
    async runCycle(): Promise<void> {
        try {
            await this.resolvePendingUsers();

            if (this.resolvedUsers.length > 0) {
                const summaries = await this.fetchSummaries(
                    this.resolvedUsers.map(user => user.steamId),
                    this.apiKey
                );
                const notices = applySteamSummaries(
                    this.store,
                    this.resolvedUsers,
                    summaries,
                    this.warnedPrivateProfiles
                );
                for (const notice of notices) {
                    if (notice.status === "playing") {
                        this.logger.log(`Steam: ${notice.displayName} started playing ${notice.game}`);
                    } else {
                        this.logger.log(`Steam: ${notice.displayName} stopped playing ${notice.game}`);
                    }
                }
            }
        } catch (e) {
            this.logger.error("Steam poll failed:", errorMessage(e));
        } finally {
            try {
                await this.dispatcher.flush();
            } catch (e) {
                this.logger.error("Outbox flush failed:", errorMessage(e));
            }
        }
    }

    private async loop(): Promise<void> {
        if (this.stopped) {
            return;
        }
        await this.runCycle();
        if (this.stopped || !this.active) {
            return;
        }
        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.loop();
        }, this.intervalMs);
    }

    private async resolvePendingUsers(): Promise<void> {
        if (this.unresolvedUsers.length === 0) {
            return;
        }

        const pending = [...this.unresolvedUsers];
        for (const entry of pending) {
            try {
                const steamId = await this.resolveIdentifier(entry.identifier, this.apiKey);
                if (!steamId) {
                    this.logger.error(`Could not resolve Steam user "${entry.identifier}"; ignoring entry.`);
                    this.unresolvedUsers = this.unresolvedUsers.filter(item => item !== entry);
                    continue;
                }

                if (!this.resolvedUsers.some(user => user.steamId === steamId)) {
                    this.resolvedUsers.push({ steamId, label: entry.label });
                }
                this.unresolvedUsers = this.unresolvedUsers.filter(item => item !== entry);
                this.logger.log(`Resolved Steam user "${entry.identifier}" -> ${steamId}`);
            } catch (e) {
                if (e instanceof SteamTransientError) {
                    this.logger.warn(`Steam: could not resolve "${entry.identifier}" yet (will retry): ${e.message}`);
                    continue;
                }
                throw e;
            }
        }
    }
}
