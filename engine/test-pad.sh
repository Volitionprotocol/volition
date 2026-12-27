#!/bin/bash
# Forks the issuance program and its configuration from the network into a private chain, runs test-pad.mjs there, stops it.
cd "$(dirname "$0")"; PORT=${PORT:-18899}; FROM=${FROM:-https://volitionprotocol.com/rpc}; D=$(mktemp -d); export CHAIN_RPC=http://127.0.0.1:$PORT
TREASURY=$(solana -u $FROM account A6FkRjTWaqgNG2P3zF9keGzAmPJbRWXx7Edrb2x45dV1 --output json | python3 -c "
import json, sys, base64
b = base64.b64decode(json.load(sys.stdin)['account']['data'][0])[40:72]; n = int.from_bytes(b, 'big'); s = ''
while n: n, r = divmod(n, 58); s = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[r] + s
print(s)")
solana-test-validator --ledger $D --reset --quiet --url $FROM --clone-upgradeable-program 7UjrnjeYAsDFUZp3jKSenbSHkLxJwkf3qwk2djxLraym --clone A6FkRjTWaqgNG2P3zF9keGzAmPJbRWXx7Edrb2x45dV1 --clone $TREASURY \
  --rpc-port $PORT --faucet-port $((PORT+1001)) --gossip-port $((PORT-899)) --dynamic-port-range $((PORT-897))-$((PORT-860)) >$D.log 2>&1 & P=$!
for i in $(seq 60); do solana -u $CHAIN_RPC slot >/dev/null 2>&1 && break; sleep 1; done; sleep 2
node test-pad.mjs; R=$?; kill $P; wait $P 2>/dev/null; rm -rf "$D" "$D.log"; exit $R
