# Running a validator

Background: Sections 3, 4.5 and 9.1 of the [paper](../volition.pdf).

## Requirements

- Linux on x86-64, with TCP and UDP ports 8000 to 8030 reachable from outside
- The ledger grows to a few hundred gigabytes at the limit used below. Lower `--limit-ledger-size` if the disk is smaller (50,000,000 is also the smallest value Agave accepts, so plan for it)
- Agave 1.18.26, the public release. Other versions may refuse to follow the network

## Follow the network

This node does not vote. It fetches a snapshot, catches up, and from then on verifies every block itself.

```sh
sh -c "$(curl -sSfL https://release.anza.xyz/v1.18.26/install)"
solana-keygen new -o identity.json
agave-validator --entrypoint 185.184.195.206:8001 \
  --known-validator 6mn73SrAniShvmkwYEivEJueq1dovMUe14WcVq7xvVou \
  --expected-genesis-hash EsX3PbJ8QRsda2Qp5KpmwqmcUDBQJS17gtvwKV9PZJhj \
  --identity identity.json --ledger ledger \
  --dynamic-port-range 8000-8030 --rpc-port 8899 --private-rpc \
  --limit-ledger-size 50000000 --disable-banking-trace \
  --no-os-network-limits-test --no-voting
```

Check it from another terminal:

```sh
solana -u http://localhost:8899 catchup --our-localhost
```

A node like this answers queries from its own copy of the ledger, and it can operate the shielded pool without our servers.

## Vote

The identity needs native units for the accounts and for votes: about 1.2 a day. Get them by bridging from Solana, from another holder, or in small amounts from the site.

```sh
export U=http://185.184.195.206:8899
for k in vote withdrawer stake; do solana-keygen new -o $k.json; done
solana -u $U -k identity.json create-vote-account vote.json identity.json withdrawer.json
solana -u $U -k identity.json create-stake-account stake.json 10
solana -u $U -k identity.json delegate-stake stake.json vote.json
```

Restart the validator with `--vote-account vote.json` in place of `--no-voting`. Stake becomes active over the next epochs, at no more than 9% of the network's stake per epoch, and a new validator leads its first block one to two epochs after it is staked. An epoch lasts a little under an hour.

Keep `withdrawer.json` off the server. It controls the vote account.

## What to expect

There is no inflation, so voting costs more than it earns at today's volume. Section 4.5 of the paper derives the volume at which that changes. The reason to do it now is that each independent validator with stake is one more party that has to agree before history can be changed.

The thresholds, for the 300 million units we have staked: 150 million of outside stake can stop finality, which means that our validators can no longer finalize alone, and 600 million finalizes without us.
