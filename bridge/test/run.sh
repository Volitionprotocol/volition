#!/bin/bash
# Starts two throwaway chains, one in the role of Solana, runs the relay between them and tries to make it pay twice.
# usage: ./run.sh in | out | rules     Ports from $PORT (default 18899). The parts can run at the same time on different ports.
cd "$(dirname "$0")"; PORT=${PORT:-18899}; W=$(mktemp -d "$PWD/tmp-XXXXXX"); export W A=$PORT B=$((PORT+100)) # inside the folder, so that the copy of the relay finds its packages
for p in $A $B; do solana-test-validator --ledger $W/l$p --reset --quiet --ticks-per-slot 8 --rpc-port $p --faucet-port $((p+1001)) --gossip-port $((p-899)) --dynamic-port-range $((p-897))-$((p-860)) >/dev/null 2>&1 & P="$P $!"; done
for p in $A $B; do for i in $(seq 60); do solana -u http://127.0.0.1:$p slot >/dev/null 2>&1 && break; sleep .5; done; done
cp ../relay.mjs $W/; node bridge.mjs ${1:-in}; R=$?; kill $P; wait $P 2>/dev/null; rm -rf "$W"; exit $R
