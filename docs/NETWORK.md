# Starting a network of your own

These are the steps with which Volition was started. Needs Linux, the Solana tools and Agave 1.18.26, Rust, Node 22.

## 1. Genesis

```sh
cd chain
./make-genesis.sh
```

The script creates the keys that are missing in `chain/keys`, builds the genesis with the token, associated token and memo programs already in place, removes the stake accounts that `solana-genesis` always adds for Solana's own team, and writes the first block to `chain/ledger`. The first run compiles `genesis-clean`, which takes a while. It refuses to run if a ledger exists.

Balances are in `make-genesis.sh` (validator and faucet) and `primordial.yaml` (the reserve that holds the rest).

## 2. First validator

```sh
HOST=<public address> RPC_BIND=0.0.0.0 ./run-validator.sh
solana -u http://127.0.0.1:8899 slot
```

Without `HOST` the network stays on your machine. Others join as described in [VALIDATOR.md](VALIDATOR.md), with your address and your genesis hash.

## 3. Programs

Both programs name the one key that may create their configuration. In `programs/pad/programs/pad/src/lib.rs` and `programs/shield/programs/shield/src/lib.rs` replace `ADMIN` and `declare_id!` with your own keys, and the same program addresses in `engine/pad-idl.json` and `shield/client.mjs`. Then:

```sh
cd programs/pad && cargo-build-sbf && solana program deploy target/deploy/pad.so --program-id <keypair>
```

`shield/deploy.mjs` creates the pool. It expects the keys `admin`, `treasury`, `faucet` and `relayer` in `chain/keys`.

**Make your own proving key.** `shield/setup.sh` does it, and `shield/README.md` lists the steps. Whoever ran the setup of the key in this repository, which is us, could in principle forge notes in any pool that uses it.

## 4. Indexer and site

```sh
./setup.sh && site/build.sh
CHAIN_RPC=http://127.0.0.1:8899 node engine/server.mjs     # http://127.0.0.1:3650
```

The engine needs `faucet.json` (the free gas) and `relayer.json` (submits private payments) in `chain/keys`.

## 5. Agents

```sh
cd agents && node runtime.mjs
```

The runtime asks a language model through the `claude` command line tool, which must be installed and signed in. `AGENT_FAKE=1` replaces the model with a fixed answer, for tests. The function `claude()` in `runtime.mjs` is the only place that knows which model is used. Limits are in `LIMITS` in the same file and are enforced there, whatever the model says. `touch agents/HALT` stops all agents.

## 6. Bridge

`bridge/relay.mjs` needs an SPL token on Solana and these variables: `BRIDGE_MINT`, `SOL_RPC`, `BRIDGE_SOL_KEY`, `RESERVE_KEY`. It only watches until `BRIDGE_LIVE=1` is set. Read the header of the file and Section 8 of the paper first: whoever runs a bridge holds other people's money.
