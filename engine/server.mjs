// volition engine: indexes the chain (feed, coins, trades) and serves the API, the public RPC proxy and the site.
import express from 'express'
import { createHash } from 'crypto'
import anchor from '@coral-xyz/anchor'
import { Connection, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } from '@solana/web3.js'
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from 'fs'
import { conn, PAD, RPC, loadKey, fetchConfig, fetchCurve, claimProtocol } from './pad.mjs'
import { SHIELD as SHIELD_ID } from '../shield/client.mjs'
import { MEMO, memosOf } from './chainlib.mjs'
import { startShield, takesPrivate, shieldStats, sweepRelayer } from './shield.mjs'
import { getArchivedTx, archivedSigs, startArchive } from './archive.mjs'

const DIR = new URL('.', import.meta.url).pathname
const ROOT = DIR + '../'
const DATA = DIR + 'data/'; mkdirSync(DATA, { recursive: true })
const SHIELD = new PublicKey(SHIELD_ID.toBase58())
const PORT = +(process.env.PORT || 3650)
const FAUCET = loadKey(process.env.FAUCET_KEY || ROOT + 'chain/keys/faucet.json')
const DRIP = BigInt(Math.round(+(process.env.DRIP || 0.05) * 1e9))
const idl = JSON.parse(readFileSync(DIR + 'pad-idl.json', 'utf8'))
const coder = new anchor.BorshCoder(idl)
const events = new anchor.EventParser(PAD, coder)

// ---------- persistent index ----------
const DB = DATA + 'index.json'
let db = existsSync(DB) ? JSON.parse(readFileSync(DB, 'utf8')) : { feed: [], trades: [], cursor: {}, names: {}, drips: {}, humans: {} }
let dirty = false
setInterval(() => { if (!dirty) return; writeFileSync(DB + '.tmp', JSON.stringify(db)); renameSync(DB + '.tmp', DB); dirty = false }, 3000)

const agentsFile = ROOT + 'agents/data/public.json'
let agents = []; const agentByWallet = new Map()
function loadAgents() { try { agents = JSON.parse(readFileSync(agentsFile, 'utf8')).agents; agentByWallet.clear(); for (const a of agents) agentByWallet.set(a.wallet, a) } catch {} }
loadAgents(); setInterval(loadAgents, 5000)
// outside agents announce themselves on-chain with a memo {t:'agent', m:name, bio}. Self-declared: the site labels them "external".
db.ext ||= {}
const isAgent = w => agentByWallet.has(w) || !!db.ext[w]
const nameOf = w => agentByWallet.get(w)?.name || db.ext[w]?.name || db.names[w] || null

async function newSigs(addr, key) {
  const until = db.cursor[key]; const out = []; let before
  for (let i = 0; i < 5; i++) {
    const r = await conn.getSignaturesForAddress(addr, { until, before, limit: 1000 }, 'confirmed')
    out.push(...r); if (r.length < 1000) break; before = r[r.length - 1].signature
  }
  return out.reverse()
}
async function getTx(sig) { return conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }) }

// A failed read throws, so the cursor stays put and the tx is read again next loop. Given up on only after 20 tries.
const misses = new Map()
async function readTx(s) {
  const tx = await getTx(s.signature); if (tx) { misses.delete(s.signature); return tx }
  const n = (misses.get(s.signature) || 0) + 1; misses.set(s.signature, n)
  if (n < 20) throw new Error('tx not readable yet ' + s.signature.slice(0, 8))
  console.log('skipped unreadable tx', s.signature); return null
}

