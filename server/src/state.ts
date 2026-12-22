import Database from "better-sqlite3";
import fs from "fs";
import path from "path";

export type PresenceStatus = "playing" | "stopped";
export type StoredPresenceStatus = PresenceStatus | "idle";

export interface PresenceNotice {
    source: string;
    displayName: string;
    game: string;
    status: PresenceStatus;
}

export interface StoredPresence {
    source: string;
    displayName: string;
    game: string | null;
    status: StoredPresenceStatus;
    updatedAt: string;
}

export interface OutboxNotice extends PresenceNotice {
    id: number;
    createdAt: string;
    attempts: number;
    lastError: string | null;
}

export interface DeadLetterNotice extends OutboxNotice {
    originalId: number;
    deadLetteredAt: string;
}

export interface PresenceStoreOptions {
    /**
     * Client-sourced presence rows older than this are treated as stale, so a
     * later matching update is announced instead of being deduped forever.
     */
    clientStateTtlMs?: number;
    now?: () => number;
}

const DEFAULT_CLIENT_STATE_TTL_MS = 5 * 60 * 1000;

interface StoredPresenceRow {
    source: string;
    display_name: string;
    game: string | null;
    status: StoredPresenceStatus;
    updated_at: string;
}

interface OutboxRow {
    id: number;
    source: string;
    display_name: string;
    game: string;
    status: PresenceStatus;
    created_at: string;
    attempts: number;
    last_error: string | null;
}

interface DeadLetterRow extends OutboxRow {
    original_id: number;
    dead_lettered_at: string;
}

function mapOutboxRow(row: OutboxRow): OutboxNotice {
    return {
        id: row.id,
        source: row.source,
        displayName: row.display_name,
        game: row.game,
        status: row.status,
        createdAt: row.created_at,
        attempts: row.attempts,
        lastError: row.last_error
    };
}

export class PresenceStore {
    private db: Database.Database;
    private readonly clientStateTtlMs: number;
    private readonly now: () => number;

