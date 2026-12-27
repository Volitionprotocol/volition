// volition bridge relay: SPL coin on Solana <-> native coin on volition, 1:1, same pubkey on both sides.
//  IN : send the SPL coin to the escrow (ATA of the bridge key on Solana). Once FINALIZED, the depositor's pubkey gets
//       the same amount of native coin on volition from the reserve.
//  OUT: send native coin to the reserve on volition. Once FINALIZED, the sender's pubkey gets the same amount of the
//       SPL coin on Solana from the escrow but never more in total than has been bridged IN. Native units are fungible: this
//       protects the sum, it does not decide whose units leave first.
// Exactly-once: an exclusive lock; every source signature is recorded (with ALL outgoing tx sigs) BEFORE broadcast;
// the chains' own memo history (bridge-in:<src> / bridge-out:<src>, only in successful txs signed by OUR key) is checked
// before any send; a pending send is only
// rebuilt when height (read first) is past lastValid+150 AND none of its signatures exist.
// Destination: a memo `ac-to:<address>` in the source tx sends the credit to that address instead of the sender's own.
// Safety: DRY by default (BRIDGE_LIVE=1 to send), HALT file stops sending, per-tx and daily caps.
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram } from '@solana/web3.js'
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction } from '@solana/spl-token'
import { readFileSync, writeFileSync, renameSync, existsSync, appendFileSync, openSync, closeSync, fsyncSync, unlinkSync } from 'fs'
import { dirname } from 'path'

const E = globalThis.process.env
const DIR = new URL('.', import.meta.url).pathname
const STATE = E.BRIDGE_STATE || DIR + 'state.json'
const LOCK = STATE + '.lock'
const LOG = DIR + 'bridge.log.jsonl'
const HALT = DIR + 'HALT'
const LIVE = E.BRIDGE_LIVE === '1'
const MINT = new PublicKey(E.BRIDGE_MINT)                       // the SPL coin on Solana (6 decimals)
const SCALE = 1000n                                             // 6 decimals -> 9 decimals
const MAX_TX = BigInt(E.BRIDGE_MAX_TX || '20000000') * 1_000_000n
const MAX_DAY = BigInt(E.BRIDGE_MAX_DAY || '100000000') * 1_000_000n
const MIN = BigInt(E.BRIDGE_MIN || '100') * 1_000_000n
const EXPIRY_MARGIN = 150
const MAX_TRIES = 3
const sol = new Connection(E.SOL_RPC, 'finalized')
const chain = new Connection(E.CHAIN_RPC || 'http://127.0.0.1:8899', 'finalized')
const key = p => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, 'utf8'))))
const bridgeKp = key(E.BRIDGE_SOL_KEY)
const reserveKp = key(E.RESERVE_KEY)
const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
const memo = (s, signer) => new TransactionInstruction({ programId: MEMO, keys: [{ pubkey: signer, isSigner: true, isWritable: false }], data: Buffer.from(s) })

let st = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { in: {}, out: {}, day: {} }
// on the disk before we go on, not only in the system's cache: the book must also survive a power cut
const flush = p => { const f = openSync(p, 'r'); try { fsyncSync(f) } finally { closeSync(f) } }
const save = () => { writeFileSync(STATE + '.tmp', JSON.stringify(st, null, 1)); flush(STATE + '.tmp'); renameSync(STATE + '.tmp', STATE); flush(dirname(STATE)) }
const log = (o) => { const l = { at: new Date().toISOString(), ...o }; appendFileSync(LOG, JSON.stringify(l) + '\n'); console.log(JSON.stringify(l)) }
const today = () => new Date().toISOString().slice(0, 10)
const usedToday = dir => BigInt(st.day[today() + dir] || '0')
const claims = { in: new Map(), out: new Map() } // src -> sigs whose memo SAYS src was paid. Anyone can write such a memo: verify with paidBy()
const unread = new Map() // source sigs the RPC could not return yet -> tries

let tokenProgram, escrow
async function init() {
  const mi = await sol.getAccountInfo(MINT)
  if (!mi) throw new Error('mint not found on Solana')
  tokenProgram = mi.owner
  escrow = getAssociatedTokenAddressSync(MINT, bridgeKp.publicKey, false, tokenProgram)
}

