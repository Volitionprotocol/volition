#!/bin/bash
# Starts a throwaway chain, runs a test file against the pool program, stops it. usage: ./run.sh [pool.mjs|full.mjs]
# Ports start at $PORT (default 18899). Uses your own build of the program if there is one, else the deployed binary.
cd "$(dirname "$0")"; T=${1:-pool.mjs}; PORT=${PORT:-18899}; export TEST_RPC=http://127.0.0.1:$PORT
B=../../programs/shield/target/deploy/shield.so; [ -f $B ] || B=../../programs/deployed/shield.so
D=$(mktemp -d); A=$(mktemp -d); export TEST_ADMIN=$A/admin.json; X=(); I=0; F=(state vault relayer)
for k in $(node $T make $A); do X+=(--account $k $A/${F[$I]}.json); I=$((I+1)); done
solana-test-validator "${X[@]}" --ledger $D --reset --quiet --rpc-port $PORT --faucet-port $((PORT+1001)) --gossip-port $((PORT-899)) --dynamic-port-range $((PORT-897))-$((PORT-860)) --bpf-program GNbZSTXnwEKDknLhrRENN4rWHy4egcoBW6yLVPu1RGCF $B >/dev/null 2>&1 & P=$!
for i in $(seq 60); do solana -u $TEST_RPC slot >/dev/null 2>&1 && break; sleep 1; done; sleep 2
node $T; R=$?; kill $P; wait $P 2>/dev/null; rm -rf "$D" "$A"; exit $R
