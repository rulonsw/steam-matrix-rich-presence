import type { PresenceNotice } from "./state";

export interface MatrixNoticeContent {
    msgtype: "m.notice";
    body: string;
    format: "org.matrix.custom.html";
    formatted_body: string;
}

export function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

export function buildPresenceMessage(
    notice: Pick<PresenceNotice, "displayName" | "game" | "status">
): MatrixNoticeContent {
    const body = notice.status === "playing"
        ? `🎮 ${notice.displayName} is now playing **${notice.game}**`
        : `🛑 ${notice.displayName} stopped playing **${notice.game}**`;
    const formattedBody = notice.status === "playing"
        ? `🎮 ${escapeHtml(notice.displayName)} is now playing <b>${escapeHtml(notice.game)}</b>`
        : `🛑 ${escapeHtml(notice.displayName)} stopped playing <b>${escapeHtml(notice.game)}</b>`;

    return {
        msgtype: "m.notice",
        body,
        format: "org.matrix.custom.html",
        formatted_body: formattedBody
    };
}