// ---------- scanning ----------
// every finalized sig newer than the cursor, oldest first. Nothing is dropped: the cursor only moves past handled ones.
const listed = { in: false, out: false }
async function sigs(conn, addr, dir) {
  const out = [], until = st.cur?.[dir]; let before
  for (;;) {
    const r = await conn.getSignaturesForAddress(addr, { limit: 1000, before, until }, 'finalized')
    for (const s of r) {
      const m = (s.memo || '').match(/bridge-(in|out):([1-9A-HJ-NP-Za-km-z]{60,90})/)
      if (m && !s.err) { const c = claims[m[1]]; c.set(m[2], new Set([...(c.get(m[2]) || []), s.signature])) }
      out.push(s)
    }
    if (r.length < 1000) break
    before = r[r.length - 1].signature
  }
  listed[dir] = true
  return out.reverse()
}
const passed = (dir, sig) => { st.cur = { ...(st.cur || {}), [dir]: sig } }

// null = not readable (counted, goes to manual after a while). Throws on network trouble, which is never counted.
async function readTx(conn, sig) {
  try { return await conn.getParsedTransaction(sig, { commitment: 'finalized', maxSupportedTransactionVersion: 1 }) }
  catch (e) { if (e?.code === -32015 || e?.name === 'StructError' || /Expected .* but received/.test(e?.message || '')) return null; throw e }
}

// was src already paid by a successful tx that WE signed? true | false | null (can't tell yet)
async function paidBy(dir, src) {
  const conn = dir === 'in' ? chain : sol, us = dir === 'in' ? reserveKp.publicKey : bridgeKp.publicKey
  for (const sig of claims[dir].get(src) || []) {
    const tx = await readTx(conn, sig)
    if (!tx) return null
    if (tx.meta?.err || !tx.transaction.message.accountKeys.some(k => k.signer && k.pubkey.equals(us))) continue
    if (tx.transaction.message.instructions.some(i => i.program === 'spl-memo' && i.parsed === 'bridge-' + dir + ':' + src)) return true
  }
  return false
}

// optional destination memo. undefined = none, null = present but unusable
function destOf(tx) {
  const ms = tx.transaction.message.instructions.filter(i => i.program === 'spl-memo' && typeof i.parsed === 'string' && i.parsed.startsWith('ac-to:')).map(i => i.parsed.slice(6).trim())
  if (!ms.length) return undefined
  try { const k = new PublicKey(ms[0]); return ms.length === 1 && PublicKey.isOnCurve(k.toBytes()) && !k.equals(reserveKp.publicKey) && !k.equals(bridgeKp.publicKey) && !k.equals(MINT) ? k.toBase58() : null } catch { return null }
}

// A deposit: escrow's balance of MINT went up; exactly one other owner's balance went down by the same amount.
async function parseDeposit(sig) {
  const tx = await readTx(sol, sig)
  if (!tx) return { retry: true }
  if (tx.meta?.err) return null
  const bal = (list) => Object.fromEntries((list || []).filter(b => b.mint === MINT.toBase58()).map(b => [b.accountIndex, { owner: b.owner, amt: BigInt(b.uiTokenAmount.amount) }]))
  const pre = bal(tx.meta.preTokenBalances), post = bal(tx.meta.postTokenBalances)
  const keys = tx.transaction.message.accountKeys.map(k => k.pubkey.toBase58())
  const ei = keys.indexOf(escrow.toBase58())
  if (ei < 0) return null
  const delta = (post[ei]?.amt || 0n) - (pre[ei]?.amt || 0n)
  if (delta <= 0n) return null
  const losers = Object.keys(pre).filter(i => +i !== ei).map(i => ({ owner: pre[i].owner, d: pre[i].amt - (post[i]?.amt || 0n) })).filter(x => x.d > 0n)
  if (losers.length !== 1 || losers[0].d !== delta) return { bad: 'ambiguous depositor', delta: String(delta) }
  if (!PublicKey.isOnCurve(new PublicKey(losers[0].owner).toBytes())) return { bad: 'depositor is a program account (PDA), nobody could sign for it', to: losers[0].owner, delta: String(delta) }
  const dest = destOf(tx)
  if (dest === null) return { bad: 'bad destination memo', to: losers[0].owner, delta: String(delta) }
  return { to: dest || losers[0].owner, amount: delta }
}

