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
deno="$(command -v deno)" || { echo "deno is not on PATH: brew install deno" >&2; exit 1; }

# It is an agent for YOUR login: never sudo, and never a bare SSH session (no GUI domain there).
[ "$(id -u)" -ne 0 ] || {
  echo "Do not run it with sudo. As root, gui/0 does not exist (that is error 125)." >&2
  echo "Undo a sudo attempt: sudo rm -f /var/root/Library/LaunchAgents/dev.pocket-mini.app.plist" >&2
  exit 1
}
manager="$(launchctl managername 2>/dev/null || echo unknown)"
case "$manager" in
  Aqua | AquaSystem) ;; # a GUI login — Screen Sharing counts
  *)
    echo "launchctl sees no GUI session (managername: $manager), so it cannot bootstrap (that is error 5)." >&2
    echo "Log in on the mini's screen once, then run this again." >&2
    exit 1
    ;;
esac
if [ -e /Library/LaunchDaemons/dev.pocket-mini.app.plist ]; then
  echo "A LaunchDaemon of the same label exists; its label blocks this one." >&2
  echo "  sudo launchctl bootout system/dev.pocket-mini.app 2>/dev/null" >&2
  echo "  sudo rm /Library/LaunchDaemons/dev.pocket-mini.app.plist" >&2
  exit 1
fi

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

if grep -q "__" "$plist"; then
  echo "The template left a placeholder behind — see $plist" >&2
  exit 1
fi
if command -v plutil >/dev/null; then plutil -lint "$plist" || exit 1; fi

launchctl bootout "gui/$(id -u)/dev.pocket-mini.app" 2>/dev/null || true
# bootout lands asynchronously: a label that is still there makes bootstrap fail with error 5.
for _ in 1 2 3; do
  launchctl print "gui/$(id -u)/dev.pocket-mini.app" >/dev/null 2>&1 || break
  sleep 1
done
if launchctl print "gui/$(id -u)/dev.pocket-mini.app" >/dev/null 2>&1; then
  echo "An instance is still loaded under dev.pocket-mini.app and would not leave:" >&2
  echo "  launchctl remove dev.pocket-mini.app    # then run this script again" >&2
  exit 1
fi
if ! launchctl bootstrap "gui/$(id -u)" "$plist"; then
  echo "bootstrap failed — inspect with:" >&2
  echo "  launchctl print gui/\$(id -u)/dev.pocket-mini.app" >&2
  echo "  plutil -lint $plist && cat $plist" >&2
  exit 1
fi

echo "Pocket Mini agent (headless) is running on ${PORT:-3000}. Logs: $logs/pocket-mini.log"
echo "Publish it through Cloudflare:  cf tunnel (see README, 'On the Mac mini')"
echo "For the old tailnet web UI:    tailscale serve --bg --https=443 http://127.0.0.1:${PORT:-3000}"
echo "Stop it with:                  launchctl bootout gui/$(id -u)/dev.pocket-mini.app"
