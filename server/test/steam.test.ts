import assert from "node:assert/strict";
import test from "node:test";
import {
    currentGameFromSummary,
    fetchPlayerSummaries,
    parseSteamUsers,
    resolveSteamIdentifier,
    SteamConfigError,
    SteamTransientError,
    type FetchLike,
    type HttpResponseLike
} from "../src/steam";

function jsonResponse(status: number, body: unknown, ok = status >= 200 && status < 300): HttpResponseLike {
    return {
        ok,
        status,
        json: async () => body
    };
}

test("parseSteamUsers supports SteamID64, vanity names, labels, and profile URLs", () => {
    assert.deepEqual(
        parseSteamUsers("76561198000000000:Alice, some_vanity : Bob\n76561198000000001"),
        [
            { identifier: "76561198000000000", label: "Alice" },
            { identifier: "some_vanity", label: "Bob" },
            { identifier: "76561198000000001", label: undefined }
        ]
    );

    assert.deepEqual(parseSteamUsers("https://steamcommunity.com/id/alice:Alice"), [
        { identifier: "alice", label: "Alice" }
    ]);
    assert.deepEqual(parseSteamUsers("steamcommunity.com/profiles/76561198000000000/"), [
        { identifier: "76561198000000000", label: undefined }
    ]);
});

test("parseSteamUsers rejects malformed entries and unsupported URLs clearly", () => {
    assert.throws(
        () => parseSteamUsers("https://steamcommunity.com/profiles/not-a-steamid"),
        (e: unknown) => e instanceof SteamConfigError && /17-digit SteamID64/.test(e.message)
    );
    assert.throws(
        () => parseSteamUsers("https://example.com/id/alice"),
        (e: unknown) => e instanceof SteamConfigError && /Unsupported Steam profile URL/.test(e.message)
    );
    assert.throws(
        () => parseSteamUsers("bad name:Label"),
        (e: unknown) => e instanceof SteamConfigError && /Invalid STEAM_USERS entry/.test(e.message)
    );
});

test("resolveSteamIdentifier treats invalid vanity names differently from transient failures", async () => {
    const numeric = await resolveSteamIdentifier("76561198000000000", "key", async () => {
        throw new Error("should not call Steam for a SteamID64");
    });
    assert.equal(numeric, "76561198000000000");

    const resolved = await resolveSteamIdentifier("alice", "key", async url => {
        assert.equal(url.searchParams.get("key"), "key");
        assert.equal(url.searchParams.get("vanityurl"), "alice");
        return jsonResponse(200, { response: { success: 1, steamid: "76561198000000000" } });
    });
    assert.equal(resolved, "76561198000000000");

    const missing = await resolveSteamIdentifier("nobody_here", "key", async () =>
        jsonResponse(200, { response: { success: 42, message: "No match" } })
    );
    assert.equal(missing, null);

    await assert.rejects(
        () => resolveSteamIdentifier("alice", "key", async () => {
            throw new Error("DNS failure");
        }),
        (e: unknown) => e instanceof SteamTransientError && /DNS failure/.test(e.message)
    );
    await assert.rejects(
        () => resolveSteamIdentifier("alice", "key", async () => jsonResponse(503, {})),
        (e: unknown) => e instanceof SteamTransientError && /HTTP 503/.test(e.message)
    );
});

test("fetchPlayerSummaries batches Steam IDs in groups of 100", async () => {
    const ids = Array.from({ length: 205 }, (_, index) => String(76561198000000000n + BigInt(index)));
    const requests: string[][] = [];
    const fetchImpl: FetchLike = async url => {
        assert.equal(url.searchParams.get("key"), "key");
        const chunk = (url.searchParams.get("steamids") ?? "").split(",");
        requests.push(chunk);
        return jsonResponse(200, {
            response: { players: chunk.map(steamid => ({ steamid })) }
        });
    };

    const players = await fetchPlayerSummaries(ids, "key", fetchImpl);
    assert.deepEqual(requests.map(chunk => chunk.length), [100, 100, 5]);
    assert.equal(players.length, 205);
});

test("fetchPlayerSummaries surfaces Steam failures as transient", async () => {
    await assert.rejects(
        () => fetchPlayerSummaries(["76561198000000000"], "key", async () => jsonResponse(500, {})),
        (e: unknown) => e instanceof SteamTransientError && /HTTP 500/.test(e.message)
    );
});

test("currentGameFromSummary prefers game name and falls back to App ID", () => {
    assert.equal(currentGameFromSummary({ steamid: "1", gameextrainfo: " Hades " }), "Hades");
    assert.equal(currentGameFromSummary({ steamid: "1", gameid: "1145360" }), "App 1145360");
    assert.equal(currentGameFromSummary({ steamid: "1", gameextrainfo: "  ", gameid: "730" }), "App 730");
    assert.equal(currentGameFromSummary({ steamid: "1" }), null);
});
