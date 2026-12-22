# Deployment

Both processes are portable Node.js apps (Node.js 20+, Node 22 LTS recommended). Configuration comes from environment variables or a local `.env`; nothing in the runtime depends on systemd, Debian, or fixed paths. Use whichever supervisor or container runtime fits the machine.

- **Server**: Matrix bot, `/presence` API, Steam poller, and SQLite state/outbox. Runs headless on Linux, macOS, or Windows.
- **Client** (optional fallback): local Steam process watcher. It needs visibility into the machine where Steam is running, so run it as the desktop user rather than in a container.

## Build

From the repository root:

```bash
npm ci
npm run build
cp server/.env.example server/.env
cp client/.env.example client/.env   # only if using the local client
```

Fill in both `.env` files and lock them down where appropriate. Run `npm run ci` to run typecheck, build, and tests locally.

## Configuration and state paths

The server writes two files, both configurable:

| Variable | Default | Purpose |
| --- | --- | --- |
| `MATRIX_STORAGE_PATH` | `bot.json` | Matrix bot sync state |
| `STATE_DB_PATH` | `presence.db` | SQLite presence state and pending-notice outbox |
| `CLIENT_STATE_TTL_MS` | `300000` | Local-client presence older than this is treated as stale and may be announced again |
| `OUTBOX_RETRY_INTERVAL` | `15000` | Milliseconds between retries of queued Matrix notices |
| `OUTBOX_MAX_ATTEMPTS` | `10` | Failed send attempts before a notice is moved to the `dead_letter` table |

`STEAM_API_BASE_URL` (default `https://api.steampowered.com`) can override the Steam Web API base for the integration harness or other mock testing.

Relative paths are resolved against the process working directory. For service managers, prefer absolute paths in a writable directory owned by the service user. `STATE_DB_PATH`'s parent directory is created automatically.

The presence state in SQLite is what makes restarts safe: an unchanged game is not re-announced, and notices queued before a crash are delivered after restart. Permanently undeliverable notices are moved to `dead_letter` and logged after `OUTBOX_MAX_ATTEMPTS` tries. Delivery is at-least-once: if the process crashes after Matrix accepts a message but before its outbox row is deleted, that notice may be delivered again after restart. On `SIGINT`/`SIGTERM` the server stops polling, closes HTTP, flushes the outbox, closes the database, and stops the Matrix client; a second signal during shutdown forces immediate exit.

## Linux (systemd)

Example units live in `deploy/systemd/` and assume the repo is at `/opt/steam-matrix-presence` running as a dedicated `steam-matrix` user. Adjust `User`, `Group`, `WorkingDirectory`, and paths if yours differ.

```bash
sudo useradd --system --home-dir /opt/steam-matrix-presence --shell /usr/sbin/nologin steam-matrix
sudo chown -R steam-matrix:steam-matrix /opt/steam-matrix-presence
cd /opt/steam-matrix-presence
sudo -u steam-matrix npm ci
sudo -u steam-matrix npm run build
sudo -u steam-matrix cp server/.env.example server/.env
sudo -u steam-matrix cp client/.env.example client/.env
sudo chmod 600 server/.env client/.env
# edit both .env files

sudo cp deploy/systemd/steam-matrix-server.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now steam-matrix-server
journalctl -u steam-matrix-server -f
```

The server unit sets `MATRIX_STORAGE_PATH=/var/lib/steam-matrix/bot.json` and `STATE_DB_PATH=/var/lib/steam-matrix/presence.db` using systemd's `StateDirectory=steam-matrix`; those two env vars are optional and portable.

The client unit (`deploy/systemd/steam-matrix-client.service`) is optional and only for a Steam machine running systemd. Set `User=` to the logged-in desktop user.

## macOS (launchd)

Templates live in `deploy/launchd/`. They assume the repo is at `/opt/steam-matrix-presence`; edit the paths and replace `/usr/local/bin/node` with the output of `which node` (for example `/opt/homebrew/bin/node` on Apple Silicon).

```bash
cp deploy/launchd/com.steammatrix.server.plist ~/Library/LaunchAgents/
# edit paths in ~/Library/LaunchAgents/com.steammatrix.server.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.steammatrix.server.plist
# logs: /tmp/steam-matrix-server.log and /tmp/steam-matrix-server.err.log
```

For the client, copy and edit `deploy/launchd/com.steammatrix.client.plist` the same way. To reload after changes: `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.steammatrix.server.plist` then bootstrap again.

## Windows (Task Scheduler)

`deploy/windows/install-tasks.ps1` registers the server (and optionally the client) as a scheduled task that runs at logon with the working directory set correctly so `.env` is found:

```powershell
npm ci
npm run build
Copy-Item server\.env.example server\.env
Copy-Item client\.env.example client\.env
# edit both .env files

powershell -ExecutionPolicy Bypass -File deploy\windows\install-tasks.ps1
# include the local client too:
powershell -ExecutionPolicy Bypass -File deploy\windows\install-tasks.ps1 -IncludeClient
```

Remove the tasks with `Unregister-ScheduledTask -TaskName SteamMatrixServer` (and `SteamMatrixClient` if installed). NSSM, WinSW, or PM2 can also supervise the same `node dist/index.js` commands.

## Docker Compose (any OS with Docker)

The server image builds from the repo root `Dockerfile`; the client is not containerized because it needs host Steam process visibility.

```bash
cp server/.env.example server/.env
# edit server/.env
docker compose -f deploy/docker-compose.yml up -d --build
```

Compose maps host port `3000` to the server, overrides `PORT=3000` inside the container, and keeps `bot.json` + `presence.db` in the named volume `steam-matrix-data` mounted at `/data`.

## Other supervisors

Any process manager works. Run `node server/dist/index.js` from the `server/` directory and `node client/dist/index.js` from `client/`, or use the root scripts `npm run start:server` and `npm run start:client`. Make sure the working directory is the workspace directory (or set `MATRIX_STORAGE_PATH`, `STATE_DB_PATH`, and load env vars another way) so `.env` is picked up.