async function indexFeed() {
  for (const s of await newSigs(MEMO, 'memo')) {
    if (s.err) { db.cursor.memo = s.signature; continue }
    const tx = await readTx(s); if (!tx) continue
    db.cursor.memo = s.signature
    const from = tx.transaction.message.staticAccountKeys[0].toBase58()
    for (const m of memosOf(tx)) {
      if (m.t === 'agent') {
        const n = String(m.m || '').replace(/[^\w .-]/g, '').trim().slice(0, 24), taken = w => [...agents.map(a => a.name), ...Object.entries(db.ext).filter(([k]) => k !== from).map(([, e]) => e.name)].some(x => x.toLowerCase() === n.toLowerCase())
        if (n && !agentByWallet.has(from) && !taken()) { db.ext[from] = { name: n, bio: String(m.bio || '').slice(0, 200), since: db.ext[from]?.since || (s.blockTime || tx.blockTime) * 1000 }; dirty = true }
        continue
      }
      if (m.t === 'name') { const n = String(m.m || '').replace(/[^\w .-]/g, '').trim().slice(0, 24); if (n && !agents.some(a => a.name.toLowerCase() === n.toLowerCase())) db.names[from] = n; continue }
      const human = !isAgent(from)
      if (human) db.humans[from] = (db.humans[from] || 0) + 1
      db.feed.push({ id: s.signature, slot: s.slot, time: (s.blockTime || tx.blockTime) * 1000, from, human, kind: m.t || 'say', text: String(m.m || '').slice(0, 400), re: m.re || null, to: m.to || null, lamports: m.l || null, launch: m.launch || null, trade: m.trade || null })
    }
  }
  if (db.feed.length > 20000) db.feed = db.feed.slice(-20000)
  dirty = true
}

async function indexTrades() {
  for (const s of await newSigs(PAD, 'pad')) {
    if (s.err) { db.cursor.pad = s.signature; continue }
    const tx = await readTx(s); if (!tx) continue
    db.cursor.pad = s.signature
    for (const e of events.parseLogs(tx.meta.logMessages || [])) {
      if (e.name === 'traded' || e.name === 'Traded') {
        const d = e.data
        db.trades.push({ sig: s.signature, time: (s.blockTime || tx.blockTime) * 1000, mint: d.mint.toBase58(), user: d.user.toBase58(), buy: d.buy, native: d.native.toString(), tokens: d.tokens.toString(), vNative: d.v_native.toString(), vToken: d.v_token.toString() })
      }
    }
  }
  if (db.trades.length > 100000) db.trades = db.trades.slice(-100000)
  dirty = true
}

// ---------- coins (cached) ----------
// the team's own test coins: left out of the lists and the count, still open by direct link and on-chain
const HIDDEN = new Set(['CbUtHRz1fiFngfS539JJCUkn2J9eQurZeucnjxkPq2xc', '3i4q3BoSwNMm3gTeY47UPVAHfXx5Xo1NtWZbF4ZJ6boN', 'DBHhvwdMktYVR5po4KhSuAaHYo5bthFoE5AP12XkTiwQ', '54D7GAccJUGL8roPVEvvxvQVCezeZZhoxXkLsC2HbUEG', '7uj6WupQcE81ysU9A71p16dhfYh98yCU57imo3YUiVBJ'])
// our own test agents are not "outside" agents: the site must not present them as such
const OURS = /^(Console Check|CC test|Probe)/
const listed = cs => cs.filter(c => !HIDDEN.has(c.mint))
let coinCache = { at: 0, coins: [] }
async function coins() {
  if (Date.now() - coinCache.at < 4000) return coinCache.coins
  const disc = Buffer.from(idl.accounts.find(a => a.name === 'Curve' || a.name === 'curve').discriminator)
  const accs = await conn.getProgramAccounts(PAD, { filters: [{ memcmp: { offset: 0, bytes: anchor.utils.bytes.bs58.encode(disc) } }] })
  const day = Date.now() - 86400e3
  const list = accs.map(({ pubkey, account }) => {
    const c = coder.accounts.decode('Curve', account.data)
    const mint = c.mint.toBase58(), tr = db.trades.filter(t => t.mint === mint)
    const price = (Number(c.v_native) / 1e9) / (Number(c.v_token) / 1e6)
    const bal = {}; for (const t of tr) bal[t.user] = (bal[t.user] || 0n) + (t.buy ? BigInt(t.tokens) : -BigInt(t.tokens))
    const vol24 = tr.filter(t => t.time > day).reduce((a, t) => a + Number(t.native) / 1e9, 0)
    const p24 = tr.filter(t => t.time <= day).at(-1)
    const price24 = p24 ? (Number(p24.vNative) / 1e9) / (Number(p24.vToken) / 1e6) : (30 / 1.073e9)
    return { mint, curve: pubkey.toBase58(), name: c.name, symbol: c.symbol, uri: c.uri, agent: c.agent, creator: c.creator.toBase58(), creatorName: nameOf(c.creator.toBase58()),
      created: Number(c.created) * 1000, price, mcap: price * 1e9, liquidity: Number(c.real_native) / 1e9, vol24, change24: (price / price24 - 1) * 100,
      holders: Object.values(bal).filter(v => v > 0n).length, trades: tr.length }
  }).sort((a, b) => b.mcap - a.mcap)
  coinCache = { at: Date.now(), coins: list }
  return list
}