// A withdrawal: native moved INTO the reserve in a tx not signed by the reserve. Top-level system transfers are
// credited; any other increase (CPI, transferWithSeed, program credit) goes to manual review instead of vanishing.
async function parseWithdraw(sig) {
  const tx = await readTx(chain, sig)
  if (!tx) return { retry: true }
  if (tx.meta?.err) return null
  const keys = tx.transaction.message.accountKeys
  if (keys.some(k => k.signer && k.pubkey.equals(reserveKp.publicKey))) return null // our own credits
  const ri = keys.findIndex(k => k.pubkey.equals(reserveKp.publicKey))
  const gained = ri < 0 ? 0n : BigInt(tx.meta.postBalances[ri]) - BigInt(tx.meta.preBalances[ri])
  if (gained <= 0n) return null
  const R = reserveKp.publicKey.toBase58(), by = {}
  for (const ix of tx.transaction.message.instructions) {
    if (ix.program === 'system' && ix.parsed?.type === 'transfer' && ix.parsed.info.destination === R) by[ix.parsed.info.source] = (by[ix.parsed.info.source] || 0n) + BigInt(ix.parsed.info.lamports)
  }
  const from = Object.keys(by), sum = Object.values(by).reduce((a, b) => a + b, 0n)
  // balances this large are rounded in JSON (to 128 lamports): the instruction amounts are exact, so credit those
  const off = sum > gained ? sum - gained : gained - sum
  if (!from.length || off > 1024n) return { bad: 'reserve gained native outside a plain transfer', lamports: String(gained) }
  if (from.length !== 1) return { bad: 'multiple senders', lamports: String(gained) }
  if (!PublicKey.isOnCurve(new PublicKey(from[0]).toBytes())) return { bad: 'sender is a program account', lamports: String(gained) }
  const dest = destOf(tx)
  if (dest === null) return { bad: 'bad destination memo', to: from[0], lamports: String(gained) }
  return { to: dest || from[0], lamports: by[from[0]], amount: by[from[0]] / SCALE }
}

// ---------- sending ----------
async function buildIn(item, src) {
  const { blockhash, lastValidBlockHeight } = await chain.getLatestBlockhash('finalized')
  const tx = new Transaction({ feePayer: reserveKp.publicKey, blockhash, lastValidBlockHeight })
    .add(SystemProgram.transfer({ fromPubkey: reserveKp.publicKey, toPubkey: new PublicKey(item.to), lamports: BigInt(item.amount) * SCALE }))
    .add(memo('bridge-in:' + src, reserveKp.publicKey))
  tx.sign(reserveKp)
  return { raw: tx.serialize(), sig: bs58(tx.signature), lastValid: lastValidBlockHeight, conn: chain }
}
async function buildOut(item, src) {
  const to = new PublicKey(item.to), ata = getAssociatedTokenAddressSync(MINT, to, true, tokenProgram)
  const { blockhash, lastValidBlockHeight } = await sol.getLatestBlockhash('finalized')
  const tx = new Transaction({ feePayer: bridgeKp.publicKey, blockhash, lastValidBlockHeight })
    .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 }))
    .add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }))
    .add(createTransferCheckedInstruction(escrow, MINT, ata, bridgeKp.publicKey, BigInt(item.amount), 6, [], tokenProgram))
    .add(memo('bridge-out:' + src, bridgeKp.publicKey))
  tx.sign(bridgeKp)
  return { raw: tx.serialize(), sig: bs58(tx.signature), lastValid: lastValidBlockHeight, conn: sol }
}
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function bs58(buf) { let n = BigInt('0x' + Buffer.from(buf).toString('hex')), s = ''; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n } for (const b of buf) { if (b) break; s = '1' + s } return s }

