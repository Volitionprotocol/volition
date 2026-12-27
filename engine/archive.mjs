// Permanent transaction archive. Validators only keep about a day of history (disk limit), so every
// non-vote transaction is copied to SQLite and the explorer falls back to it.
import { DatabaseSync } from 'node:sqlite'
import { PublicKey } from '@solana/web3.js'
import { conn } from './pad.mjs'

// every user transaction touches at least one of these (votes touch none of them)
const PROGRAMS = ['11111111111111111111111111111111', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  'Stake11111111111111111111111111111111111111', 'BPFLoaderUpgradeab1e11111111111111111111111'].map(x => new PublicKey(x))
let db, qTx, qSigs, insTx, insAddr, getCur, setCur, has

export function getArchivedTx(sig) { const r = db && qTx.get(sig); return r ? JSON.parse(r.json) : null }
export function archivedSigs(addr, n = 30) { return db ? qSigs.all(addr, n).map(r => ({ sig: r.sig, slot: r.slot, time: r.time, err: !!r.err, memo: null })) : [] }

async function pull(addr) {
  const k = addr.toBase58(), until = getCur.get(k)?.sig, list = []; let before
  for (;;) { const r = await conn.getSignaturesForAddress(addr, { until, before, limit: 1000 }, 'confirmed'); list.push(...r); if (r.length < 1000) break; before = r.at(-1).signature }
  for (const s of list.reverse()) {
    if (!has.get(s.signature)) {
      const tx = await conn.getParsedTransaction(s.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 })
      if (!tx) throw new Error('unreadable ' + s.signature.slice(0, 8)) // cursor stays, retried next round
      db.exec('BEGIN')
      try {
        insTx.run(s.signature, s.slot, (s.blockTime || 0) * 1000, s.err ? 1 : 0, JSON.stringify(tx))
        for (const a of new Set(tx.transaction.message.accountKeys.map(x => x.pubkey.toBase58()))) insAddr.run(a, s.slot, s.signature)
        db.exec('COMMIT')
      } catch (e) { db.exec('ROLLBACK'); throw e }
    }
    setCur.run(k, s.signature)
  }
}

export function startArchive(file, extra = []) {
  db = new DatabaseSync(file)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS tx (sig TEXT PRIMARY KEY, slot INTEGER, time INTEGER, err INTEGER, json TEXT) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS addr (addr TEXT, slot INTEGER, sig TEXT, PRIMARY KEY (addr, slot, sig)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS cur (k TEXT PRIMARY KEY, sig TEXT);`)
  qTx = db.prepare('SELECT json FROM tx WHERE sig=?'); has = db.prepare('SELECT 1 FROM tx WHERE sig=?')
  qSigs = db.prepare('SELECT t.sig, t.slot, t.time, t.err FROM addr a JOIN tx t ON t.sig=a.sig WHERE a.addr=? ORDER BY a.slot DESC LIMIT ?')
  insTx = db.prepare('INSERT OR IGNORE INTO tx VALUES (?,?,?,?,?)'); insAddr = db.prepare('INSERT OR IGNORE INTO addr VALUES (?,?,?)')
  getCur = db.prepare('SELECT sig FROM cur WHERE k=?'); setCur = db.prepare('INSERT INTO cur VALUES (?,?) ON CONFLICT(k) DO UPDATE SET sig=excluded.sig')
  const run = async () => { for (const a of [...PROGRAMS, ...extra]) { try { await pull(a) } catch (e) { console.log('archive', e.message) } } setTimeout(run, 5000) }
  run()
}
