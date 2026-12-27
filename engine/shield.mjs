// Private payments: follows the pool, serves its public data, and submits other people's finished proofs
// so that a sender's own wallet never shows up on-chain. It never sees keys, amounts, messages or
// receivers (wallets look receivers up in the full list, at home). It does see network addresses, and logs none.
import { PublicKey, SystemProgram } from '@solana/web3.js'
import { readFileSync, writeFileSync, renameSync, existsSync } from 'fs'
import { groth16 } from '../shield/node_modules/snarkjs/main.js'
import * as S from '../shield/client.mjs'
import { conn, loadKey } from './pad.mjs'

const DIR = new URL('.', import.meta.url).pathname
const RELAYER = loadKey(process.env.RELAYER_KEY || DIR + '../chain/keys/relayer.json')
const FEE = S.RELAY_FEE // 0.05: pays ~0.03 of permanent on-chain storage, the tx fees, and a little to the treasury
const VK = JSON.parse(readFileSync(DIR + '../shield/keys/vk.json', 'utf8'))
const FILE = process.env.SHIELD_INDEX || DIR + 'data/shield.json'
const PROGRAM = new PublicKey(S.SHIELD.toBase58())
let notes = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : [], st = null, addrs = new Map(), known = new Set(notes.flatMap(n => n.nf))
const statePda = new PublicKey(S.statePda().toBase58())

async function readState() { const a = await conn.getAccountInfo(statePda, 'confirmed'); if (a) st = S.parseState(a.data); return st }
let reading = null
const follow = () => reading ||= _follow().finally(() => { reading = null })
async function _follow() {
  if (!await readState() || st.next <= notes.length * 2) return
  // headers first, then only the records we don't have
  const heads = await conn.getProgramAccounts(PROGRAM, { commitment: 'confirmed', filters: [{ dataSize: S.HEAD + S.DATA_LEN }], dataSlice: { offset: 40, length: 161 } })
  const want = heads.map(h => ({ k: h.pubkey, i: Number(h.account.data.readBigUInt64LE(0)), done: h.account.data[160] === 1 })).filter(h => h.done && h.i >= notes.length * 2).sort((a, b) => a.i - b.i)
  for (let o = 0; o < want.length; o += 50) {
    const accs = await conn.getMultipleAccountsInfo(want.slice(o, o + 50).map(w => w.k), 'confirmed')
    for (const a of accs) { const n = a && S.parseNotes(a.data); if (!n || n.index !== notes.length * 2) throw new Error('shield index gap at ' + notes.length * 2); notes.push(n); n.nf.forEach(x => known.add(x)) }
  }
  writeFileSync(FILE + '.tmp', JSON.stringify(notes)); renameSync(FILE + '.tmp', FILE)
}
// One entry per wallet: only complete addresses, signed by that wallet. Each change gets a new number, so clients read on from the last one.
const START = String(Date.now()), refused = new Map(); let count = 0
async function directory() {
  const l = await conn.getProgramAccounts(PROGRAM, { commitment: 'confirmed', filters: [{ dataSize: 40 + S.ADDR_LEN }], dataSlice: { offset: 0, length: 40 + S.ADDR_LEN } }), day = Math.floor(Date.now() / 86400e3)
  let checked = 0
  for (const a of l) {
    const w = new PublicKey(a.account.data.subarray(8, 40)), k = w.toBase58(), b = a.account.data.toString('base64', 40), old = addrs.get(k)
    if (old?.b === b || refused.get(k) === b || (old?.day === day && old.changes >= 5)) continue
    if (++checked % 10 === 0) await new Promise(r => setImmediate(r)) // never hold up the site
    if (checked > 500) break // the rest next round
    try { S.parseAddress(w, Uint8Array.from(a.account.data.subarray(40))) } catch { refused.set(k, b); continue }
    refused.delete(k); addrs.delete(k); addrs.set(k, { b, n: ++count, day, changes: old?.day === day ? old.changes + 1 : 1 })
  }
}
export const takesPrivate = w => addrs.has(w)
export const shieldStats = () => st && { shielded: Number(st.shielded) / 1e9, transfers: notes.length }

// relay income above the working float goes to the treasury
export async function sweepRelayer(float = 1000_000_000_000n) {
  const b = BigInt(await conn.getBalance(RELAYER.publicKey)); if (!st || b < float + 5_000_000_000n) return
  console.log('relay income to treasury', Number(b - float) / 1e9, await S.sendTx(conn, RELAYER, [SystemProgram.transfer({ fromPubkey: RELAYER.publicKey, toPubkey: st.treasury, lamports: b - float })]))
}