// fate of ALL attempts of one item: landed | failed | expired | pending. Height is read FIRST.
async function fate(conn, attempts) {
  const h = await conn.getBlockHeight('finalized')
  const ss = (await conn.getSignatureStatuses(attempts.map(a => a.sig), { searchTransactionHistory: true })).value
  if (ss.some(s => s && !s.err && s.confirmationStatus === 'finalized')) return 'landed'
  if (ss.some(s => s && !s.err)) return 'pending'
  const last = Math.max(...attempts.map(a => a.lastValid))
  if (h <= last + EXPIRY_MARGIN) return 'pending'
  if (ss.every(s => s && s.err)) return 'failed'
  // our validators prune history after a few days: if the window of any attempt is gone, absence proves nothing
  if (conn === chain && await chain.getFirstAvailableBlock() > Math.min(...attempts.map(a => a.lastValid)) - EXPIRY_MARGIN) return 'unknowable'
  return 'expired'
}

const inflight = dir => Object.values(st[dir]).filter(x => x.status === 'sending').reduce((a, x) => a + BigInt(x.amount), 0n)
const totalOf = (dir, states) => Object.values(st[dir]).filter(x => states.includes(x.status)).reduce((a, x) => a + BigInt(x.amount), 0n)

async function handle(dir) {
  const book = st[dir], conn = dir === 'in' ? chain : sol
  for (const [src, it] of Object.entries(book)) {
    if (it.status === 'sending') {
      const f = await fate(conn, it.attempts)
      if (f === 'landed') { it.status = 'done'; save(); log({ ev: dir + '-done', src, to: it.to, amount: it.amount }) }
      else if (f === 'unknowable') { it.status = 'manual'; it.why = 'history pruned before the send was confirmed: check by hand'; save(); log({ ev: dir + '-ALERT-manual', src, why: it.why }) }
      else if (f === 'expired' || f === 'failed') {
        it.tries = (it.tries || 0) + 1
        if (it.tries >= MAX_TRIES) { it.status = 'manual'; it.why = 'send ' + f + ' ' + it.tries + 'x'; st.day[it.capDay + dir] = String(BigInt(st.day[it.capDay + dir] || '0') - BigInt(it.amount)); delete it.capDay; save(); log({ ev: dir + '-ALERT-manual', src, why: it.why }) }
        else { it.status = 'queued'; save(); log({ ev: dir + '-retry', src, f, tries: it.tries }) }
      }
    }
    if (it.status !== 'queued') continue
    const was = claims[dir].has(src) ? await paidBy(dir, src) : false
    if (was === null) { it.unsure = (it.unsure || 0) + 1; if (it.unsure > 180) { it.status = 'manual'; it.why = 'a payment memo for this exists but cannot be read'; save(); log({ ev: dir + '-ALERT-manual', src, why: it.why }) } continue }
    if (was) { it.status = 'done'; it.note = 'found paid on chain'; save(); log({ ev: dir + '-already-paid', src }); continue }
    if (existsSync(HALT) || !LIVE) continue
    const amt = BigInt(it.amount)
    if (!it.capDay && usedToday(dir) + amt > MAX_DAY) { log({ ev: dir + '-daycap-wait', src }); continue }
    if (dir === 'in') {
      const r = BigInt(await chain.getBalance(reserveKp.publicKey, 'finalized'))
      if (r < (inflight('in') + amt) * SCALE + 10_000_000n) { log({ ev: 'reserve-low', src }); continue }
    } else {
      // never release more than has been bridged in
      const backed = totalOf('in', ['done']) - totalOf('out', ['done', 'sending'])
      if (amt > backed) { it.status = 'manual'; it.why = 'exceeds bridged-in balance'; save(); log({ ev: 'out-ALERT-unbacked', src, amount: it.amount, backed: String(backed) }); continue }
      // the recipient needs a token account already. If we opened it, anyone could farm our SOL by closing it again.
      if (it.nextCheck > Date.now()) continue
      if (!(await sol.getAccountInfo(getAssociatedTokenAddressSync(MINT, new PublicKey(it.to), true, tokenProgram), 'finalized'))) {
        it.waits = (it.waits || 0) + 1; it.nextCheck = Date.now() + Math.min(3600e3, 30e3 * 2 ** it.waits); it.note = 'waiting for the recipient to have a token account'; save(); if (it.waits === 1) log({ ev: 'out-wait-account', src, to: it.to }); continue }
      if (await sol.getBalance(bridgeKp.publicKey, 'finalized') < 3_000_000) { log({ ev: 'out-ALERT-bridge-key-needs-SOL', key: bridgeKp.publicKey.toBase58() }); return }
      const e = BigInt((await sol.getTokenAccountBalance(escrow, 'finalized')).value.amount)
      if (e < inflight('out') + amt) { log({ ev: 'escrow-low', src }); continue }
    }
    const t = dir === 'in' ? await buildIn(it, src) : await buildOut(it, src)
    it.status = 'sending'; it.attempts = [...(it.attempts || []), { sig: t.sig, lastValid: t.lastValid }]
    if (!it.capDay) { it.capDay = today(); st.day[it.capDay + dir] = String(usedToday(dir) + amt) } // cap charged once per source
    save() // record BEFORE broadcast
    try { await t.conn.sendRawTransaction(t.raw, { skipPreflight: false, maxRetries: 5 }); log({ ev: dir + '-sent', src, outSig: t.sig, to: it.to, amount: it.amount }) }
    catch (e) { log({ ev: dir + '-send-error', src, err: String(e.message).slice(0, 200) }) }
  }
}