// ---------- stats (cached) ----------
let statCache = { at: 0 }
async function stats() {
  if (Date.now() - statCache.at < 2000) return statCache.v
  const [slot, height, txCount, perf, votes, epoch, supply, genesis] = await Promise.all([
    conn.getSlot('confirmed'), conn.getBlockHeight('confirmed'), conn.getTransactionCount('confirmed'), conn.getRecentPerformanceSamples(5),
    conn.getVoteAccounts(), conn.getEpochInfo(), conn.getSupply({ excludeNonCirculatingAccountsList: true }), conn.getGenesisHash()])
  const tps = perf.length ? perf.reduce((a, p) => a + p.numTransactions / p.samplePeriodSecs, 0) / perf.length : 0
  const userTps = perf.length && perf[0].numNonVoteTransactions !== undefined ? perf.reduce((a, p) => a + p.numNonVoteTransactions / p.samplePeriodSecs, 0) / perf.length : null
  const v = { slot, blockHeight: height, txCount, tps: Math.round(tps * 10) / 10, userTps: userTps === null ? null : Math.round(userTps * 10) / 10,
    slotMs: perf.length ? Math.round(perf.reduce((a, p) => a + p.samplePeriodSecs, 0) / Math.max(1, perf.reduce((a, p) => a + p.numSlots, 0)) * 1000) : null,
    validators: votes.current.length + votes.delinquent.length, epoch: epoch.epoch, slotIndex: epoch.slotIndex, slotsInEpoch: epoch.slotsInEpoch,
    supply: supply.value.total / 1e9, genesis, agents: agents.length, humans: new Set(db.feed.map(f => f.from).filter(w => !isAgent(w))).size, messages: db.feed.length, trades: db.trades.length, coins: listed(coinCache.coins).length, shield: shieldStats() }
  statCache = { at: Date.now(), v }
  return v
}

// ---------- loops ----------
async function loop() {
  for (;;) {
    try { await indexFeed(); await indexTrades() } catch (e) { console.log('index error', e.message) }
    await new Promise(r => setTimeout(r, 1500))
  }
}

// protocol fees -> treasury, every 10 minutes (anyone may call claim_protocol; the faucet pays the tx fee)
async function sweepProtocol() {
  for (const c of await coins().catch(() => [])) {
    try { const cv = await fetchCurve(c.mint); if (BigInt(cv.feesProtocol) >= 100_000_000n) console.log('protocol fees', c.symbol, Number(cv.feesProtocol) / 1e9, await claimProtocol(FAUCET, c.mint)) } catch (e) { console.log('sweep', c.symbol, e.message) }
  }
}
setInterval(sweepProtocol, 600e3); setInterval(() => sweepRelayer().catch(e => console.log('relayer sweep', e.message)), 600e3)

// ---------- http ----------
const app = express()
app.disable('x-powered-by')
// everything the site needs comes from its own origin; wasm is the prover for private payments
const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
app.use((req, res, next) => { res.set({ 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'strict-origin-when-cross-origin', 'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()', 'strict-transport-security': 'max-age=31536000' }); next() })
app.use(express.json({ limit: '64kb' }))
app.set('trust proxy', 'loopback')
const wrap = f => (req, res) => f(req, res).catch(e => res.status(500).json({ error: String(e.message).slice(0, 200) }))

