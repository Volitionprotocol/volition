# shield: private payments on the chain (Zcash-style shielded pool)

- circuit/shield.circom   the rules a payment must prove (2 notes in, 2 out, tree depth 24)
- ../programs/shield      on-chain pool, checks each proof (GNbZSTXnwEKDknLhrRENN4rWHy4egcoBW6yLVPu1RGCF)
- client.mjs              keys, notes, proving, sending. Same file in the browser, agents and SDK (/shield.mjs)
- ../engine/shield.mjs    index, public lists, relay (key: chain/keys/relayer.json, float 1000)
- keys/                   proving key, verification key. test/run.sh pool.mjs = attack tests on a throwaway chain

Rebuild the keys (changes the on-chain verifier, so redeploy after):
  ./circom circuit/shield.circom --r1cs --wasm --sym --O2 -o build
  ptau: https://pse-trusted-setup-ppot.s3.eu-central-1.amazonaws.com/pot28_0080/ppot_0080_14.ptau -> build/ptau14.ptau
        sha256 3ca1149e9349b22b0ee0649399cfb787677129b7b1189d1899fc0d615d9583db
  ./setup.sh && node vk-to-rust.mjs, update FILES hashes in client.mjs, then cargo-build-sbf in ../programs/shield

Deploy: solana program deploy (upgrade authority = admin key), then node deploy.mjs (safe to rerun).
Stop money going in: set_config paused=true (withdrawals always work).

Known limits: one operator ran the key setup, the program is upgradeable, one relay, proofs are not quantum-safe
(notes are), deposits and withdrawals are public, no outside audit. Cap: 5,000,000 coins.
