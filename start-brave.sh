#!/bin/zsh
# Opens a separate Brave profile with remote debugging so Playwright can drive it.
# Throttling flags keep background tabs running at full speed for parallel scraping.
cd "$(dirname "$0")"
mkdir -p brave-profile
open -na "Brave Browser" --args --remote-debugging-port=9222 --user-data-dir="$PWD/brave-profile" --no-first-run \
  --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows \
  "https://www.threads.com/"