    constructor(dbPath: string, options: PresenceStoreOptions = {}) {
        if (dbPath !== ":memory:") {
            fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
        }

        this.clientStateTtlMs = options.clientStateTtlMs ?? DEFAULT_CLIENT_STATE_TTL_MS;
        this.now = options.now ?? Date.now;

        this.db = new Database(dbPath);
        this.db.pragma("journal_mode = WAL");
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS presence (
                source TEXT PRIMARY KEY,
                display_name TEXT NOT NULL,
                game TEXT,
                status TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS outbox (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source TEXT NOT NULL,
                display_name TEXT NOT NULL,
                game TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                last_error TEXT
            );

            CREATE TABLE IF NOT EXISTS dead_letter (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                original_id INTEGER NOT NULL,
                source TEXT NOT NULL,
                display_name TEXT NOT NULL,
                game TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL,
                attempts INTEGER NOT NULL,
                last_error TEXT,
                dead_lettered_at TEXT NOT NULL
            );
        `);
    }

    getPresence(source: string): StoredPresence | undefined {
        const row = this.db.prepare(`
            SELECT source, display_name, game, status, updated_at
            FROM presence
            WHERE source = ?
        `).get(source) as StoredPresenceRow | undefined;

        if (!row) {
            return undefined;
        }

        return {
            source: row.source,
            displayName: row.display_name,
            game: row.game,
            status: row.status,
            updatedAt: row.updated_at
        };
    }

    /**
     * Records the latest polled game for a Steam source and queues a notice only
     * when the game actually changed relative to the persisted state.
     */
    recordSteamPresence(source: string, displayName: string, currentGame: string | null): OutboxNotice | null {
        const transition = this.db.transaction((): OutboxNotice | null => {
            const previous = this.getPresence(source);
            const previousGame = previous?.status === "playing" ? previous.game : null;

            if (currentGame === previousGame) {
                return null;
            }

            let notice: PresenceNotice | null = null;
            if (currentGame !== null) {
                notice = { source, displayName, game: currentGame, status: "playing" };
            } else if (previousGame !== null) {
                notice = { source, displayName, game: previousGame, status: "stopped" };
            }

            const nextStatus: StoredPresenceStatus =
                currentGame !== null ? "playing" : previousGame !== null ? "stopped" : "idle";
            const nextGame = currentGame ?? previousGame;

            this.upsertPresence(source, displayName, nextGame, nextStatus);
            return notice ? this.enqueueNotice(notice) : null;
        });

        return transition();
    }

    /**
     * Records an explicit update from the local /presence fallback client.
     * Fresh duplicate updates matching the persisted state are ignored. Stale
     * client state expires after clientStateTtlMs so a client that died without
     * sending "stopped" cannot suppress a later announcement for the same game.
     */
    recordClientPresence(
        source: string,
        displayName: string,
        game: string,
        status: PresenceStatus
    ): OutboxNotice | null {
        const transition = this.db.transaction((): OutboxNotice | null => {
            const previous = this.getPresence(source);
            if (previous && previous.status === status && previous.game === game && !this.isStaleClientState(previous)) {
                return null;
            }

            this.upsertPresence(source, displayName, game, status);
            return this.enqueueNotice({ source, displayName, game, status });
        });

        return transition();
    }

    listPendingNotices(): OutboxNotice[] {
        const rows = this.db.prepare(`
            SELECT id, source, display_name, game, status, created_at, attempts, last_error
            FROM outbox
            ORDER BY id ASC
        `).all() as OutboxRow[];

        return rows.map(mapOutboxRow);
    }

    markNoticeSent(id: number): void {
        this.db.prepare("DELETE FROM outbox WHERE id = ?").run(id);
    }

    markNoticeFailed(id: number, error: string): number {
        this.db.prepare(`
            UPDATE outbox
            SET attempts = attempts + 1, last_error = ?
            WHERE id = ?
        `).run(error, id);

        const row = this.db.prepare("SELECT attempts FROM outbox WHERE id = ?").get(id) as
            | { attempts: number }
            | undefined;
        return row?.attempts ?? 0;
    }

    /**
     * Moves an undeliverable notice out of the active outbox and into the
     * dead_letter table. Returns the original notice, or undefined if it was
     * already delivered/removed.
     */
    deadLetterNotice(id: number, error: string): OutboxNotice | undefined {
        const transition = this.db.transaction((): OutboxNotice | undefined => {
            const row = this.db.prepare(`
                SELECT id, source, display_name, game, status, created_at, attempts, last_error
                FROM outbox
                WHERE id = ?
            `).get(id) as OutboxRow | undefined;
            if (!row) {
                return undefined;
            }

            const notice = mapOutboxRow(row);
            this.db.prepare(`
                INSERT INTO dead_letter (
                    original_id, source, display_name, game, status,
                    created_at, attempts, last_error, dead_lettered_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                notice.id,
                notice.source,
                notice.displayName,
                notice.game,
                notice.status,
                notice.createdAt,
                notice.attempts,
                error,
                new Date(this.now()).toISOString()
            );
            this.db.prepare("DELETE FROM outbox WHERE id = ?").run(id);
            return notice;
        });

        return transition();
    }

    listDeadLetters(): DeadLetterNotice[] {
        const rows = this.db.prepare(`
            SELECT id, original_id, source, display_name, game, status,
                   created_at, attempts, last_error, dead_lettered_at
            FROM dead_letter
            ORDER BY id ASC
        `).all() as DeadLetterRow[];

        return rows.map(row => ({
            ...mapOutboxRow({ ...row, id: row.original_id }),
            id: row.id,
            originalId: row.original_id,
            deadLetteredAt: row.dead_lettered_at
        }));
    }

    isNoticePending(id: number): boolean {
        return this.db.prepare("SELECT 1 FROM outbox WHERE id = ?").get(id) !== undefined;
    }

    close(): void {
        if (this.db.open) {
            this.db.close();
        }
    }

    private isStaleClientState(state: StoredPresence): boolean {
        const updatedAt = Date.parse(state.updatedAt);
        if (!Number.isFinite(updatedAt)) {
            return true;
        }
        return this.now() - updatedAt > this.clientStateTtlMs;
    }

    private upsertPresence(source: string, displayName: string, game: string | null, status: StoredPresenceStatus): void {
        this.db.prepare(`
            INSERT INTO presence (source, display_name, game, status, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(source) DO UPDATE SET
                display_name = excluded.display_name,
                game = excluded.game,
                status = excluded.status,
                updated_at = excluded.updated_at
        `).run(source, displayName, game, status, new Date(this.now()).toISOString());
    }

    private enqueueNotice(notice: PresenceNotice): OutboxNotice {
        const createdAt = new Date(this.now()).toISOString();
        const result = this.db.prepare(`
            INSERT INTO outbox (source, display_name, game, status, created_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(notice.source, notice.displayName, notice.game, notice.status, createdAt);

        const id = Number(result.lastInsertRowid);
        return {
            ...notice,
            id,
            createdAt,
            attempts: 0,
            lastError: null
        };
    }
}
