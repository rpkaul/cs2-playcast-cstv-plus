# CSTV+ Relay for Counter-Strike 2

Stream CS2 matches to viewers in-game with `tv_broadcast` and `playcast`, without using your game server's bandwidth. One Node.js file, no dependencies, no database.

```
CS2 server  --- uploads match data --->  CSTV+ relay  --- streams to --->  Viewers
            (tv_broadcast)               (this repo)                       (playcast)
```

- **Multiple matches at once:** each match gets its own channel on the same port
- **Live dashboard:** viewers, peak, channel status and memory use at `/stats`
- **Channel whitelist:** edit `channels.json` at any time, no restart needed
- **Built to stay up:** limits on memory and upload size, and unexpected errors don't stop other matches

## Quick Start

You need [Node.js](https://nodejs.org) 18 or newer and an open TCP port (8080 by default).

**1. Start the relay**

```bash
git clone https://github.com/rpkaul/cs2-playcast-cstv-plus.git
cd cs2-playcast-cstv-plus
node server.js
```

**2. Start broadcasting** by adding this to your CS2 server's `server.cfg`:

```cfg
tv_enable 1
tv_broadcast_url "http://YOUR_RELAY_IP:8080/streamA"
tv_broadcast 1
```

If the server is already running, restart the broadcast with `tv_broadcast 0; tv_broadcast 1`.

**3. Watch** by entering this in the CS2 console:

```
playcast "http://YOUR_RELAY_IP:8080/streamA"
```

**4. Check that it works** at `http://YOUR_RELAY_IP:8080/stats`. The channel should show **LIVE**.

> Viewers can join once a few fragments have arrived. The stream runs several fragments behind the game (roughly 20 seconds) to keep playback smooth.

## Channels

A channel is the last part of the URL, such as `streamA`. Only names listed in `channels.json` can be created:

```json
{
  "allowed": ["streamA", "streamB", "tournament1"]
}
```

Give each game server its own channel. Two servers on the same channel will overwrite each other.

If an edit leaves the file invalid, the relay keeps using the last valid list. If the file is missing or invalid **at startup**, every channel name is allowed.

## Running for Events

Use `systemd` on Linux so the relay restarts after a crash or reboot. This example assumes the repo is in `/opt/cs2-playcast-cstv-plus` and a `cstv` user exists (`sudo useradd -r cstv`).

Create `/etc/systemd/system/cstv.service`:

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

Then start it and follow the logs:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cstv
journalctl -u cstv -f
```

For a quick session, `screen -S cstv node server.js` also works, but it won't restart by itself.

**Updating:** run `git pull`, then `sudo systemctl restart cstv`. Do this between matches: match data is kept in memory, so a restart interrupts live broadcasts.

## Settings

All settings are optional environment variables. In the service file, add them under `[Service]` as `Environment=PORT=9000`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on |
| `MAX_FRAGMENTS` | `7200` | Newest fragments kept per channel (about 6 hours). Lower it if you are short on RAM |
| `CHANNEL_IDLE_MINUTES` | `60` | Free a channel's memory this long after its last upload |
| `MAX_UPLOAD_MB` | `64` | Largest single upload accepted |

## Security

**The relay has no upload password.** Anyone who can reach it and knows an allowed channel name can overwrite that stream. The `/stats` page is public too.

On the public internet, put it behind a reverse proxy that only accepts uploads from your game servers, and block direct access to port 8080 in your firewall. Example for nginx:

```nginx
server {
    listen 80;
    client_max_body_size 64m;

    location / {
        limit_except GET {
            allow YOUR_GAME_SERVER_IP;
            deny all;
        }
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header X-Forwarded-For $remote_addr;
    }
}
```

With this setup, leave `:8080` out of the broadcast and playcast URLs.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| Channel isn't on `/stats` | Is `tv_broadcast_url` correct, and can the game server reach the relay's port? |
| Log says `Rejected unauthorized channel` | Add the channel name to `channels.json` |
| Channel shows **OFFLINE** | No data for 30 seconds. Restart the broadcast with `tv_broadcast 0; tv_broadcast 1` |
| `playcast` doesn't connect | Wait for a few fragments to arrive, then check the channel name and firewall |
| `address already in use` | Another program is using the port. Stop it or set `PORT` |
| Viewer count looks low | Viewers are counted by IP address, so people sharing a connection count as one |
| Memory use is high | Lower `MAX_FRAGMENTS` |

## Large Audiences

For thousands of viewers, put a CDN in front of the relay. It sends no cache headers of its own, so you need to set the caching rules on the CDN. Viewer counts will also be lower than the real number, because cached requests never reach the relay.

## Credits

Based on Valve's reference playcast web server, with added channels, statistics and stability fixes.
