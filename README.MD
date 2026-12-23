# CSTV+ Relay (Node.js)

A lightweight, zero-dependency Node.js relay server for Counter-Strike 2 CSTV+ broadcasting.

This server acts as a middleman between your CS2 game servers and your viewers. CS2 servers send match fragments (video data) to this relay via HTTP POST, and viewers connect to it via HTTP GET to stream the match in-game without eating up your game server's bandwidth or CPU.

## Features
- **Zero Dependencies:** Written in pure Node.js, no `npm install` needed.
- **In-Memory Storage:** Extremely fast broadcasting, no database required. 
- **Multi-Channel Support:** Host multiple simultaneous matches on the same port (e.g. `streamA`, `streamB`).
- **Live Stats Dashboard:** Built-in web dashboard at `/stats` showing server uptime, live viewer counts per channel, and stream health.
- **Hot-Reload Whitelist:** Only allow specific channels to be created to prevent bot spam, configurable on-the-fly via `channels.json`.
- **Lowest Latency Possible:** Designed to serve chunks the instant they arrive from the CS2 server.

## Installation & Usage

1. **Install Node.js & Screen** on your server. If you are using Ubuntu/Debian, you can install them with:
   ```bash
   sudo apt update
   sudo apt install nodejs screen -y
   ```
2. Clone or download this repository to your server.
3. Edit `channels.json` to allow the channel names your servers will broadcast to:
   ```json
   {
     "allowed": ["streamA", "streamB", "tournament1"]
   }
   ```
4. **Run the server in the background:**
   To keep the server running after you close your terminal, use a tool like `screen` or `pm2`.
   
   **Using `screen` (Recommended & built-in on most Linux servers):**
   - **Start the server:** 
     ```bash
     screen -S cstv
     node server.js
     ```
   - **Detach (leave it running in background):** Press `Ctrl + A`, then hit `D`.
   - **Re-attach (view the console again):** 
     ```bash
     screen -r cstv
     ```
   - **Stop the server:** While attached, press `Ctrl + C`, then type `exit` to close the screen session.

   *(Alternatively, you can use `pm2 start server.js --name cstv` if you have PM2 installed).*

## Running for Events (Auto-Restart)

`screen` does not bring the relay back after a reboot or if the process is killed. For events, run it as a `systemd` service instead. Create `/etc/systemd/system/cstv.service` (adjust the user and paths):

```ini
[Unit]
Description=CSTV+ Relay
After=network.target

[Service]
User=cstv
WorkingDirectory=/opt/cs2-playcast-cstv-plus
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=1

[Install]
WantedBy=multi-user.target
```

Then start it and view its logs with:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cstv
journalctl -u cstv -f
```

### Settings

All settings are optional environment variables (`Environment=NAME=value` in the service file):

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on |
| `MAX_FRAGMENTS` | `7200` | Newest fragments kept per channel (about 6 hours). Lower it if the server is short on RAM |
| `CHANNEL_IDLE_MINUTES` | `60` | Free a channel's memory this long after its last upload |
| `MAX_UPLOAD_MB` | `64` | Largest single upload accepted |

Current memory use is shown on `/stats`.

### Tests

Run `node --test` in the project folder (requires Node.js 20 or newer).

## CS2 Game Server Configuration

In your CS2 server config (`server.cfg` or via RCON), add the following lines to start broadcasting. 

Replace `YOUR_SERVER_IP` with the IP address of the server running this Node.js script, and `streamA` with an allowed channel name from your `channels.json`:

```cfg
tv_enable 1
tv_broadcast_url "http://YOUR_SERVER_IP:8080/streamA"
tv_broadcast 1
```

*Note: You may need to restart the broadcast (`tv_broadcast 0; tv_broadcast 1`) if the server was already running.*

## Connecting as a Viewer

Viewers can watch the game by opening their CS2 console and typing:

```
playcast "http://YOUR_SERVER_IP:8080/streamA"
```

## Dashboard & Stats

You can monitor server health and viewer counts by visiting the stats dashboard in any web browser:

```
http://YOUR_SERVER_IP:8080/stats
```

The dashboard displays:
- Overall server uptime & total requests
- Live viewer count for each active channel
- "LIVE / OFFLINE" status indicating if the game server is actively sending data

## Notes on Production Use
By default, this server stores fragments in RAM. If the server is restarted, current match fragments are lost. For massive scale events (thousands of viewers), you may want to place this server behind a CDN (like Cloudflare) or adapt the script to write fragments to a Redis cluster or cloud storage.
