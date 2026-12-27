// genesis-clean <src_ledger_with_genesis.bin> <out_ledger> <our_bootstrap_stake_pubkey>
// Drops the Solana Labs stake accounts that solana-genesis always adds, keeps ours, then builds a fresh ledger (slot 0 + archive).
use solana_sdk::{genesis_config::GenesisConfig, pubkey::Pubkey, stake};
use solana_ledger::blockstore::create_new_ledger;
use solana_ledger::blockstore_options::LedgerColumnOptions;
use std::{path::Path, str::FromStr};
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let keep = Pubkey::from_str(&a[3]).unwrap();
    let mut g = GenesisConfig::load(Path::new(&a[1])).expect("load");
    let before = g.accounts.len();
    g.accounts.retain(|k, acc| acc.owner != stake::program::id() || *k == keep);
    let cap: u64 = g.accounts.values().map(|x| x.lamports).sum();
    println!("accounts {} -> {}, capitalization {} SOL", before, g.accounts.len(), cap as f64 / 1e9);
    let h = create_new_ledger(Path::new(&a[2]), &g, 10 * 1024 * 1024 * 1024, LedgerColumnOptions::default()).expect("create ledger");
    println!("genesis hash {}  last entry {}", g.hash(), h);
}
