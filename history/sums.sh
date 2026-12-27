#!/bin/bash
# Adds new files to blocks/SHA256SUMS (what /history/ serves). Files never change once written, so old lines stay.
cd "$(dirname "$0")/blocks"; touch SHA256SUMS; cp SHA256SUMS .sums
for f in *.jsonl.xz; do grep -q " $f$" .sums || echo "$f"; done | xargs -r -P 8 -n 4 sha256sum >> .sums && sort -k2 .sums > .sums2 && mv .sums2 SHA256SUMS && rm .sums
