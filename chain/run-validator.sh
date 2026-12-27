#!/bin/bash
# Starts the first validator of a network created with make-genesis.sh. To join the existing network see docs/VALIDATOR.md.
# HOST: the public address of this machine (default: this machine only). RPC: its RPC port. P2P: first of 31 ports for gossip and blocks.
cd "$(dirname "$0")"; HOST=${HOST:-127.0.0.1}; RPC=${RPC:-8899}; P2P=${P2P:-8001}; mkdir -p logs; export RUST_LOG=warn # info writes 13 GB of logs a day
exec agave-validator \
  --identity keys/identity.json --vote-account keys/vote.json --ledger ledger \
  --rpc-port $RPC --rpc-bind-address ${RPC_BIND:-127.0.0.1} \
  --gossip-port $P2P --dynamic-port-range $((P2P+1))-$((P2P+30)) --gossip-host $HOST \
  --full-rpc-api --enable-rpc-transaction-history --enable-extended-tx-metadata-storage \
  --no-wait-for-vote-to-start-leader --no-os-network-limits-test \
  --full-snapshot-interval-slots 5000 --incremental-snapshot-interval-slots 500 \
  --limit-ledger-size 50000000 --allow-private-addr --disable-banking-trace \
  --log ${LOG:-logs/validator.log}
