# CSTV+ Relay for Counter-Strike 2

Stream CS2 matches to viewers in-game with `tv_broadcast` and `playcast`, without using your game server's bandwidth. Plain Node.js, no dependencies, no database.

```
CS2 server  --- uploads match data --->  CSTV+ relay  --- streams to --->  Viewers
            (tv_broadcast)               (this repo)                       (playcast)
```

- **10+ matches at once:** each match gets its own channel and `playcast` command on the same port
- **Public match page:** viewers see every live match and copy its `playcast` command at `/`
- **Live dashboard:** broadcast health for each match, viewers, memory use and server numbers at `/stats`
- **Channel whitelist:** edit `channels.json` at any time, no restart needed
- **Built to stay up:** limits on memory and upload size, and unexpected errors don't stop other matches

## Setup

### 1. Install on your VPS

Use a VPS with **Ubuntu 24.04** and at least 2 GB RAM (4 GB for 10 matches). Connect to it over SSH and run:

```bash
curl -fsSL https://raw.githubusercontent.com/rpkaul/cs2-playcast-cstv-plus/main/install.sh | sudo bash
```

This installs everything, keeps the relay running after crashes and reboots, and prints your **upload password**. If your provider has a firewall, open TCP port 8080 there.

To update later, run the same command between matches. Your channels, password and settings are kept.

### 2. Configure your CS2 server

Add this to `server.cfg`, with the password the installer printed:

```cfg
tv_enable 1
tv_broadcast_origin_auth "YOUR_UPLOAD_PASSWORD"
tv_broadcast_url "http://YOUR_VPS_IP:8080/streamA"
tv_broadcast 1
```

Viewers don't need the password. They enter this in the CS2 console:

```
playcast "http://YOUR_VPS_IP:8080/streamA"
```

Or send them to `http://YOUR_VPS_IP:8080`, which lists all live matches with a copy button. To change how the pages look, edit `index.html` and `stats.html`.

Check that the channel is listed under **Broadcasting now** at `http://YOUR_VPS_IP:8080/stats`. The strip beside each match shows its last 40 fragments (about 2 minutes), with missing ones in red. Viewers can join after a few fragments have arrived, and see the match roughly 20 seconds behind.

## Running 10 Servers

One relay handles all of them. Use the same upload password on every game server, and give each one its own channel:

| Game server | `tv_broadcast_url` | Viewers enter |
| --- | --- | --- |
| Server 1 | `"http://YOUR_VPS_IP:8080/streamA"` | `playcast "http://YOUR_VPS_IP:8080/streamA"` |
| Server 2 | `"http://YOUR_VPS_IP:8080/streamB"` | `playcast "http://YOUR_VPS_IP:8080/streamB"` |
| ... | ... | ... |
| Server 10 | `"http://YOUR_VPS_IP:8080/streamJ"` | `playcast "http://YOUR_VPS_IP:8080/streamJ"` |

`/stats` lists every channel with its `playcast` command ready to copy. Never point two servers at the same channel, because they overwrite each other.

`streamA` to `streamJ` and `tournament1` are allowed by default. To use other names, edit `channels.json`; no restart is needed. On the VPS it is in `/opt/cs2-playcast-cstv-plus`:

```json
{
  "allowed": ["match1", "match2", "grand-final"]
}
```

If an edit leaves the file invalid, the relay keeps using the last valid list. If the file is missing or invalid **at startup**, every channel name is allowed.

**Memory:** all channels share 1 GB of match data by default. When it is full, the oldest fragments of the largest channel are dropped, which doesn't affect live viewers. The Node.js process needs more than the match data itself, so use a machine with at least 2 GB free or lower `MAX_MEMORY_MB`.

## Hosting with Cloudflare

Cloudflare's free plan can publish the relay and serve viewers from its network. The relay still runs on your VPS or one of your game servers.

```
10 CS2 servers  --->  relay on your VPS  --->  Cloudflare  --->  viewers
```

