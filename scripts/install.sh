#!/bin/sh
# Install (or reinstall) Pocket Mini as a LaunchAgent for the current user. No sudo.
#
#   ./scripts/install.sh
#
# It fills the absolute paths into the plist: launchd has no PATH, so nothing may be left to "found
# on PATH". YTDLP comes from .env (copy .env.example first), which keeps the plist's --allow-run and
# the binary the app spawns the same path.
set -eu

app="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$app/.env" ] || { echo "No .env in $app. Run: cp .env.example .env && chmod 600 .env" >&2; exit 1; }

deno="$(command -v deno)" || { echo "deno is not on PATH: brew install deno" >&2; exit 1; }
ytdlp="$(sed -n 's/^YTDLP=//p' "$app/.env" | tail -n 1)"
[ -x "$ytdlp" ] || { echo "YTDLP=$ytdlp is not an executable. Set it in $app/.env" >&2; exit 1; }

logs="$HOME/Library/Logs/pocket-mini"
mkdir -p "$logs"
plist="$HOME/Library/LaunchAgents/dev.pocket-mini.app.plist"
mkdir -p "$(dirname "$plist")"

sed \
  -e "s|__APP__|$app|g" \
  -e "s|__DENO__|$deno|g" \
  -e "s|__YTDLP__|$ytdlp|g" \
  -e "s|__LOGS__|$logs|g" \
  "$app/launchd/dev.pocket-mini.app.plist.template" > "$plist"

launchctl bootout "gui/$(id -u)/dev.pocket-mini.app" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$plist"

echo "Pocket Mini agent (headless) is running on ${PORT:-3000}. Logs: $logs/pocket-mini.log"
echo "Publish it through Cloudflare:  cf tunnel (see README, 'On the Mac mini')"
echo "For the old tailnet web UI:    tailscale serve --bg --https=443 http://127.0.0.1:${PORT:-3000}"
echo "Stop it with:                  launchctl bootout gui/$(id -u)/dev.pocket-mini.app"
