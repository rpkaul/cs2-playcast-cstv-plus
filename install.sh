#!/usr/bin/env bash
# Installs or updates the CSTV+ relay on Ubuntu 24.04 / Debian 12 or newer.
# Safe to run again: it updates the code and keeps your channels.json and service settings.
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/rpkaul/cs2-playcast-cstv-plus.git}"
DIR=/opt/cs2-playcast-cstv-plus
UNIT=/etc/systemd/system/cstv.service

fail() { echo "ERROR: $*" >&2; exit 1; }

# Everything runs from main(), so a download that is cut off does nothing
main() {
    [ "$(id -u)" -eq 0 ] || fail "Run this as root (use sudo)."
    command -v apt-get >/dev/null || fail "This installer needs Ubuntu or Debian."
    [ -d /run/systemd/system ] || fail "This installer needs systemd."

    echo "==> Installing Node.js and git"
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq nodejs git curl >/dev/null
    local node_major
    node_major="$(node -p 'process.versions.node.split(".")[0]')"
    [ "$node_major" -ge 18 ] || fail "Node.js 18 or newer is needed, found $node_major. Use Ubuntu 24.04."

    if [ -d "$DIR/.git" ]; then
        echo "==> Updating the relay"
        cp "$DIR/channels.json" /root/cstv-channels.backup.json
        git -C "$DIR" checkout -q -- channels.json
        if ! git -C "$DIR" pull -q --ff-only; then
            cp /root/cstv-channels.backup.json "$DIR/channels.json"
            fail "Could not update $DIR. Your channels.json is unchanged."
        fi
        cp /root/cstv-channels.backup.json "$DIR/channels.json"
    else
        echo "==> Downloading the relay"
        git clone -q "$REPO_URL" "$DIR"
    fi

    id cstv >/dev/null 2>&1 || useradd --system --shell /usr/sbin/nologin cstv

    if [ ! -f "$UNIT" ]; then
        cat > "$UNIT" <<UNIT_FILE
[Unit]
Description=CSTV+ Relay
After=network.target

[Service]
User=cstv
WorkingDirectory=$DIR
Environment=PORT=${PORT:-8080}
ExecStart=$(command -v node) server.js
Restart=always
RestartSec=1

[Install]
WantedBy=multi-user.target
UNIT_FILE
    fi
    local port
    port="$(sed -n 's/^Environment=PORT=//p' "$UNIT" | tail -n 1)"
    port="${port:-8080}"

    echo "==> Starting the relay"
    systemctl daemon-reload
    systemctl enable -q cstv
    systemctl restart cstv

    # Only add a rule when ufw is already in use; turning a firewall on could lock you out of SSH
    if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
        ufw allow "$port/tcp" >/dev/null
    fi

    local ok="" _
    for _ in $(seq 20); do
        if curl -fs -o /dev/null "http://127.0.0.1:$port/stats" && systemctl is-active -q cstv; then ok=1; break; fi
        sleep 0.5
    done
    [ -n "$ok" ] || { journalctl -u cstv -n 20 --no-pager >&2 || true; fail "The relay did not start. See the log above."; }

    # Many providers give the VPS a private address, which viewers can't use
    local ip
    ip="$(hostname -I | awk '{print $1}')"
    case "$ip" in
        ""|10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|100.*|*:*) ip="YOUR_VPS_IP" ;;
    esac

    cat <<DONE

CSTV+ relay is running.

  Dashboard:  http://$ip:$port/stats

  Add to your CS2 server.cfg:
    tv_enable 1
    tv_broadcast_url "http://$ip:$port/streamA"
    tv_broadcast 1

  Watch from the CS2 console:
    playcast "http://$ip:$port/streamA"

If the dashboard doesn't open, allow TCP port $port in your provider's firewall.
DONE
}

main "$@"
