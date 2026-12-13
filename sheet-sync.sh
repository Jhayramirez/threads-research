#!/bin/zsh
# Appends newly found communities to the Google Sheet every 10 minutes while scraping runs.
# Stop with: pkill -f sheet-sync.sh
cd "$(dirname "$0")"
SHEET="$(cat sheet-url.txt 2>/dev/null)"
[[ -n "$SHEET" ]] || { echo "Put your Google Sheet URL in sheet-url.txt"; exit 1; }
while true; do
  echo "--- $(date +%H:%M) ---"
  node to-sheet.mjs "$SHEET" 2>&1 | grep -v "^\s*at " | tail -3
  sleep 600
done
