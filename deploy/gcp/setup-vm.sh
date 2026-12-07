#!/usr/bin/env bash
# StreamAnywhere on a Google Cloud "Always Free" e2-micro (Debian 12), or any small Debian/Ubuntu VM.
#
# What it does (idempotent, re-run safely):
#   1. 2 GB swap (the e2-micro has 1 GB RAM; headless Chromium needs the headroom)
#   2. Node.js 20 (NodeSource), Chromium, git, Caddy, yt-dlp (with its YouTube scripts) and Deno
#   3. clones/updates the repo into /opt/streamanywhere, installs deps, builds the client
#   4. a systemd service "streamanywhere" running the Node server on 127.0.0.1:8787 as user "streamanywhere"
#   5. Caddy in front of it: HTTPS on 443 for https://<VM-IP with dashes>.sslip.io (Let's Encrypt, no DNS setup)
#   6. systemd timers that keep it current without a Reset: a daily yt-dlp upgrade, and (opt-in,
#      auto-deploy=1) a redeploy whenever origin/<branch> moves
#
# Usage: as the instance's *startup script* (Compute Engine -> instance -> Edit -> Automation):
#   #!/bin/bash
#   curl -fsSL https://raw.githubusercontent.com/delucatech/StreamAnywhere/main/deploy/gcp/setup-vm.sh | bash > /var/log/streamanywhere-setup.log 2>&1
# It then runs on every boot (a Reset = redeploy of the latest main). Or run it once over SSH with sudo.
#
# Settings come from env vars or, more conveniently, from instance metadata keys (console -> Edit -> Metadata):
#   public-host     stable hostname to serve (default <ip>.sslip.io, which follows the ephemeral IP)
#   duckdns-domain  + duckdns-token : keeps <domain>.duckdns.org pointed at this VM (free dynamic DNS;
#                   the host is then https://<domain>.duckdns.org; add a CNAME from your own domain if you like)
#   client-origins  extra browser origins allowed to call the API (comma-separated)
#   repo-url / branch
#   auto-deploy     1 = redeploy the app on its own when the branch moves (checked every 30 min while the
#                   server is idle); 0 = off. Unset keeps what /etc/streamanywhere.env has (AUTO_DEPLOY=...)
set -euo pipefail

meta() { curl -fsS -H 'Metadata-Flavor: Google' "http://169.254.169.254/computeMetadata/v1/instance/attributes/$1" 2>/dev/null || true; }
REPO_URL="${REPO_URL:-$(meta repo-url)}"; REPO_URL="${REPO_URL:-https://github.com/delucatech/StreamAnywhere.git}"
BRANCH="${BRANCH:-$(meta branch)}"; BRANCH="${BRANCH:-main}"
CLIENT_ORIGINS="${CLIENT_ORIGINS:-$(meta client-origins)}"
DUCKDNS_DOMAIN="${DUCKDNS_DOMAIN:-$(meta duckdns-domain)}"
DUCKDNS_TOKEN="${DUCKDNS_TOKEN:-$(meta duckdns-token)}"
# Env var, then metadata, then the value already in the env file (so AUTO_DEPLOY=1 written there by
# hand survives this script rewriting the file on every boot), then off.
AUTO_DEPLOY="${AUTO_DEPLOY:-$(meta auto-deploy)}"
AUTO_DEPLOY="${AUTO_DEPLOY:-$(sed -n 's/^AUTO_DEPLOY=//p' /etc/streamanywhere.env 2>/dev/null | tail -1 || true)}"
[ "$AUTO_DEPLOY" = 1 ] || AUTO_DEPLOY=0
# Kids mode's AI check (Google Gemini): the key is never in the repository. It comes from the
# instance metadata (gemini-api-key) or from the line already in the env file (written there by
# hand), so it survives this script rewriting that file on every boot. Never echoed.
GEMINI_API_KEY="${GEMINI_API_KEY:-$(meta gemini-api-key)}"
GEMINI_API_KEY="${GEMINI_API_KEY:-$(sed -n 's/^GEMINI_API_KEY=//p' /etc/streamanywhere.env 2>/dev/null | tail -1 || true)}"
APP_DIR=/opt/streamanywhere
APP_USER=streamanywhere
EXTERNAL_IP="$(curl -fsS -H 'Metadata-Flavor: Google' 'http://169.254.169.254/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip' 2>/dev/null || curl -fsS https://api.ipify.org || echo '')"
PUBLIC_HOST="${PUBLIC_HOST:-$(meta public-host)}"
if [ -z "$PUBLIC_HOST" ] && [ -n "$DUCKDNS_DOMAIN" ]; then PUBLIC_HOST="${DUCKDNS_DOMAIN%.duckdns.org}.duckdns.org"; fi
PUBLIC_HOST="${PUBLIC_HOST:-${EXTERNAL_IP//./-}.sslip.io}"
echo "== setup $(date -Is): host=$PUBLIC_HOST ip=$EXTERNAL_IP branch=$BRANCH"

