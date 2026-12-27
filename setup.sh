#!/bin/bash
# Installs the JavaScript dependencies of every part. Needs Node 22 or newer.
set -euo pipefail; cd "$(dirname "$0")"
pids=(); for d in engine shield site; do npm ci --prefix $d --no-audit --no-fund --loglevel=error & pids+=($!); done
for p in "${pids[@]}"; do wait $p; done
ln -sfn ../engine/node_modules agents/node_modules; ln -sfn ../engine/node_modules bridge/node_modules # both use the engine's packages
echo "ready"