// one unreadable tx must not block the queue forever: after ~15 minutes it goes to manual review
function giveUp(dir, s) {
  const n = (unread.get(s) || 0) + 1; unread.set(s, n); if (n < 180) return false
  unread.delete(s); st[dir][s] = { status: 'manual', why: 'source tx unreadable' }; save(); log({ ev: dir + '-ALERT-manual', src: s, why: 'source tx unreadable' }); return true
}

const PER_LOOP = 150 // spam on one side can't hold up payments: the rest waits for the next loop
async function scanSide(dir, conn, addr, parse) {
  let n = 0
  for (const s of await sigs(conn, addr, dir)) {
    const id = s.signature
    if (s.err || st[dir][id]) { passed(dir, id); continue }
    if (++n > PER_LOOP) break
    const x = await parse(id)
    if (x?.retry) { if (giveUp(dir, id)) { passed(dir, id); continue } break } // not readable yet: try again next loop, keep order
    if (x?.bad) { st[dir][id] = { status: 'manual', why: x.bad, to: x.to, delta: x.delta, lamports: x.lamports }; log({ ev: dir + '-manual', src: id, why: x.bad }) }
    else if (x && (x.amount < MIN || x.amount > MAX_TX || (x.lamports !== undefined && x.lamports % SCALE !== 0n))) { st[dir][id] = { status: 'manual', why: 'amount out of range or not whole units', to: x.to, amount: String(x.amount) }; log({ ev: dir + '-manual', src: id, why: 'range', amount: String(x.amount) }) }
    else if (x) { st[dir][id] = { status: 'queued', to: x.to, amount: String(x.amount), seenAt: Date.now() }; log({ ev: dir + '-queued', src: id, to: x.to, amount: String(x.amount) }) }
    passed(dir, id)
  }
  save()
}

export async function status() {
  const esc = await sol.getTokenAccountBalance(escrow, 'finalized').then(r => r.value.amount).catch(() => '0')
  const res = await chain.getBalance(reserveKp.publicKey, 'finalized')
  const count = (b, s) => Object.values(b).filter(x => x.status === s).length
  return { live: LIVE, halted: existsSync(HALT), mint: MINT.toBase58(), tokenProgram: tokenProgram.toBase58(), bridgeKey: bridgeKp.publicKey.toBase58(), min: String(MIN), maxTx: String(MAX_TX), escrow: escrow.toBase58(), escrowTokens: esc, reserve: reserveKp.publicKey.toBase58(), reserveLamports: String(res),
    bridgedIn: String(totalOf('in', ['done'])), bridgedOut: String(totalOf('out', ['done'])), redeemable: String(totalOf('in', ['done']) - totalOf('out', ['done', 'sending', 'queued'])),
    in: { queued: count(st.in, 'queued'), sending: count(st.in, 'sending'), done: count(st.in, 'done'), manual: count(st.in, 'manual') },
    out: { queued: count(st.out, 'queued'), sending: count(st.out, 'sending'), done: count(st.out, 'done'), manual: count(st.out, 'manual') }, updated: Date.now() }
}