if [ "$(id -u)" -ne 0 ]; then echo "run as root (sudo)"; exit 1; fi
export DEBIAN_FRONTEND=noninteractive
# The self-update timers (step 6) take the same lock, so a daily yt-dlp upgrade or an auto-deploy
# never runs on top of this one (2026-11-20). Held until this script exits; waiting is better than
# two npm builds on the e2-micro, but a stuck holder must not stop a Reset from deploying.
exec 9>/run/lock/streamanywhere-deploy.lock
flock -w 1800 9 || echo "WARN: the deploy lock stayed taken for 30 min; going on without it"

echo "== 1. swap"
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "== 2. packages"
# apt problems (a third-party repo that stopped answering, an expired key, the daily apt timer holding
# the lock) must not abort a redeploy: observed 2026-10-09, `apt-get update` exit 100 killed the script
# before step 3 and every Reset kept serving the old build. Warn and go on with what is installed.
if ! apt-get update -qq; then echo "WARN: apt-get update failed (exit $?); continuing with the installed packages"; fi
if ! command -v git >/dev/null || ! command -v chromium >/dev/null || ! command -v gpg >/dev/null; then
  apt-get install -y -qq curl git ca-certificates gnupg chromium fonts-liberation debian-keyring debian-archive-keyring apt-transport-https >/dev/null || echo "WARN: apt-get install failed (exit $?)"
fi
if ! command -v node >/dev/null || [ "$(node -v | cut -c2-3)" -lt 18 ]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq caddy >/dev/null
fi
for c in git node chromium caddy; do command -v "$c" >/dev/null || { echo "$c is missing and apt could not install it"; exit 1; }; done
echo "node $(node -v), $(chromium --version 2>/dev/null | head -1), caddy $(caddy version | cut -d' ' -f1)"

echo "== 2a. Ops Agent off"
# Google's monitoring agent (otelopscol + fluent-bit) used ~80 MB of the 1 GB and a share of the
# CPU; the owner chose to drop it on 2026-10-12. The project's OS policy "goog-ops-agent-policy"
# (VM Manager) reinstalls the package whenever it is missing: seen 2026-11-04, the removal here
# was followed 6 minutes later by an `apt-get install google-cloud-ops-agent` that saturated the
# small disk for 10 minutes. So the package is left installed (the policy is then satisfied) and
# only its services are disabled; a reinstall keeps them disabled (deb-systemd-helper respects an
# admin's disable). To be rid of it for good, delete that policy in the console (VM Manager > OS
# policies) or set the instance metadata enable-osconfig=FALSE.
if dpkg -s google-cloud-ops-agent >/dev/null 2>&1; then
  systemctl disable --now google-cloud-ops-agent google-cloud-ops-agent-fluent-bit google-cloud-ops-agent-opentelemetry-collector >/dev/null 2>&1 && echo "ops agent services disabled (package kept so the OS policy does not reinstall it)" || echo "WARN: ops agent could not be disabled"
fi

