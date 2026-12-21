#!/bin/bash
# The promote move, three runs per setting, then the ceiling.
set -u
cd "$(dirname "$0")"
mkdir -p results logs
for run in m1 m2 m3; do
  for setting in "1000 b16" "5000 b16"; do
    set -- $setting
    [ -f "results/$1-$2-$run-move.json" ] && continue
    echo "== move $1 $2 $run $(date +%T)"
    deno run -A driver.ts --orgs="$1" --layout="$2" --run="$run" --move \
      > "logs/$1-$2-$run-move.log" 2>&1 || echo "   failed: see logs/$1-$2-$run-move.log"
  done
done
