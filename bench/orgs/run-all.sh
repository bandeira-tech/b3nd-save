#!/bin/bash
# Every layout at every org count, three runs, interleaved run by run so
# that the machine's load drifts over every layout alike; then the moves
# and the ceiling. Each run is its own driver process; a failed run is
# logged and the next goes on.
#
#     bash run-all.sh [counts…]      (default: 100 1000 5000)
set -u
cd "$(dirname "$0")"
counts="${*:-100 1000 5000}"
mkdir -p results logs
for run in r1 r2 r3; do
  for n in $counts; do
    for layout in a b4 b16 b64 c; do
      [ -f "results/$n-$layout-$run.json" ] && continue
      echo "== $n $layout $run $(date +%T)"
      deno run -A driver.ts --orgs="$n" --layout="$layout" --run="$run" \
        > "logs/$n-$layout-$run.log" 2>&1 || echo "   failed: see logs/$n-$layout-$run.log"
    done
  done
done