echo "== 2b. yt-dlp (YouTube search / formats)"
# A venv with the pip package: Python caches its bytecode, so importing yt_dlp costs ~2 s instead of
# the ~11 s a zipapp costs on this VM (recompiled on every run). The server keeps Python processes
# with yt_dlp imported (server/scripts/ytdlp-daemon.py) and only pays that once. YouTube changes
# often, so the package is upgraded on every deploy; the zipapp stays as a fallback.
if ! command -v python3 >/dev/null || ! python3 -c 'import venv, ensurepip' 2>/dev/null; then
  apt-get install -y -qq python3 python3-venv >/dev/null || echo "WARN: python3-venv install failed"
fi
if [ ! -x /opt/ytdlp/bin/python3 ]; then python3 -m venv /opt/ytdlp || echo "WARN: venv creation failed"; fi
if [ -x /opt/ytdlp/bin/python3 ]; then
  # [default] brings yt-dlp-ejs, the scripts yt-dlp runs in Deno (step 2c) to work YouTube's player script.
  /opt/ytdlp/bin/pip install -q -U "yt-dlp[default]" >/dev/null 2>&1 || echo "WARN: pip install yt-dlp failed (keeping $(/opt/ytdlp/bin/yt-dlp --version 2>/dev/null || echo nothing))"
  echo "yt-dlp (venv) $(/opt/ytdlp/bin/yt-dlp --version 2>/dev/null || echo missing), yt-dlp-ejs $(/opt/ytdlp/bin/pip show yt-dlp-ejs 2>/dev/null | sed -n 's/^Version: //p' || true)"
fi
if [ -x /usr/local/bin/yt-dlp ]; then
  /usr/local/bin/yt-dlp -U >/dev/null 2>&1 || true
else
  curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && chmod 755 /usr/local/bin/yt-dlp || echo "WARN: yt-dlp zipapp download failed"
fi
if [ -x /opt/ytdlp/bin/yt-dlp ]; then YTDLP_BIN=/opt/ytdlp/bin/yt-dlp; YTDLP_PY=/opt/ytdlp/bin/python3; else YTDLP_BIN=/usr/local/bin/yt-dlp; YTDLP_PY=python3; fi
echo "yt-dlp: $YTDLP_BIN ($($YTDLP_BIN --version 2>/dev/null || echo missing)), daemon python: $YTDLP_PY"