export function startShield(app, wrap) {
  const loop = async () => { try { await follow() } catch (e) { console.log('shield', e.message) } setTimeout(loop, 1500) }
  const dir = async () => { try { await directory() } catch (e) { console.log('shield dir', e.message) } setTimeout(dir, 15000) }
  loop(); dir()
  const need = () => { if (!st) throw new Error('private payments are not open yet') }

  app.get('/api/shield/info', wrap(async (req, res) => { need(); res.json({ program: PROGRAM.toBase58(), relayer: RELAYER.publicKey.toBase58(), treasury: st.treasury.toBase58(), fee: String(FEE), feeBps: st.feeBps, paused: st.paused, cap: String(st.cap),
    shielded: String(st.shielded), totalIn: String(st.totalIn), totalOut: String(st.totalOut), transfers: notes.length, wallets: addrs.size }) }))
  // everyone downloads the same list and searches it at home, so asking for it says nothing about who you are
  app.get('/api/shield/notes', wrap(async (req, res) => { const f = Math.max(0, Math.floor(+req.query.from || 0)); if (f % 2) return res.status(400).json({ error: 'bad index' }); res.json({ notes: notes.slice(f / 2, f / 2 + 200) }) }))
  app.get('/api/shield/recent', wrap(async (req, res) => res.json({ items: notes.slice(-30).reverse().map(n => ({ index: n.index, slot: n.slot, ext: n.ext })) })))
  app.get('/api/shield/addresses', wrap(async (req, res) => {
    const after = Math.max(0, Math.floor(+req.query.after || 0)), all = [...addrs].filter(([, x]) => x.n > after), list = all.slice(0, 500) // a Map keeps insertion order = number order
    res.json({ id: START, list: list.map(([w, x]) => [w, x.b, x.n]), more: all.length > list.length })
  }))

  const busy = new Set(), hits = new Map(), failed = new Map(); let running = 0
  setInterval(() => failed.clear(), 600e3)
  setInterval(() => hits.clear(), 60e3)
  app.post('/api/shield/relay', wrap(async (req, res) => {
    need()
    const no = (c, m) => res.status(c).json({ error: m }), ip = req.ip, local = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1', b = req.body || {}
    hits.set(ip, (hits.get(ip) || 0) + 1); if (hits.get(ip) > 40 && !local) return no(429, 'too many, wait a minute')
    const h = (x, n) => typeof x === 'string' && x.length === n * 2 && /^[0-9a-f]+$/.test(x)
    if (!h(b.proof, 256) || !h(b.root, 32) || !Array.isArray(b.nf) || !Array.isArray(b.cm) || b.nf.length !== 2 || b.cm.length !== 2 || ![...b.nf, ...b.cm].every(x => h(x, 32)) || !/^(0|-\d{1,19})$/.test(b.ext) || !/^\d{1,19}$/.test(b.fee) || typeof b.data !== 'string') return no(400, 'bad request')
    const t = { proof: S.unhex(b.proof), root: S.unhex(b.root), nf: b.nf.map(S.unhex), cm: b.cm.map(S.unhex), ext: BigInt(b.ext), fee: BigInt(b.fee), data: S.unb64(b.data) }
    try { t.recipient = new PublicKey(b.recipient) } catch { return no(400, 'bad recipient') }
    if (t.data.length !== S.DATA_LEN) return no(400, 'bad notes')
    if (t.fee < FEE) return no(400, 'the fee is ' + Number(FEE) / 1e9)
    if (t.ext < -(2n ** 63n) || -t.ext + t.fee > st.shielded) return no(400, 'more than the pool holds')
    if (busy.has(b.nf[0]) || busy.has(b.nf[1]) || known.has(b.nf[0]) || known.has(b.nf[1])) return no(409, 'already spent')
    if ((failed.get(b.nf[0]) || 0) >= 2 || (failed.get('ip:' + ip) || 0) >= 6) return no(429, 'that transfer keeps failing, try again in 10 minutes')
    if (t.ext === 0n && st.next + 2 > 1 << S.LEVELS) return no(409, 'the pool is full, coins can only be taken out')
    if (t.ext === 0n && !t.recipient.equals(RELAYER.publicKey)) return no(400, 'bad recipient')
    if (running >= 8) return no(503, 'busy, try again in a few seconds')
    b.nf.forEach(x => busy.add(x)); running++
    try {
      if (!(await readState()).roots.includes(b.root)) return no(409, 'the pool moved on, try again')
      // check everything here first: a bad proof must cost us nothing on-chain
      if (!await groth16.verify(VK, S.publicOf(t, RELAYER.publicKey), S.snarkProof(t.proof))) return no(400, 'the proof does not hold')
      if ((await conn.getMultipleAccountsInfo(t.nf.map(x => new PublicKey(S.nfPda(x).toBase58())))).some(a => a && a.owner.equals(PROGRAM))) return no(409, 'already spent')
      if (t.ext < 0n) {
        const a = await conn.getAccountInfo(t.recipient)
        // a plain wallet only: anything the runtime won't let us write to would fail after we paid for the upload
        if ((a && (a.executable || !a.owner.equals(SystemProgram.programId))) || /1{8}$/.test(b.recipient) || /^Sysvar/i.test(b.recipient) || t.recipient.equals(new PublicKey(S.vaultPda().toBase58()))) return no(400, 'send it to a normal wallet address')
        if (BigInt(a?.lamports || 0) - t.ext < 890_880n) return no(400, 'a new address needs at least 0.001')
      }
      let sig
      try { sig = await S.submit(conn, RELAYER, st.treasury, t, m => console.log('shield relay', m)) }
      catch (e) { for (const k of [b.nf[0], ...(local ? [] : ['ip:' + ip])]) failed.set(k, (failed.get(k) || 0) + 1); throw e }
      await follow().catch(() => {})
      res.json({ sig })
    } finally { b.nf.forEach(x => busy.delete(x)); running-- }
  }))
}