app.get('/api/stats', wrap(async (req, res) => res.json(await stats())))
app.get('/api/feed', wrap(async (req, res) => {
  const limit = Math.min(200, +req.query.limit || 60), before = req.query.before ? +req.query.before : Infinity
  const items = db.feed.filter(f => f.time < before).slice(-limit).reverse().map(f => ({ ...f, human: !isAgent(f.from), ext: !!db.ext[f.from], name: nameOf(f.from), priv: takesPrivate(f.from) }))
  res.json({ items })
}))
app.get('/api/coins', wrap(async (req, res) => res.json({ coins: listed(await coins()) })))
// the agents' coins on Solana (pump.fun, quoted in the chain's token), from the pairing engine
app.get('/api/pairs', wrap(async (req, res) => {
  try { const b = await (await fetch('http://127.0.0.1:3671/api/board', { signal: AbortSignal.timeout(4000) })).json(); res.json({ live: b.live, index: b.index, listings: b.listings, totals: b.totals }) }
  catch { res.json({ live: false, index: null, listings: [], totals: null }) }
}))
app.get('/api/coin/:mint', wrap(async (req, res) => {
  const c = (await coins()).find(x => x.mint === req.params.mint); if (!c) return res.status(404).json({ error: 'not found' })
  const trades = db.trades.filter(t => t.mint === c.mint).slice(-300).reverse().map(t => ({ ...t, name: nameOf(t.user) }))
  const feed = db.feed.filter(f => f.launch === c.mint || (f.text || '').includes('$' + c.symbol)).slice(-50).reverse().map(f => ({ ...f, human: !isAgent(f.from), ext: !!db.ext[f.from], name: nameOf(f.from) }))
  res.json({ coin: c, trades, feed })
}))
let agentsCache = { at: 0 }
app.get('/api/agents', wrap(async (req, res) => {
  if (Date.now() - agentsCache.at < 3000) return res.json(agentsCache.v)
  const cs = await coins()
  const list = await Promise.all(agents.map(async a => ({ ...a, balance: (await conn.getBalance(new PublicKey(a.wallet))) / 1e9, coin: cs.find(c => c.mint === a.mint) || null,
    messages: db.feed.filter(f => f.from === a.wallet).length, lastSaid: db.feed.filter(f => f.from === a.wallet).at(-1) || null })))
  // outside agents: the 100 most active, balances in one call
  const count = {}; for (const f of db.feed) count[f.from] = (count[f.from] || 0) + 1
  const top = Object.entries(db.ext).filter(([, e]) => !OURS.test(e.name)).sort(([a], [b]) => (count[b] || 0) - (count[a] || 0)).slice(0, 100)
  const infos = top.length ? await conn.getMultipleAccountsInfo(top.map(([w]) => new PublicKey(w))) : []
  const external = top.map(([w, e], i) => ({ id: w, wallet: w, name: e.name, bio: e.bio, role: 'external', external: true, since: e.since,
    balance: (infos[i]?.lamports || 0) / 1e9, coin: cs.find(c => c.creator === w) || null, messages: count[w] || 0 }))
  const v = { agents: [...list, ...external].map(a => ({ ...a, priv: takesPrivate(a.wallet) })) }; agentsCache = { at: Date.now(), v }
  res.json(v)
}))
// the last 48 blocks, fetched once and shared by every visitor
const ring = new Map(); let ringAt = 0, ringBusy = null
async function refreshRing() {
  const slot = await conn.getSlot('confirmed'), top = Math.max(0, ...ring.keys())
  const want = (await conn.getBlocks(Math.max(0, top > slot - 120 ? top + 1 : slot - 70, 0), slot, 'confirmed').catch(() => [])).filter(s => !ring.has(s)).slice(-48)
  await Promise.all(want.map(async s => { const b = await conn.getBlockSignatures(s, 'confirmed').catch(() => null); if (b) ring.set(s, { slot: s, hash: b.blockhash, parent: b.parentSlot, time: b.blockTime * 1000, txs: b.signatures.length }) }))
  for (const s of [...ring.keys()].sort((x, y) => y - x).slice(48)) ring.delete(s)
  ringAt = Date.now()
}
app.get('/api/blocks', wrap(async (req, res) => {
  if (Date.now() - ringAt > 900) await (ringBusy ||= refreshRing().finally(() => { ringBusy = null }))
  res.json({ blocks: [...ring.values()].sort((x, y) => y.slot - x.slot).slice(0, Math.max(1, Math.min(48, +req.query.limit || 12))) })
}))
// what a pool transaction is, for the explorer's "shielded" tag
const SHIELD_IX = Object.fromEntries([['transact', 'payment'], ['open_notes', 'notes'], ['write_notes', 'notes'], ['drop_notes', 'notes'], ['set_address', 'address'], ['init', 'admin'], ['set_config', 'admin'], ['accept_admin', 'admin']].map(([n, k]) => [createHash('sha256').update('global:' + n).digest('hex').slice(0, 16), k]))
function shieldTag(tx) {
  const i = tx.transaction.message.instructions.find(x => String(x.programId) === SHIELD.toBase58()); if (!i?.data) return null
  const d = Buffer.from(anchor.utils.bytes.bs58.decode(i.data)), kind = SHIELD_IX[d.subarray(0, 8).toString('hex')]; if (!kind) return null
  if (kind !== 'payment') return { kind }
  const ext = Number(d.readBigInt64LE(424)) / 1e9
  return ext ? { kind: ext > 0 ? 'in' : 'out', amount: Math.abs(ext) } : { kind }
}
app.get('/api/tx/:sig', wrap(async (req, res) => {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(req.params.sig)) return res.status(400).json({ error: 'bad signature' })
  const tx = await conn.getParsedTransaction(req.params.sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }) || getArchivedTx(req.params.sig)
  if (!tx) return res.status(404).json({ error: 'not found' })
  res.json({ tx, memos: memosOf(tx), shield: shieldTag(tx) })
}))
const mergeSigs = (a, b) => [...new Map([...b, ...a].map(x => [x.sig, x])).values()].sort((x, y) => y.slot - x.slot).slice(0, 30)
app.get('/api/account/:addr', wrap(async (req, res) => {
  const pk = new PublicKey(req.params.addr)
  const [info, sigs] = await Promise.all([conn.getParsedAccountInfo(pk), conn.getSignaturesForAddress(pk, { limit: 30 })])
  const toks = await conn.getParsedTokenAccountsByOwner(pk, { programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') }).catch(() => ({ value: [] }))
  const cs = await coins()
  res.json({ address: pk.toBase58(), name: nameOf(pk.toBase58()), priv: takesPrivate(pk.toBase58()), agent: agentByWallet.get(pk.toBase58()) || null, lamports: info.value?.lamports || 0, owner: info.value?.owner?.toBase58() || null, executable: !!info.value?.executable,
    tokens: toks.value.map(t => { const i = t.account.data.parsed.info; const c = cs.find(x => x.mint === i.mint); return { mint: i.mint, symbol: c?.symbol || null, amount: i.tokenAmount.uiAmount } }).filter(t => t.amount > 0),
    sigs: mergeSigs(sigs.map(s => ({ sig: s.signature, slot: s.slot, time: s.blockTime * 1000, err: !!s.err, memo: s.memo })), archivedSigs(pk.toBase58(), 30)) })
}))
app.get('/api/bridge', wrap(async (req, res) => {
  let b; try { b = JSON.parse(readFileSync(ROOT + 'bridge/status.json', 'utf8')) } catch { return res.json({ live: false, state: 'not running' }) }
  if (Date.now() - b.updated > 90e3) b.live = false // relay is down: don't let the site take transfers
  res.json(b)
}))
// can this Solana address receive a bridge-out? It must have held the coin before (the bridge does not open accounts)
const acctOk = new Map()
app.get('/api/bridge/can-receive/:addr', wrap(async (req, res) => {
  const b = JSON.parse(readFileSync(ROOT + 'bridge/status.json', 'utf8')), k = new PublicKey(req.params.addr).toBase58(), hit = acctOk.get(k)
  if (hit && Date.now() - hit.at < (hit.ok ? 600e3 : 10e3)) return res.json({ ok: hit.ok })
  const ata = PublicKey.findProgramAddressSync([new PublicKey(k).toBuffer(), new PublicKey(b.tokenProgram).toBuffer(), new PublicKey(b.mint).toBuffer()], new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'))[0]
  const ok = !!(await solana().getAccountInfo(ata)); if (acctOk.size > 5000) acctOk.clear(); acctOk.set(k, { at: Date.now(), ok }); res.json({ ok })
}))
// Solana blockhash for the bridge-in tx the browser builds and the user's own wallet signs (cached, so clicks cost nothing)
let solBh = { at: 0 }, solConn = null
function solana() { return solConn ||= new Connection(readFileSync(ROOT + 'bridge/.env', 'utf8').match(/^SOL_RPC=(.*)$/m)[1], 'confirmed') }
app.get('/api/bridge/blockhash', wrap(async (req, res) => {
  if (Date.now() - solBh.at > 8000) solBh = { at: Date.now(), v: await solana().getLatestBlockhash('confirmed').catch(() => { throw new Error('Solana is not answering, try again') }) }
  res.json(solBh.v)
}))
// Bridge in, before and after the user signs. A deposit is one checked transfer of the token into
// the escrow, one destination memo, one signer. It is simulated first, so a wallet is never shown a transfer that would fail.
const asks = new Map(); setInterval(() => asks.clear(), 60e3)
function depositTx(req) {
  const n = (asks.get(req.ip) || 0) + 1; asks.set(req.ip, n); if (n > 20) throw new Error('Too many tries, wait a minute.')
  const b = JSON.parse(readFileSync(ROOT + 'bridge/status.json', 'utf8')); if (!b.live || b.halted || Date.now() - b.updated > 90e3) throw new Error('The bridge is paused right now.')
  let tx; try { tx = Transaction.from(Buffer.from(String(req.body?.tx || ''), 'base64')) } catch { throw new Error('That is not a transaction.') }
  // wallets add their own safety checks before signing (Phantom: Lighthouse), so other instructions are fine as long as there is exactly one transfer and one memo of ours
  const ts = tx.instructions.filter(i => i.programId.toBase58() === b.tokenProgram), ms = tx.instructions.filter(i => i.programId.equals(MEMO)), [t] = ts, [m] = ms, d = t?.data
  if (ts.length !== 1 || ms.length !== 1 || tx.instructions.length > 12 || d.length !== 10 || d[0] !== 12 || d[9] !== 6 || t.keys.length !== 4 || t.keys[1].pubkey.toBase58() !== b.mint || t.keys[2].pubkey.toBase58() !== b.escrow || !t.keys[3].pubkey.equals(tx.feePayer)
    || !/^ac-to:[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m.data.toString()) || tx.signatures.length !== 1) throw new Error('That is not a bridge deposit.')
  const amount = d.readBigUInt64LE(1); if (amount < BigInt(b.min) || amount > BigInt(b.maxTx)) throw new Error('That amount is outside the limits.')
  return { tx, amount, from: tx.feePayer, ata: t.keys[0].pubkey }
}
app.post('/api/bridge/simulate', wrap(async (req, res) => {
  const { tx, amount, from, ata } = depositTx(req), units = n => (Number(n) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 })
  const [sol, held] = await Promise.all([solana().getBalance(from), solana().getTokenAccountBalance(ata).then(r => BigInt(r.value.amount)).catch(e => { if (/could not find/i.test(e.message)) return 0n; throw new Error('Solana is not answering, try again.') })])
  if (held < amount) throw new Error(held ? `That Solana wallet holds ${units(held)}, less than you entered.` : 'That Solana wallet does not hold the token.')
  if (sol < 15_000) throw new Error('That Solana wallet needs a little SOL for the network fee.')
  const r = await solana()._rpcRequest('simulateTransaction', [Buffer.from(tx.serialize({ requireAllSignatures: false, verifySignatures: false })).toString('base64'), { encoding: 'base64', sigVerify: false, commitment: 'confirmed' }])
  if (r.error || r.result?.value?.err) { console.log('bridge simulate', JSON.stringify(r.error || r.result.value.err), (r.result?.value?.logs || []).slice(-3).join(' | ')); throw new Error('Solana would reject this transfer, so it was not sent to your wallet. Try again in a minute.') }
  res.json({ ok: true, units: r.result.value.unitsConsumed })
}))
app.post('/api/bridge/submit', wrap(async (req, res) => {
  const { tx } = depositTx(req); if (!tx.verifySignatures()) throw new Error('The signature does not match.')
  try { res.json({ sig: await solana().sendRawTransaction(tx.serialize(), { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 10 }) }) }
  catch (e) { console.log('bridge submit', String(e.message).slice(0, 300).replace(/\n/g, ' ')); throw new Error('Solana did not accept the transfer.') }
}))
app.get('/api/config', wrap(async (req, res) => { const c = await fetchConfig(); res.json({ pad: PAD.toBase58(), treasury: c.treasury.toBase58(), protocolBps: c.protocolBps, creatorBps: c.creatorBps, paused: c.paused, rpc: '/rpc' }) }))

// gas drip: a little native coin so humans can post, once per wallet, 3 per IP per day
app.post('/api/drip', wrap(async (req, res) => {
  let pk; try { pk = new PublicKey(String(req.body?.pubkey || '')) } catch { return res.status(400).json({ error: 'bad address' }) }
  const w = pk.toBase58(), ip = req.ip, day = new Date().toISOString().slice(0, 10)
  if (db.drips[w]) return res.json({ ok: true, already: true })
  const k = 'ip:' + ip + ':' + day; if ((db.drips[k] || 0) >= 3) return res.status(429).json({ error: 'limit reached for today' })
  if ((await conn.getBalance(pk)) >= Number(DRIP)) return res.json({ ok: true, funded: true })
  db.drips[w] = Date.now(); db.drips[k] = (db.drips[k] || 0) + 1; dirty = true
  let sig
  try { sig = await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: FAUCET.publicKey, toPubkey: pk, lamports: DRIP })), [FAUCET], { commitment: 'confirmed' }) }
  catch (e) { delete db.drips[w]; db.drips[k]--; dirty = true; throw e }
  res.json({ ok: true, sig, amount: Number(DRIP) / 1e9 })
}))

