import type { PresenceNotice, PresenceStore } from "./state";
import {
    currentGameFromSummary,
    type ConfiguredSteamUser,
    type SteamPlayerSummary
} from "./steam";

/**
 * Applies a batch of Steam summaries to persisted state. Transitions are
 * enqueued in the outbox; sending happens separately so one Matrix failure
 * cannot stop other users' updates from being recorded.
 */
export function applySteamSummaries(
    store: PresenceStore,
    users: ConfiguredSteamUser[],
    summaries: SteamPlayerSummary[],
    warnedPrivateProfiles: Set<string> = new Set()
): PresenceNotice[] {
    const summaryBySteamId = new Map(summaries.map(player => [player.steamid, player]));
    const notices: PresenceNotice[] = [];

    for (const user of users) {
        const summary = summaryBySteamId.get(user.steamId);
        if (!summary) {
            continue;
        }

        const displayName = user.label || summary.personaname || `Steam user ${user.steamId.slice(-4)}`;
        if (summary.communityvisibilitystate !== 3 && !warnedPrivateProfiles.has(user.steamId)) {
            warnedPrivateProfiles.add(user.steamId);
            console.warn(`Steam profile for ${displayName} is not public; game activity may be hidden.`);
        }

        const notice = store.recordSteamPresence(
            `steam:${user.steamId}`,
            displayName,
            currentGameFromSummary(summary)
        );
        if (notice) {
            notices.push(notice);
        }
    }

    return notices;
}
