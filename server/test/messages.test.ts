import assert from "node:assert/strict";
import test from "node:test";
import { buildPresenceMessage, escapeHtml } from "../src/messages";

test("buildPresenceMessage escapes HTML while keeping plain-text body", () => {
    const message = buildPresenceMessage({
        displayName: "A<lice>",
        game: "Rock & Roll <2>",
        status: "playing"
    });

    assert.equal(message.msgtype, "m.notice");
    assert.equal(message.format, "org.matrix.custom.html");
    assert.equal(message.body, "🎮 A<lice> is now playing **Rock & Roll <2>**");
    assert.equal(
        message.formatted_body,
        "🎮 A&lt;lice&gt; is now playing <b>Rock &amp; Roll &lt;2&gt;</b>"
    );
});

test("buildPresenceMessage formats stopped notices and escapeHtml handles quotes", () => {
    const message = buildPresenceMessage({
        displayName: "Alice",
        game: "Portal 2",
        status: "stopped"
    });

    assert.equal(message.body, "🛑 Alice stopped playing **Portal 2**");
    assert.equal(message.formatted_body, "🛑 Alice stopped playing <b>Portal 2</b>");
    assert.equal(escapeHtml(`"quoted"`), "&quot;quoted&quot;");
});
