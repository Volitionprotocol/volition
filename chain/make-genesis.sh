#!/bin/bash
# Creates the first block of a network of your own in chain/ledger, with keys in chain/keys (made here if missing).
# The network in the paper was started with the same steps. usage: ./make-genesis.sh
set -euo pipefail; cd "$(dirname "$0")"; T=1000000000; P=programs/v118; L2=BPFLoader2111111111111111111111111111111111
[ -e ledger ] && { echo "chain/ledger exists. Move it away first: this script never deletes a ledger."; exit 1; }
[ -x genesis-clean/target/release/genesis-clean ] || (cd genesis-clean && cargo build --release)
umask 077; mkdir -p keys logs; for k in identity vote stake faucet reserve; do [ -f keys/$k.json ] || solana-keygen new --no-bip39-passphrase --silent -o keys/$k.json; done
pk() { solana-keygen pubkey keys/$1.json; }; G=$(mktemp -d); trap 'rm -rf "$G"' EXIT
sed "s/^[1-9A-HJ-NP-Za-km-z]*:/$(pk reserve):/" primordial.yaml > "$G/primordial.yaml" # the reserve holds the supply that is not given to the validator and the faucet
solana-genesis --ledger "$G/l" --bootstrap-validator $(pk identity) $(pk vote) $(pk stake) \
 --bootstrap-validator-lamports $((1000*T)) --bootstrap-validator-stake-lamports $((1000*T)) --faucet-pubkey keys/faucet.json --faucet-lamports $((10000*T)) \
 --primordial-accounts-file "$G/primordial.yaml" --cluster-type development --inflation none --hashes-per-tick auto \
 --bpf-program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA $L2 $P/spl_token-3.5.0.so \
 --bpf-program TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb $L2 $P/spl_token_2022-1.0.0.so \
 --bpf-program ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL $L2 $P/spl_associated_token_account-1.1.1.so \
 --bpf-program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr $L2 $P/spl_memo-3.0.0.so \
 --bpf-program Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo BPFLoader1111111111111111111111111111111111 $P/spl_memo-1.0.0.so >/dev/null
./genesis-clean/target/release/genesis-clean "$G/l" ledger $(pk stake)