echo "== 2c. Deno (yt-dlp runs YouTube's player script with it)"
# Added 2026-11-22. Without a JavaScript runtime yt-dlp has one YouTube client left (the one the
# server also asks directly, youtubePlayer.ts); YouTube refuses that client the videos marked
# "made for kids", and when YouTube closes it everything would fail at once. With Deno (yt-dlp
# wants 2.3 or newer; Node 20 does not count) yt-dlp can use the TV and web clients. One binary of
# ~100 MB in /usr/local/bin, on the PATH of the service; it runs only for the seconds of such a
# lookup, with no file or network access (yt-dlp starts it that way). A failure here is not fatal:
# the server works as before without it.
deno_ok() { /usr/local/bin/deno --version >/dev/null 2>&1; }
case "$(uname -m)" in x86_64) DENO_ARCH=x86_64 ;; aarch64) DENO_ARCH=aarch64 ;; *) DENO_ARCH="" ;; esac
if [ -n "$DENO_ARCH" ]; then
  # the latest release's tag (v2.x.y) from GitHub's redirect; an unknown one leaves an installed Deno alone
  DENO_LATEST=$(curl -fsSI -m 20 https://github.com/denoland/deno/releases/latest 2>/dev/null | tr -d '\r' | sed -n 's#^[Ll]ocation:.*/tag/v##p' | tail -1 || true)
  DENO_HAVE=$(/usr/local/bin/deno --version 2>/dev/null | sed -n 's/^deno \([0-9.]*\).*/\1/p' | head -1 || true)
  if ! deno_ok || { [ -n "$DENO_LATEST" ] && [ "$DENO_LATEST" != "$DENO_HAVE" ]; }; then
    if curl -fsSL -m 300 "https://github.com/denoland/deno/releases/latest/download/deno-${DENO_ARCH}-unknown-linux-gnu.zip" -o /tmp/deno.zip \
      && rm -rf /tmp/deno-unzip && mkdir -p /tmp/deno-unzip && python3 -m zipfile -e /tmp/deno.zip /tmp/deno-unzip \
      && chmod 755 /tmp/deno-unzip/deno && /tmp/deno-unzip/deno --version >/dev/null 2>&1; then
      install -m 755 /tmp/deno-unzip/deno /usr/local/bin/deno
    else
      echo "WARN: Deno download failed (keeping ${DENO_HAVE:-none}); YouTube videos marked \"made for kids\" stay unplayable without it"
    fi
    rm -rf /tmp/deno.zip /tmp/deno-unzip
  fi
fi
if deno_ok; then echo "deno $(/usr/local/bin/deno --version | head -1)"; else echo "deno: missing"; fi

echo "== 2d. curl_cffi (TikTok comments without a browser)"
# Added 2026-11-25. TikTok answers a comment request only over a connection opened the way Chrome
# opens it; server/scripts/tls-bridge.py does that with the curl_cffi package (server/src/tlsBridge.ts
# starts it for the minutes it is used). In a venv of its own: yt-dlp picks up a curl_cffi it finds
# next to it, and nothing here should change how YouTube is read. A failure is not fatal: comments
# then go through the signed-in browser as before.
if [ ! -x /opt/tiktoktls/bin/python3 ]; then python3 -m venv /opt/tiktoktls || echo "WARN: venv creation failed (/opt/tiktoktls)"; fi
if [ -x /opt/tiktoktls/bin/python3 ]; then
  /opt/tiktoktls/bin/python3 -c 'import curl_cffi' 2>/dev/null || /opt/tiktoktls/bin/pip install -q --no-cache-dir curl_cffi >/dev/null 2>&1 || echo "WARN: pip install curl_cffi failed"
  echo "curl_cffi $(/opt/tiktoktls/bin/python3 -c 'import curl_cffi; print(curl_cffi.__version__)' 2>/dev/null || echo missing)"
fi

echo "== 3. app"
id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/streamanywhere --shell /usr/sbin/nologin "$APP_USER"
# The checkout is chowned to the service user below; git (running as root here) refuses to touch a
# directory owned by someone else unless it is marked safe. Observed 2026-10-08: without this the
# fetch failed quietly and every redeploy rebuilt the OLD code.
git config --system --add safe.directory "$APP_DIR" 2>/dev/null || true
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch origin "$BRANCH" || { echo "git fetch failed"; exit 1; }
  git -C "$APP_DIR" reset -q --hard "origin/$BRANCH" || { echo "git reset failed"; exit 1; }
else
  git clone -q --branch "$BRANCH" "$REPO_URL" "$APP_DIR" || { echo "git clone failed"; exit 1; }
fi
cd "$APP_DIR"
echo "deploying $(git rev-parse --short HEAD): $(git log -1 --format=%s | cut -c1-80)"
npm ci --no-audit --no-fund --loglevel=error
# ffmpeg: Live TV records every channel through it (the browser plays that recording), the Video
# Downloader merges YouTube's video and audio with it. The ffmpeg-static package downloads a
# binary during npm ci, but that file can be there and still not run (a partial download, a
# binary the kernel refuses): the test is running it, not its mode bits. Debian's ffmpeg (5.1 on
# bookworm, enough for the recorder) is installed whenever no runnable ffmpeg exists; the server
# tries `ffmpeg` on the PATH before the bundled binary.
ffmpeg_runs() { "$1" -version >/dev/null 2>&1; }
# Debian's ffmpeg always, and first: the bundled static build crashed (SIGSEGV) recording a live
# channel on the VM (2026-10-28), where the distro build is the one that is exercised and patched.
if ! ffmpeg_runs ffmpeg; then
  echo "installing Debian's ffmpeg (the server prefers it to the bundled static binary)"
  apt-get install -y -qq ffmpeg >/dev/null || echo "WARN: ffmpeg install failed (Live TV channels cannot play; the Video Downloader cannot merge video and audio)"
fi
FFMPEG_BIN=""
if ffmpeg_runs ffmpeg; then
  FFMPEG_BIN=$(command -v ffmpeg)
  echo "ffmpeg: $(ffmpeg -version 2>/dev/null | head -1) ($FFMPEG_BIN, pinned as FFMPEG_PATH)"
  # The bundled static build is never the one to run here (SIGSEGV on live HLS, 2026-11-04: picked
  # because the PATH check timed out under load): with the distro build there, it goes.
  rm -f "$APP_DIR/node_modules/ffmpeg-static/ffmpeg"
elif ffmpeg_runs "$APP_DIR/node_modules/ffmpeg-static/ffmpeg"; then echo "ffmpeg: $("$APP_DIR/node_modules/ffmpeg-static/ffmpeg" -version 2>/dev/null | head -1) (bundled)"
else echo "ffmpeg: MISSING"; fi
npm run build 2>&1 | tail -5
# Builds keep earlier scripts and styles (vite.config.ts emptyOutDir: false) for pages cached on devices; two weeks is plenty.
find client/dist/assets -type f -mtime +14 -delete 2>/dev/null || true
chown -R "$APP_USER:$APP_USER" "$APP_DIR" /var/lib/streamanywhere

echo "== 3b. dynamic dns"
if [ -n "$DUCKDNS_DOMAIN" ] && [ -n "$DUCKDNS_TOKEN" ]; then
  DD="${DUCKDNS_DOMAIN%.duckdns.org}"
  cat > /usr/local/bin/duckdns-update <<EOF
#!/bin/sh
curl -fsS "https://www.duckdns.org/update?domains=${DD}&token=${DUCKDNS_TOKEN}&ip=" > /var/log/duckdns.log 2>&1
EOF
  chmod 700 /usr/local/bin/duckdns-update
  echo '*/5 * * * * root /usr/local/bin/duckdns-update' > /etc/cron.d/duckdns
  /usr/local/bin/duckdns-update || true
  echo "duckdns: $(cat /var/log/duckdns.log 2>/dev/null) for ${DD}.duckdns.org"
else
  rm -f /etc/cron.d/duckdns /usr/local/bin/duckdns-update
fi

echo "== 4. service"
cat > /etc/streamanywhere.env <<EOF
NODE_ENV=production
PORT=8787
HOST=127.0.0.1
SERVE_CLIENT=true
CLIENT_ORIGINS=https://${PUBLIC_HOST},https://delucatech.com,https://www.delucatech.com,https://delucatech.github.io${CLIENT_ORIGINS:+,${CLIENT_ORIGINS}}
BROWSER_PATH=/usr/bin/chromium
TIKTOK_PROFILE_DIR=/var/lib/streamanywhere/tiktok-profile
YTDLP_PATH=$YTDLP_BIN
YTDLP_PYTHON=$YTDLP_PY
${FFMPEG_BIN:+FFMPEG_PATH=$FFMPEG_BIN}
LOG_LEVEL=info
DEPLOY_BRANCH=$BRANCH
AUTO_DEPLOY=$AUTO_DEPLOY
${GEMINI_API_KEY:+GEMINI_API_KEY=$GEMINI_API_KEY}
EOF
chmod 640 /etc/streamanywhere.env; chown root:"$APP_USER" /etc/streamanywhere.env
cat > /etc/systemd/system/streamanywhere.service <<EOF
[Unit]
Description=StreamAnywhere (TikTok feed resolver/proxy + browser session)
After=network-online.target
Wants=network-online.target

[Service]
User=$APP_USER
Group=$APP_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=/etc/streamanywhere.env
ExecStart=/usr/bin/node $APP_DIR/server/dist/server/src/index.js
Restart=always
RestartSec=5
# No MemoryMax: a cgroup cap made Chromium launches fail on the 1 GB e2-micro; the 2 GB swap absorbs spikes.
NoNewPrivileges=false

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now streamanywhere >/dev/null
systemctl restart streamanywhere

echo "== 5. caddy (https://$PUBLIC_HOST)"
cat > /etc/caddy/Caddyfile <<EOF
$PUBLIC_HOST {
  encode zstd gzip
  reverse_proxy 127.0.0.1:8787 {
    flush_interval -1
  }
}
EOF
systemctl enable --now caddy >/dev/null
systemctl reload caddy || systemctl restart caddy

echo "== 6. updates on their own (yt-dlp daily; app on push when AUTO_DEPLOY=1)"
# Added 2026-11-20: the server's code and yt-dlp changed only on a Reset, while YouTube breaks old
# yt-dlp releases often and the client already deploys itself on every push. The scripts live in
# deploy/gcp/ (ytdlp-update.sh, auto-deploy.sh, lib.sh) and are copied out of the checkout, since a
# git reset during a run would rewrite a script bash is still reading. Both run at Nice=19 with idle
# I/O, wait for /api/health to report no pressure and no work, and share the deploy lock above.
LIB=/usr/local/lib/streamanywhere
mkdir -p "$LIB"
for f in lib.sh ytdlp-update.sh auto-deploy.sh; do
  install -m 755 "$APP_DIR/deploy/gcp/$f" "$LIB/$f" || echo "WARN: could not install $f"
done
cat > /etc/systemd/system/streamanywhere-ytdlp-update.service <<EOF
[Unit]
Description=StreamAnywhere: upgrade yt-dlp, restart the server if the version changed
After=network-online.target streamanywhere.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$LIB/ytdlp-update.sh
Nice=19
IOSchedulingClass=idle
# Up to 1 h for the lock plus 2 h waiting for an idle server.
TimeoutStartSec=4h
EOF
# 09:30 UTC = 03:30 US Central, when nobody is driving; no Persistent=: a boot already upgrades.
cat > /etc/systemd/system/streamanywhere-ytdlp-update.timer <<EOF
[Unit]
Description=StreamAnywhere: daily yt-dlp upgrade

[Timer]
OnCalendar=*-*-* 09:30:00 UTC
RandomizedDelaySec=30min

[Install]
WantedBy=timers.target
EOF
cat > /etc/systemd/system/streamanywhere-autodeploy.service <<EOF
[Unit]
Description=StreamAnywhere: redeploy the app when origin/$BRANCH moved (AUTO_DEPLOY=1)
After=network-online.target streamanywhere.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$LIB/auto-deploy.sh
Nice=19
IOSchedulingClass=idle
# npm ci + build take ~10 min on the e2-micro; far longer means it is stuck.
TimeoutStartSec=45min
EOF
# First check 30 min after boot (this script just deployed), then 30 min after each run ends.
cat > /etc/systemd/system/streamanywhere-autodeploy.timer <<EOF
[Unit]
Description=StreamAnywhere: check origin/$BRANCH every 30 min

[Timer]
OnBootSec=30min
OnUnitInactiveSec=30min
RandomizedDelaySec=2min

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now streamanywhere-ytdlp-update.timer >/dev/null 2>&1 || echo "WARN: could not enable the yt-dlp update timer"
if [ "$AUTO_DEPLOY" = 1 ]; then
  systemctl enable --now streamanywhere-autodeploy.timer >/dev/null 2>&1 || echo "WARN: could not enable the auto-deploy timer"
  echo "auto-deploy: on (every 30 min while idle; journalctl -u streamanywhere-autodeploy)"
else
  systemctl disable --now streamanywhere-autodeploy.timer >/dev/null 2>&1 || true
  echo "auto-deploy: off (metadata auto-deploy=1, or AUTO_DEPLOY=1 in /etc/streamanywhere.env, then Reset)"
fi
systemctl list-timers 'streamanywhere-*' --no-pager 2>/dev/null | head -4 || true

sleep 3
echo "== health: $(curl -fsS http://127.0.0.1:8787/api/health | head -c 120)"
echo
echo "Done. Open https://$PUBLIC_HOST/ (the launcher: TikTok, YouTube, Instagram, Facebook, Downloader, Lab)"
echo "  - TikTok: 'Sign in' -> 'Sign in with QR code' and scan it with the TikTok app."
echo "  - YouTube: guest mode (Shorts by hashtag + search); sign-in comes later."
echo "  - Logs: journalctl -u streamanywhere -f"
echo "  - The GCP firewall must allow tcp:80 and tcp:443 (the console's 'Allow HTTPS traffic' checkbox)."