if (import.meta.url === `file://${globalThis.process.argv[1]}`) {
  // exclusive lock: a second relay must never run
  let fd; try { fd = openSync(LOCK, 'wx'); writeFileSync(fd, String(globalThis.process.pid)) }
  catch { const pid = +readFileSync(LOCK, 'utf8'); let alive = false; try { alive = readFileSync('/proc/' + pid + '/cmdline', 'utf8').includes('relay.mjs') && pid !== globalThis.process.pid } catch {}
    if (alive) { console.error('another relay is running (pid ' + pid + ')'); globalThis.process.exit(1) }
    unlinkSync(LOCK); fd = openSync(LOCK, 'wx'); writeFileSync(fd, String(globalThis.process.pid)) }
  closeSync(fd)
  const release = () => { try { if (+readFileSync(LOCK, 'utf8') === globalThis.process.pid) unlinkSync(LOCK) } catch {} ; globalThis.process.exit(0) }
  globalThis.process.on('SIGINT', release); globalThis.process.on('SIGTERM', release)
  await init()
  log({ ev: 'start', live: LIVE, mint: MINT.toBase58(), escrow: escrow.toBase58(), reserve: reserveKp.publicKey.toBase58() })
  if (st.lastLoop && Date.now() - st.lastLoop > 20 * 3600e3) log({ ev: 'ALERT-history-gap', why: 'relay was off for over 20h and validators prune history after a few days. Compare the reserve transactions in engine/data/archive.db with this state before trusting it.' })
  if (LIVE && !(await sol.getAccountInfo(escrow, 'finalized'))) { // open the escrow token account once
    const { blockhash, lastValidBlockHeight } = await sol.getLatestBlockhash('finalized')
    const tx = new Transaction({ feePayer: bridgeKp.publicKey, blockhash, lastValidBlockHeight }).add(createAssociatedTokenAccountIdempotentInstruction(bridgeKp.publicKey, escrow, bridgeKp.publicKey, MINT, tokenProgram))
    tx.sign(bridgeKp); log({ ev: 'escrow-open', sig: await sol.sendRawTransaction(tx.serialize()) })
    for (let i = 0; i < 60 && !(await sol.getAccountInfo(escrow, 'finalized')); i++) await new Promise(r => setTimeout(r, 2000))
    if (!(await sol.getAccountInfo(escrow, 'finalized'))) throw new Error('escrow account not opened yet')
  }
  if (!st.init) { // first run ever: existing history is not replayed
    for (const [dir, conn, addr] of [['in', sol, escrow], ['out', chain, reserveKp.publicKey]]) { const l = await sigs(conn, addr, dir); for (const s of l) st[dir][s.signature] = { status: 'preexisting' }; if (l.length) passed(dir, l.at(-1).signature); log({ ev: 'baseline', dir, n: l.length }) }
    st.init = Date.now(); save()
  }
  // each step stands alone, so trouble on one chain never blocks the other
  const step = async (n, f) => { try { await f() } catch (e) { log({ ev: 'loop-error', step: n, err: String(e.message).slice(0, 300) }) } }
  for (;;) {
    await step('scan-in', () => scanSide('in', sol, escrow, parseDeposit))
    await step('scan-out', () => scanSide('out', chain, reserveKp.publicKey, parseWithdraw))
    if (listed.in && listed.out) { await step('pay-in', () => handle('in')); await step('pay-out', () => handle('out')) } // both histories read at least once
    await step('status', async () => { writeFileSync(DIR + 'status.json', JSON.stringify(await status())) })
    st.lastLoop = Date.now(); save()
    await new Promise(r => setTimeout(r, 5000))
  }
} else { await init() }