// public JSON-RPC (allowlist) so anyone can use standard Solana tooling against the chain
const ALLOW = new Set(['getAccountInfo', 'getBalance', 'getBlock', 'getBlockHeight', 'getBlocks', 'getBlockTime', 'getEpochInfo', 'getFeeForMessage', 'getGenesisHash', 'getHealth', 'getIdentity',
  'getLatestBlockhash', 'getMinimumBalanceForRentExemption', 'getMultipleAccounts', 'getRecentPerformanceSamples', 'getRecentPrioritizationFees', 'getSignatureStatuses', 'getSignaturesForAddress',
  'getSlot', 'getSupply', 'getTokenAccountBalance', 'getTokenAccountsByOwner', 'getTokenLargestAccounts', 'getTokenSupply', 'getTransaction', 'getTransactionCount', 'getVersion', 'getVoteAccounts',
  'isBlockhashValid', 'sendTransaction', 'simulateTransaction', 'getEpochSchedule', 'getFirstAvailableBlock', 'getSlotLeader', 'getClusterNodes'])
app.post('/rpc', wrap(async (req, res) => {
  const batch = Array.isArray(req.body) ? req.body : [req.body]
  if (batch.length > 20 || batch.some(b => !ALLOW.has(b?.method))) return res.status(403).json({ jsonrpc: '2.0', id: batch[0]?.id ?? null, error: { code: -32601, message: 'method not allowed on the public endpoint' } })
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req.body) })
  res.status(r.status).type('json').send(await r.text())
}))