You need a domain on Cloudflare. The plan is free; the domain is not.

> **Check Cloudflare's terms first.** On non-Enterprise plans, Cloudflare may limit accounts that use its CDN for video or a disproportionate share of large files. Match data could fall under this, so have the direct relay address ready as a backup for important events.

**1. Create the tunnel** on the VPS, after [installing cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/):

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

**3. Block uploads from strangers.** Let game servers upload straight to `http://YOUR_VPS_IP:8080/streamA`, and allow only their IP addresses through the firewall on port 8080. Then add a custom security rule with the action **Block**:

```
http.host eq "tv.example.com" and http.request.method eq "POST"
```

**4. Watch** with `playcast "https://tv.example.com/streamA"`, `streamB` and so on.

If the address opens in a browser but not in CS2, check Security Events in the Cloudflare dashboard to see whether game clients are being blocked.

**Why not Cloudflare Workers?** The free plan allows 100,000 requests a day. Ten matches upload about 24,000 an hour, and each viewer adds about 2,400 more.

## Settings

All settings are optional. To change one, open `/etc/systemd/system/cstv.service`, add a line such as `Environment=MAX_MEMORY_MB=2048` under `[Service]`, then run `systemctl daemon-reload && systemctl restart cstv`. `PORT` already has a line there.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on |
| `UPLOAD_PASSWORD` | none | Password game servers must send. The installer keeps it in `/etc/cstv.env` |
| `MAX_MEMORY_MB` | `1024` | Match data kept across all channels. Lower it if you are short on RAM |
| `MAX_FRAGMENTS` | `7200` | Newest fragments kept per channel (about 6 hours) |
| `CHANNEL_IDLE_MINUTES` | `60` | Free a channel's memory this long after its last upload |
| `MAX_UPLOAD_MB` | `64` | Largest single upload accepted |

## Security

The upload password stops strangers from overwriting your streams. Anyone who has it can broadcast to your channels, so keep it out of public configs and screenshots.

| Task | Run on the VPS |
| --- | --- |
| Show the password | `sudo cat /etc/cstv.env` |
| Change it | Edit `/etc/cstv.env`, run `sudo systemctl restart cstv`, then update every game server |

Installs made before passwords existed keep working without one. To add one, run this between matches, then add the printed line to every game server:

```bash
curl -fsSL https://raw.githubusercontent.com/rpkaul/cs2-playcast-cstv-plus/main/install.sh | sudo SET_PASSWORD=1 bash
```

Over plain `http` the password is sent unencrypted. For extra protection, also allow uploads only from your game servers' IP addresses. The match page and `/stats` are public and show your channel names, so anyone who opens them can watch.

If you start the relay yourself with `node server.js`, there is no password unless you set `UPLOAD_PASSWORD`.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| Channel isn't on `/stats` | Is `tv_broadcast_url` correct, and can the game server reach the relay's port? |
| Relay isn't running | See the logs with `journalctl -u cstv -n 50` |
| Log says `Rejected unauthorized channel` | Add the channel name to `channels.json` |
| Log says `wrong or missing password` | `tv_broadcast_origin_auth` must match the password in `/etc/cstv.env` |
| Channel is under **Not broadcasting** | No data for 30 seconds. Restart the broadcast with `tv_broadcast 0; tv_broadcast 1` |
| `playcast` doesn't connect | Wait for a few fragments to arrive, then check the channel name and firewall |
| `address already in use` | Another program is using the port. Stop it or set `PORT` |
| Red gaps on `/stats` | Fragments didn't reach the relay. Check the connection between the game server and the relay |
| Viewer count looks low | Viewers are counted by IP address, so people sharing a connection count as one. Viewers served from Cloudflare's cache aren't counted |
| Memory use is high | Lower `MAX_MEMORY_MB` |

## Credits

Based on Valve's reference playcast web server, with added channels, statistics and stability fixes.
