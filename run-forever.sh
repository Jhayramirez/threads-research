#!/bin/zsh
# Threads scrape -> archive, forever. Stop with: pkill -f run-forever.sh
cd "$(dirname "$0")"
mkdir -p runs logs

while true; do
  if ! curl -s -m 3 localhost:9222/json/version >/dev/null; then ./start-brave.sh; sleep 10; fi
  stamp=$(date +%Y%m%d-%H%M%S)
  echo "=== round $stamp ==="
  node scrape.mjs --deep --seed-runs --tabs 3 --scrolls 10 --max-communities 300 --max-profiles 500 > "logs/$stamp.log" 2>&1
  tail -3 "logs/$stamp.log"
  mkdir -p "runs/$stamp" && cp output/*.csv "runs/$stamp/"
  sleep 300
done
