#!/bin/bash
# Saves every finished 10,000-slot range not saved yet, then proves the last files still link up. Cron: every 3 hours.
cd "$(dirname "$0")"; exec 9>.lock; flock -n 9 || exit 0
last=$(ls blocks/*.jsonl.xz | tail -1 | grep -oP '\-0*\K[0-9]+(?=\.jsonl)'); a=$((last+1))
root=$(curl -s -m 10 localhost:8899 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment":"finalized"}]}' | grep -oP '"result":\K[0-9]+')
[ -n "$root" ] || { echo "$(date '+%F %T') FAILED chain not answering"; exit 1; }
b=$(( (root-200)/10000*10000-1 )); [ $b -ge $a ] || { echo "$(date '+%F %T') nothing new (saved to $last)"; exit 0; }
nice -n 10 python3 export.py run 127.0.0.1:8899 $a $b 4 && python3 export.py check $((a-10000)) $b && ./sums.sh && echo "$(date '+%F %T') saved $a..$b" || { echo "$(date '+%F %T') FAILED $a..$b"; exit 1; }
