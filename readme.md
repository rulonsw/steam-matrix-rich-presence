# Steam Matrix Rich Presence Bridge

Relay Steam rich presence data to Matrix.

## Architecture
- `server/`: Matrix bot, `/presence` API, Steam poller, and SQLite-backed state/outbox. Plain Node.js; runs on Linux, macOS, and Windows.
- `client/`: Optional local process monitor for Steam on Windows, macOS, and Linux.

## Setup

Requires Node.js 20+ (Node 22 LTS recommended). From the repository root:

```bash
npm ci
npm run build
cp server/.env.example server/.env
# edit server/.env
npm run start:server
```

For development: `npm run dev:server`. For the optional local client, also `cp client/.env.example client/.env`, edit it, and run `npm run dev:client` (or `npm run start:client`).

Run `npm run ci` for the full local CI check: typecheck, build, and unit tests.

## Testing

```bash
npm run ci               # typecheck + build + unit tests + integration test
npm run smoke            # build + integration test only
npm run test:integration # integration test (requires a prior build)
```

The integration harness (`server/test/integration.test.ts`) starts mock Matrix and mock Steam HTTP servers on ephemeral localhost ports, launches the built server as a child process against a temporary SQLite database, and verifies Steam polling/transitions, `/presence` auth and dedupe, queued delivery across a crash/restart, persisted-state dedupe, and graceful SIGTERM shutdown on POSIX. No Docker or real Matrix/Steam credentials are needed. The server's `STEAM_API_BASE_URL` env override (default `https://api.steampowered.com`) is what points the poller at the mock Steam server.

## How it works
There are two ways presence can reach the Matrix room:

### Server-side Steam polling (recommended)
The server polls Steam's `ISteamUser/GetPlayerSummaries` endpoint for each configured user and posts a notice when they start or stop playing a game. No local client is needed.

- Get a free Steam Web API key (tied to your own Steam account) at <https://steamcommunity.com/dev/apikey> and set `STEAM_API_KEY`.
- Set `STEAM_USERS` to a comma-separated list of entries. Each entry accepts a SteamID64, a custom URL name, or a full `steamcommunity.com` profile URL, with an optional `:Display Name` suffix:
  - `76561198000000000:Alice`
  - `some_vanity_name:Bob`
  - `https://steamcommunity.com/id/carol:Carol`
  - `https://steamcommunity.com/profiles/76561198000000001:Dave`
- Custom URL names are resolved at startup (and retried by the poller if Steam is temporarily unreachable). If the display name is omitted, Steam's current persona name is used.
- Profiles need public **Game details** (or you need to be friends with them for friends-only game details). Friendship with the API key's account is not otherwise required.
- Steam only exposes the game name/App ID, not arbitrary custom rich presence text. Polling defaults to every 60s (`STEAM_POLL_INTERVAL`, minimum 15000ms).

### Local client (optional fallback)
The client monitors your system for running games launched via Steam (looking for processes within `steamapps/common` on Windows, macOS, or Linux). When a change is detected, it sends a POST request to the server's `/presence` endpoint, which then posts a notice to the configured Matrix room. Useful for private Steam profiles or non-Steam games.

### Call flow

- **Steam -> server:** `SteamPoller` calls `ResolveVanityURL` for unresolved custom URL names and batches `GetPlayerSummaries` for all resolved SteamID64s every `STEAM_POLL_INTERVAL` (default 60s), then records transitions in SQLite and queues outbox notices.
- **Server -> Matrix:** `OutboxDispatcher` sends queued notices through `matrix-bot-sdk` to `MATRIX_HOMESERVER_URL` (`whoami`, `/sync` long-poll, and `PUT .../rooms/<roomId>/send/m.room.message/<txn>` using `MATRIX_ACCESS_TOKEN`).
- **Local client -> server:** the optional client watches local processes and `POST`s to `API_ENDPOINT` (default `http://localhost:3000/presence`) with `API_SECRET`.
- **Test harness -> server/mocks:** the integration test points the server at local mock Matrix and Steam servers via `MATRIX_HOMESERVER_URL` and `STEAM_API_BASE_URL`; nothing touches production endpoints.

### Persistence and restarts
The server stores last-known presence and a pending-notice outbox in SQLite (`STATE_DB_PATH`, default `presence.db`). On restart, unchanged games are not re-announced and notices that failed or were queued before a crash are retried. Delivery is at-least-once: a crash after Matrix accepts a message but before its outbox row is deleted can repeat that notice. Notices that fail `OUTBOX_MAX_ATTEMPTS` times (default 10) are moved to a `dead_letter` table and logged. Local-client presence expires after `CLIENT_STATE_TTL_MS` (default 5 minutes) so a crashed client cannot suppress a later announcement for the same game. On `SIGINT`/`SIGTERM` it shuts down gracefully, flushing pending notices before closing the database; a second signal forces exit.

## Deployment
The processes are plain Node.js and are not tied to Debian or systemd. See [`deploy/README.md`](deploy/README.md) for systemd, macOS launchd, Windows Task Scheduler, and Docker Compose examples, plus configuration/state path details.
