# Steam Matrix Rich Presence Bridge

Relay Steam rich presence data to Matrix.

## Architecture
- `server/`: Matrix bot and status API.
- `client/`: Local process monitor for Steam on macOS.

## Setup

### Server
1. `cd server`
2. `npm install`
3. `cp .env.example .env`
4. Update `.env` with your Matrix access token and room ID.
5. `npm run dev`

### Client
1. `cd client`
2. `npm install`
3. `cp .env.example .env`
4. Update `.env` with your API secret and preferred name.
5. `npm run dev`

## How it works
There are two ways presence can reach the Matrix room:

### Server-side Steam polling (recommended)
The server polls Steam's `ISteamUser/GetPlayerSummaries` endpoint for each configured user and posts a notice when they start or stop playing a game. No local client is needed.

- Get a free Steam Web API key (tied to your own Steam account) at <https://steamcommunity.com/dev/apikey> and set `STEAM_API_KEY`.
- Set `STEAM_USERS` to a comma-separated list of `<SteamID64 or custom URL name>[:Display Name]`. For example: `76561198000000000:Alice,some_vanity_name:Bob`.
  - A homie's **custom URL name** is the part after `steamcommunity.com/id/` on their profile (or set under Steam → Edit Profile → Custom URL).
  - Their **SteamID64** is the 17-digit number after `steamcommunity.com/profiles/` on their profile. Profiles with a custom URL still have one; your server resolves the custom URL automatically via `ResolveVanityURL`.
  - The display name is optional; if omitted, Steam's current persona name is used.
- Profiles need public **Game details** (or you need to be friends with them for friends-only game details). Friendship with the API key's account is not otherwise required.
- Steam only exposes the game name/App ID, not arbitrary custom rich presence text. Polling defaults to every 60s (`STEAM_POLL_INTERVAL`, minimum 15000ms).

### Local client (optional fallback)
The client monitors your system for running games launched via Steam (specifically looking for processes within `steamapps/common`). When a change is detected, it sends a POST request to the server's `/presence` endpoint, which then posts a notice to the configured Matrix room. Useful for private Steam profiles or non-Steam games. The server requires `API_SECRET` for this endpoint either way.

## Debian deployment (systemd)

The example units in `deploy/` assume the repo lives at `/opt/steam-matrix-presence` and runs as a dedicated `steam-matrix` user. Adjust `User`, `Group`, `WorkingDirectory`, and paths in the units if yours differ.

1. Create the service user and install dependencies as that user:
   ```bash
   sudo useradd --system --home-dir /opt/steam-matrix-presence --shell /usr/sbin/nologin steam-matrix
   sudo chown -R steam-matrix:steam-matrix /opt/steam-matrix-presence
   cd /opt/steam-matrix-presence
   sudo -u steam-matrix npm ci
   sudo -u steam-matrix npm run build
   ```
2. Create and fill in `.env` files:
   ```bash
   sudo -u steam-matrix cp server/.env.example server/.env
   sudo -u steam-matrix cp client/.env.example client/.env
   # edit both files, then lock them down
   sudo chmod 600 server/.env client/.env
   ```
3. Install and start the server unit:
   ```bash
   sudo cp deploy/steam-matrix-server.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now steam-matrix-server
   journalctl -u steam-matrix-server -f
   ```
4. The client unit (`deploy/steam-matrix-client.service`) is optional and only needed if the client runs on the same Debian machine. On a desktop with Steam, set `User=` to your logged-in desktop user and install it the same way. If only the Matrix server is on the Debian box, point `API_ENDPOINT` at it from whichever machine runs the client.

The server stores its Matrix sync state in `/var/lib/steam-matrix/bot.json` (via `StateDirectory` and `MATRIX_STORAGE_PATH`).
