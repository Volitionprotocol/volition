#!/bin/bash
# builds the site into dist/: app.js + chunks, the private payments SDK and its proving files
set -euo pipefail; cd "$(dirname "$0")"
OUT=$(mktemp -d)
NODE_PATH="$PWD/node_modules" npx esbuild app=src/main.js --bundle --splitting --minify --format=esm --outdir="$OUT" --chunk-names=chunk-[hash] --define:global=globalThis --alias:@solana/web3.js=./node_modules/@solana/web3.js --log-level=error
npx esbuild ../shield/client.mjs --bundle --format=esm --platform=neutral --main-fields=module,main --outfile="$OUT/shield.mjs" --external:@solana/web3.js --external:snarkjs --log-level=error
mkdir -p dist/shield; cp -r public/. dist/; cp ../shield/keys/{shield.wasm,shield.zkey,vk.json,BEACON.txt} ../shield/circuit/shield.circom dist/shield/
cp "$OUT"/*.js "$OUT"/*.mjs dist/; cp src/style.css dist/app.css
cp src/sdk.mjs src/strategy.mjs dist/
for f in dist/chunk-*.js; do [ -e "$OUT/$(basename "$f")" ] || { [ -n "$(find "$f" -mmin +1440)" ] && rm -f "$f"; } || true; done # old chunks stay a day for open tabs
rm -rf "$OUT"
