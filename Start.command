#!/bin/zsh
# Double-click in Finder: installs what's missing, opens the Brave debug window and the dashboard.
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
step() { print -P "%F{cyan}==>%f $1"; }
fail() { print -P "%F{red}$1%f"; echo "Press any key to close."; read -k1; exit 1; }

step "Checking Node.js"
if ! command -v node >/dev/null; then
  if command -v brew >/dev/null; then brew install node || fail "Could not install Node.js."
  else open "https://nodejs.org/en/download"; fail "Node.js is missing. Install the LTS version from nodejs.org, then double-click Start.command again."; fi
fi

step "Checking packages"
if [[ ! -d node_modules/playwright-core || ! -d node_modules/gender-detection-from-name ]]; then
  npm install || fail "npm install failed."
fi

step "Checking Brave"
if [[ ! -d "/Applications/Brave Browser.app" ]]; then
  if command -v brew >/dev/null; then brew install --cask brave-browser || fail "Could not install Brave."
  else open "https://brave.com/download/"; fail "Brave is missing. Install it, then double-click Start.command again."; fi
fi

if ! curl -s localhost:9222/json/version >/dev/null; then
  step "Opening the Brave scraping window"
  ./start-brave.sh
  for i in {1..30}; do curl -s localhost:9222/json/version >/dev/null && break; sleep 1; done
  curl -s localhost:9222/json/version >/dev/null || fail "Brave did not start with remote debugging on port 9222."
fi

mkdir -p logs
if ! curl -s localhost:4545/api/batch >/dev/null; then
  step "Starting the dashboard"
  # Own session, so closing this Terminal window doesn't take the dashboard down with it.
  node -e "const fs=require('fs');const o=fs.openSync('logs/dashboard.log','a');require('child_process').spawn(process.execPath,['dashboard.mjs'],{detached:true,stdio:['ignore',o,o]}).unref()"
  for i in {1..20}; do curl -s localhost:4545/api/batch >/dev/null && break; sleep 0.5; done
fi

open "http://localhost:4545"
step "Ready. Dashboard: http://localhost:4545"
echo "Make sure you're logged in to Instagram in the Brave window that opened."
echo "You can close this window; the dashboard keeps running."
exit 0