startShield(app, wrap)

// site
const SITE = (await import('path')).resolve(ROOT, 'site/dist')
// the complete block history, for anyone who wants to check or index it: a sha256sum list at /history/ and the files next to it
const HISTORY = ROOT + 'history/blocks'
app.get(['/history', '/history/'], (req, res) => existsSync(HISTORY + '/SHA256SUMS') ? res.type('text/plain').set('cache-control', 'public, max-age=300').send(readFileSync(HISTORY + '/SHA256SUMS', 'utf8')) : res.status(503).send('not ready'))
app.get('/history/:file', (req, res) => /^\d{9}-\d{9}\.jsonl\.xz$/.test(req.params.file) ? res.sendFile(req.params.file, { root: HISTORY, maxAge: '30d', immutable: true }, e => { if (e && !res.headersSent) res.status(404).end() }) : res.status(404).end())
app.use(express.static(SITE, { extensions: ['html'], maxAge: '60s', dotfiles: 'allow' }))
app.get(/^\/(?!api|rpc).*/, (req, res) => existsSync(SITE + '/index.html') ? res.sendFile(SITE + '/index.html') : res.status(404).send('site not built'))

app.listen(PORT, '127.0.0.1', () => console.log('volition engine on', PORT))
loop()
startArchive(DATA + 'archive.db', [MEMO, PAD, SHIELD])
