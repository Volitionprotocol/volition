#!/bin/bash
# Phase 2 of the proving key. Entropy goes straight from /dev/urandom into snarkjs and is never written down.
set -euo pipefail; cd "$(dirname "$0")"; K=keys; B=build
npx snarkjs groth16 setup $B/shield.r1cs $B/ptau14.ptau $B/0.zkey >/dev/null
for i in 1 2 3; do npx snarkjs zkey contribute $B/$((i-1)).zkey $B/$i.zkey --name="contribution $i" -e="$(head -c 64 /dev/urandom | xxd -p -c 200)" >/dev/null; done
H=$(curl -s https://blockstream.info/api/blocks/tip/hash); N=$(curl -s https://blockstream.info/api/blocks/tip/height); [ ${#H} = 64 ]
npx snarkjs zkey beacon $B/3.zkey $K/shield.zkey $H 10 -n="bitcoin block $N" >/dev/null
npx snarkjs zkey export verificationkey $K/shield.zkey $K/vk.json >/dev/null
cp $B/shield_js/shield.wasm $K/shield.wasm; echo "beacon: bitcoin block $N $H" > $K/BEACON.txt; rm -f $B/[0-3].zkey
npx snarkjs zkey verify $B/shield.r1cs $B/ptau14.ptau $K/shield.zkey | tail -30
