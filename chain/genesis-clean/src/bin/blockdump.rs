// Reads blocks straight from a ledger folder (read-only secondary access) and writes the same JSON as RPC getBlock.
//   blockdump <ledger> <first slot> <last slot> <outdir> [threads]    one xz file per 10,000 slots
use solana_ledger::{blockstore::Blockstore, blockstore_options::{AccessType, BlockstoreOptions}};
use solana_transaction_status::{BlockEncodingOptions, ConfirmedBlock, TransactionDetails, UiTransactionEncoding};
use std::{io::{BufWriter, Write}, path::Path, process::{Command, Stdio}, sync::{atomic::{AtomicU64, Ordering::SeqCst}, Mutex}};
fn chunk(bs: &Blockstore, s: u64, e: u64, out: &str) -> Result<(u64, u64), String> {
    let name = format!("{out}/{s:09}-{e:09}.jsonl.xz");
    if Path::new(&name).exists() { return Ok((0, 0)) }
    let tmp = format!("{name}.part");
    let f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    let mut x = Command::new("xz").args(["-4", "-T1", "-c"]).stdin(Stdio::piped()).stdout(f).spawn().map_err(|e| e.to_string())?;
    let mut w = BufWriter::with_capacity(1 << 20, x.stdin.take().unwrap());
    let (mut n, mut k) = (0, 0);
    for slot in s..=e {
        if slot > 0 && !bs.is_root(slot) { writeln!(w, "{{\"slot\":{slot},\"skipped\":true}}").map_err(|e| e.to_string())?; k += 1; continue }
        let b: ConfirmedBlock = bs.get_rooted_block(slot, slot > 0).map_err(|e| format!("slot {slot}: {e:?}"))?.into();
        let u = b.encode_with_options(UiTransactionEncoding::Json, BlockEncodingOptions { transaction_details: TransactionDetails::Full, show_rewards: true, max_supported_transaction_version: Some(0) }).map_err(|e| format!("slot {slot}: {e:?}"))?;
        writeln!(w, "{{\"slot\":{slot},\"block\":{}}}", serde_json::to_string(&u).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?; n += 1;
    }
    w.flush().map_err(|e| e.to_string())?; drop(w);
    if !x.wait().map_err(|e| e.to_string())?.success() { return Err(format!("xz failed at {s}")) }
    std::fs::rename(tmp, name).map_err(|e| e.to_string())?; Ok((n, k))
}
fn main() {
    let a: Vec<String> = std::env::args().collect(); let (lo, hi): (u64, u64) = (a[2].parse().unwrap(), a[3].parse().unwrap());
    let t: usize = a.get(5).map(|x| x.parse().unwrap()).unwrap_or(8); std::fs::create_dir_all(&a[4]).unwrap();
    let bs = Blockstore::open_with_options(Path::new(&a[1]), BlockstoreOptions { access_type: AccessType::Secondary, enforce_ulimit_nofile: false, ..Default::default() }).expect("open");
    let (next, bad, tot) = (AtomicU64::new(lo), AtomicU64::new(0), Mutex::new((0, 0)));
    std::thread::scope(|sc| for _ in 0..t { sc.spawn(|| loop {
        let s = next.fetch_update(SeqCst, SeqCst, |x| Some(x - x % 10000 + 10000)).unwrap(); if s > hi { break }
        match chunk(&bs, s, hi.min(s - s % 10000 + 9999), &a[4]) { Ok((n, k)) => { let mut g = tot.lock().unwrap(); g.0 += n; g.1 += k } Err(e) => { bad.fetch_add(1, SeqCst); println!("FAILED {e}") } }
    }); });
    println!("blocks {:?} (written, skipped) failed files {}", tot.lock().unwrap(), bad.load(SeqCst)); std::process::exit((bad.load(SeqCst) > 0) as i32)
}
