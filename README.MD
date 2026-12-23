# CSTV+ Relay for Counter-Strike 2

Stream CS2 matches to viewers in-game with `tv_broadcast` and `playcast`, without using your game server's bandwidth. One Node.js file, no dependencies, no database.

```
CS2 server  --- uploads match data --->  CSTV+ relay  --- streams to --->  Viewers
            (tv_broadcast)               (this repo)                       (playcast)
```

- **10+ matches at once:** each match gets its own channel and `playcast` command on the same port
- **Live dashboard:** status, map, viewers and the `playcast` command for every channel at `/stats`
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

## Running 10 Servers

One relay handles all of them. Give each game server its own channel:

| Game server | `tv_broadcast_url` | Viewers enter |
| --- | --- | --- |
| Server 1 | `"http://YOUR_RELAY_IP:8080/streamA"` | `playcast "http://YOUR_RELAY_IP:8080/streamA"` |
| Server 2 | `"http://YOUR_RELAY_IP:8080/streamB"` | `playcast "http://YOUR_RELAY_IP:8080/streamB"` |
| ... | ... | ... |
| Server 10 | `"http://YOUR_RELAY_IP:8080/streamJ"` | `playcast "http://YOUR_RELAY_IP:8080/streamJ"` |

`/stats` lists every channel with its `playcast` command ready to copy. Never point two servers at the same channel, because they overwrite each other.

`streamA` to `streamJ` and `tournament1` are allowed by default. To use other names, edit `channels.json`; no restart is needed:

```json
{
  "allowed": ["match1", "match2", "grand-final"]
}
```

If an edit leaves the file invalid, the relay keeps using the last valid list. If the file is missing or invalid **at startup**, every channel name is allowed.

**Memory:** all channels share 1 GB of match data by default. When it is full, the oldest fragments of the largest channel are dropped, which doesn't affect live viewers. The Node.js process needs more than the match data itself, so use a machine with at least 2 GB free or lower `MAX_MEMORY_MB`.

## Hosting with Cloudflare

Cloudflare's free plan can publish the relay and serve viewers from its network. The relay still runs on a machine of yours. One of your game servers works, so this adds no hosting cost.

```
10 CS2 servers  --->  relay on your machine  --->  Cloudflare  --->  viewers
```

You need a domain on Cloudflare. The plan is free; the domain is not.

> **Check Cloudflare's terms first.** On non-Enterprise plans, Cloudflare may limit accounts that use its CDN for video or a disproportionate share of large files. Match data could fall under this, so have the direct relay address ready as a backup for important events.

**1. Create the tunnel** on the relay machine, after [installing cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/):

```bash
cloudflared tunnel login
cloudflared tunnel create cstv
cloudflared tunnel route dns cstv tv.example.com
cloudflared tunnel run --url http://localhost:8080 cstv
```

**2. Turn on caching.** In the Cloudflare dashboard, add a Cache Rule. Without it, every viewer request goes to your machine.

- **Expression:** `http.host eq "tv.example.com" and http.request.uri.path ne "/stats"`
- **Cache eligibility:** Eligible for cache
- **Edge TTL:** Use cache-control header if present, bypass cache if not

**3. Block uploads from strangers.** Let game servers upload straight to `http://YOUR_RELAY_IP:8080/streamA`, and allow only their IP addresses through the firewall on port 8080. Then add a custom security rule with the action **Block**:

```
http.host eq "tv.example.com" and http.request.method eq "POST"
```

**4. Watch** with `playcast "https://tv.example.com/streamA"`, `streamB` and so on.

If the address opens in a browser but not in CS2, check Security Events in the Cloudflare dashboard to see whether game clients are being blocked.

**Why not Cloudflare Workers?** The free plan allows 100,000 requests a day. Ten matches upload about 24,000 an hour, and each viewer adds about 2,400 more.

## Hosting on a VPS

You need one small Linux VPS. Choose **Ubuntu 24.04** in a location close to your viewers, with 2 GB RAM for 1 match or 4 GB for 10.

**1. Connect to the VPS** from your PC:

```bash
ssh root@YOUR_VPS_IP
```

Run steps 2 to 4 on the VPS.

**2. Install the relay**

```bash
apt update && apt install -y nodejs git ufw
git clone https://github.com/rpkaul/cs2-playcast-cstv-plus.git /opt/cs2-playcast-cstv-plus
useradd -r cstv
```

**3. Start it automatically**, including after a crash or reboot. Paste this as one block:

```bash
cat > /etc/systemd/system/cstv.service <<'EOT'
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
EOT
systemctl daemon-reload
systemctl enable --now cstv
```

**4. Open the firewall**

```bash
ufw allow OpenSSH
ufw allow 8080/tcp
ufw enable
```

If your provider has its own firewall in its control panel, open TCP port 8080 there too.

**5. Check it** at `http://YOUR_VPS_IP:8080/stats`. You should see the list of channels.

**6. Broadcast and watch** as in the [Quick Start](#quick-start), using your VPS IP as `YOUR_RELAY_IP`.

| Task | Command |
| --- | --- |
| See live logs | `journalctl -u cstv -f` |
| Check status | `systemctl status cstv` |
| Restart | `systemctl restart cstv` |
| Update | `cd /opt/cs2-playcast-cstv-plus && git pull && systemctl restart cstv` |

Update and restart only between matches. Match data is kept in memory, so a restart interrupts live broadcasts.

**Bandwidth:** every viewer downloads the match from your VPS, so check its monthly traffic limit. As a rough, unmeasured estimate, plan for 1 Mbit/s per viewer, or about 45 GB an hour for 100 viewers.

**Before a public event**, read [Security](#security). With only the steps above, anyone who knows your IP and a channel name can overwrite your stream.

## Settings

All settings are optional environment variables. In the service file, add them under `[Service]` as `Environment=PORT=9000`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on |
| `MAX_MEMORY_MB` | `1024` | Match data kept across all channels. Lower it if you are short on RAM |
| `MAX_FRAGMENTS` | `7200` | Newest fragments kept per channel (about 6 hours) |
| `CHANNEL_IDLE_MINUTES` | `60` | Free a channel's memory this long after its last upload |
| `MAX_UPLOAD_MB` | `64` | Largest single upload accepted |

## Security

**The relay has no upload password.** Anyone who can reach it and knows an allowed channel name can overwrite that stream. The `/stats` page is public too.

If you use Cloudflare, follow step 3 above. Otherwise, put it behind a reverse proxy that only accepts uploads from your game servers, and block direct access to port 8080 in your firewall. Example for nginx:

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
| Viewer count looks low | Viewers are counted by IP address, so people sharing a connection count as one. Viewers served from Cloudflare's cache aren't counted |
| Memory use is high | Lower `MAX_MEMORY_MB` |

## Credits

Based on Valve's reference playcast web server, with added channels, statistics and stability fixes.
