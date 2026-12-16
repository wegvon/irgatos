#!/bin/bash
# Keep the Irgatos MCP endpoint running over HTTP (port 47621) so an
# orchestrator on another machine or a web client can use it. Runs as a
# launchd agent of this user; `--remove` takes it away again.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LABEL=com.irgatos.mcp-http
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
PORT=47621

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
if [[ "${1:-}" == --remove ]]; then
  rm -f "$PLIST"
  echo "Irgatos MCP HTTP kaldırıldı."
  exit 0
fi

NODE="$(command -v node)" || { echo "node bulunamadı." >&2; exit 1; }
cd "$ROOT"
npm run -s mcp:build
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.irgatos"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$ROOT/build/mcp/irgatos-mcp.mjs</string>
    <string>--http</string>
    <string>$PORT</string>
    <string>--host</string>
    <string>0.0.0.0</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>$HOME/.irgatos/mcp-http.log</string>
</dict>
</plist>
PLIST
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "Irgatos MCP HTTP çalışıyor: http://<bu Mac'in Tailscale adresi>:$PORT/mcp"
echo "Token: ~/.irgatos/mcp-http.token (ilk açılışta oluşur; silip yeniden başlatınca yenilenir)."
