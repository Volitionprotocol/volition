// Shielded payments client. The same file runs in the browser, in agents and in tests.
// Keys, proofs, decryption and the receiver lookup stay on the caller's side. The relay gets a finished proof and
// encrypted notes; like any server it sees the caller's network address and the time.
import { PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram } from '@solana/web3.js'
import { poseidon1 } from 'poseidon-lite/poseidon1'
import { poseidon2 } from 'poseidon-lite/poseidon2'
import { poseidon3 } from 'poseidon-lite/poseidon3'
import { poseidon4 } from 'poseidon-lite/poseidon4'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { x25519, ed25519 } from '@noble/curves/ed25519.js'
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes } from '@noble/hashes/utils.js'

export const SHIELD = new PublicKey('GNbZSTXnwEKDknLhrRENN4rWHy4egcoBW6yLVPu1RGCF')
export const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n
export const LEVELS = 24, DATA_LEN = 3568, NOTE_LEN = 1784, HEAD = 208, ADDR_LEN = 1312, MEMO_MAX = 510, SEND_MEMO_MAX = 460
// what the relay is paid per transfer. Fixed here, never asked from a server: a server that names its own price could
// take the change, or mark people by giving each a different fee
export const RELAY_FEE = 50_000_000n
const FILES = { '/shield/shield.wasm': '1bd2415c70fc7b040cf9ffeaf86ee6c9f6752a1e5013e49ff1015cdd0bf6adf9', '/shield/shield.zkey': '5d171f9645cd1cad6dd378fd358d89616e85da9075abfa90354ab5ab378effe9' }
const utf = new TextEncoder(), untf = new TextDecoder()

// ---------- bytes ----------
export const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length } return o }
export const toBig = b => { let n = 0n; for (const x of b) n = (n << 8n) | BigInt(x); return n }
export const be32 = n => { const o = new Uint8Array(32); for (let i = 31; i >= 0; i--) { o[i] = Number(n & 255n); n >>= 8n } return o }
const le = (v, n) => { const o = new Uint8Array(n); v = BigInt.asUintN(n * 8, BigInt(v)); for (let i = 0; i < n; i++) { o[i] = Number(v & 255n); v >>= 8n } return o }
const unle = b => toBig(Uint8Array.from(b).reverse())
export const hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
export const unhex = s => Uint8Array.from(s.match(/../g) || [], x => parseInt(x, 16))
export const b64 = b => { let s = ''; for (let i = 0; i < b.length; i += 4096) s += String.fromCharCode(...b.subarray(i, i + 4096)); return btoa(s) }
export const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0))
const sum = a => a.reduce((n, x) => n + x.amount, 0n)
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
const field = b => toBig(b) % R // b is 64 random bytes, so the bias is nil
const pda = (...s) => PublicKey.findProgramAddressSync(s.map(x => typeof x === 'string' ? utf.encode(x) : x), SHIELD)[0]
const disc = n => sha256(utf.encode('global:' + n)).slice(0, 8)

// ---------- keys ----------
// All private keys come from the wallet's 32-byte seed through HKDF. A quantum computer that breaks the wallet's
// public key recovers its signing scalar, not this seed, so the keys below stay secret.
export function keysOf(secretKey) {
  const d = (info, n) => hkdf(sha256, secretKey.slice(0, 32), utf.encode('shield-keys-v1'), utf.encode(info), n)
  const sk = field(d('spend', 64))
  const k = { sk, ...viewOf({ ak: poseidon1([sk]), nk: field(d('view', 64)), x: d('x25519', 32), m: d('ml-kem-768', 64) }) }
  return { ...k, address: cat(k.body, ed25519.sign(addrText(secretKey.slice(32, 64), k.body), secretKey.slice(0, 32))) }
}
function viewOf({ ak, nk, x, m }) {
  const kem = ml_kem768.keygen(m), xPub = x25519.getPublicKey(x), pk = poseidon2([ak, nk]), body = cat(be32(pk), xPub, kem.publicKey)
  return { ak, nk, x, m, kem, xPub, pk, body }
}
// The view key shows what came in, what went out and to whom, and cannot spend. (An owner running modified software could still hide change from it.)
export const exportView = k => 'view1' + b64(cat(be32(k.ak), be32(k.nk), k.x, k.m)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
export function importView(s) {
  s = s.trim(); if (!s.startsWith('view1')) throw new Error('not a view key')
  const b = unb64(s.slice(5).replace(/-/g, '+').replace(/_/g, '/')); if (b.length !== 160) throw new Error('not a view key')
  return viewOf({ ak: toBig(b.slice(0, 32)), nk: toBig(b.slice(32, 64)), x: b.slice(64, 96), m: b.slice(96) })
}
const verify = (sig, msg, pub) => { try { return ed25519.verify(sig, msg, pub, { zip215: false }) } catch { return false } } // strict: no small-order keys
const addrText = (wallet, body) => cat(utf.encode('shield-address-v1:'), SHIELD.toBytes(), wallet, body)
export function parseAddress(wallet, b) {
  const body = b.slice(0, 1248); if (b.length !== ADDR_LEN || !verify(b.slice(1248), addrText(wallet.toBytes(), body), wallet.toBytes())) throw new Error('that private address is not signed by its wallet')
  const pk = toBig(b.slice(0, 32)); if (pk >= R) throw new Error('bad private address')
  return { pk, xPub: b.slice(32, 64), kemPub: b.slice(64, 1248), body, wallet: wallet.toBase58() }
}
export async function addressOf(conn, wallet) {
  wallet = new PublicKey(wallet); const a = await conn.getAccountInfo(pda('addr', wallet.toBytes()), 'confirmed'); if (!a) return null
  try { return parseAddress(wallet, Uint8Array.from(a.data).slice(40)) } catch { return null }
}

// ---------- notes ----------
export const commit = (amount, pk, blind) => poseidon4([1n, amount, pk, blind])
export const nullifier = (nk, cm, index) => poseidon3([nk, cm, BigInt(index)])
const noteKey = (ss1, ss2, eph, ct, xPub) => hkdf(sha256, cat(ss1, ss2), cat(eph, xPub, sha256(ct)), utf.encode('shield-note-v1'), 32)
// binds the note, the exact receiver and the message, so a signature cannot be moved onto another message or person
const signText = (cm, body, memo) => cat(utf.encode('shield-note-from-v1:'), SHIELD.toBytes(), be32(cm), sha256(body), sha256(memo))

// Encrypted twice over: the key needs both X25519 and ML-KEM-768 to be broken.
export function encryptNote(n, to, signer) {
  const memo = utf.encode(n.memo || ''); if (memo.length > MEMO_MAX) throw new Error('message too long')
  const plain = new Uint8Array(NOTE_LEN - 32 - 1088 - 16), cm = commit(n.amount, to.pk, n.blind)
  plain.set(le(n.amount, 8)); plain.set(be32(n.blind), 8); plain.set(le(memo.length, 2), 40); plain.set(memo, 42)
  if (signer) { plain.set(signer.publicKey.toBytes(), 552); plain.set(ed25519.sign(signText(cm, to.body, memo), signer.secretKey.slice(0, 32)), 584) }
  return sealRaw(plain, cm, to)
}
export function sealRaw(plain, cm, to) {
  const e = randomBytes(32), eph = x25519.getPublicKey(e), { cipherText, sharedSecret } = ml_kem768.encapsulate(to.kemPub)
  const key = noteKey(x25519.getSharedSecret(e, to.xPub), sharedSecret, eph, cipherText, to.xPub)
  return cat(eph, cipherText, chacha20poly1305(key, new Uint8Array(12), be32(cm)).encrypt(plain)) // one key, one message
}
export function openRaw(k, cm, d) {
  const eph = d.slice(0, 32), ct = d.slice(32, 1120)
  const key = noteKey(x25519.getSharedSecret(k.x, eph), ml_kem768.decapsulate(ct, k.kem.secretKey), eph, ct, k.xPub)
  return chacha20poly1305(key, new Uint8Array(12), be32(cm)).decrypt(d.slice(1120))
}
export function decryptNote(k, cm, d) {
  try {
    const p = openRaw(k, cm, d)
    const amount = unle(p.slice(0, 8)), blind = toBig(p.slice(8, 40)), memo = p.slice(42, 42 + Math.min(Number(unle(p.slice(40, 42))), MEMO_MAX))
    if (commit(amount, k.pk, blind) !== cm) return null // the sender lied about the amount: not money
    let from = null
    const f = p.slice(552, 584)
    if (f.some(x => x) && verify(p.slice(584, 648), signText(cm, k.body, memo), f)) from = new PublicKey(f).toBase58()
    return { amount, blind, memo: untf.decode(memo), from }
  } catch { return null }
}

// ---------- tree ----------
const ZEROS = [0n]; for (let i = 0; i < LEVELS; i++) ZEROS.push(poseidon2([ZEROS[i], ZEROS[i]]))
export class Tree {
  constructor() { this.l = Array.from({ length: LEVELS + 1 }, () => []) }
  push(...leaves) { this.add(leaves) }
  add(leaves) { // about one hash per leaf when many come at once
    if (!leaves.length) return
    let a = this.l[0].length, b = a + leaves.length - 1; for (const x of leaves) this.l[0].push(x)
    for (let d = 0; d < LEVELS; d++) { a >>= 1; b >>= 1; for (let p = a; p <= b; p++) this.l[d + 1][p] = poseidon2([this.l[d][p * 2], this.l[d][p * 2 + 1] ?? ZEROS[d]]) }
  }
  get size() { return this.l[0].length }
  get root() { return this.l[LEVELS][0] ?? ZEROS[LEVELS] }
  path(i) { const o = []; for (let d = 0; d < LEVELS; d++) { o.push(this.l[d][i ^ 1] ?? ZEROS[d]); i >>= 1 } return o }
}

// ---------- wallet: follows the pool and keeps what belongs to these keys ----------
// source(from) -> [{ index, nf:[hex,hex], cm:[hex,hex], ext, fee, slot, data: base64 }], oldest first
export class Shielded {
  constructor(keys, source) { this.k = keys; this.source = source; this.reset() }
  reset() { this.tree = new Tree(); this.notes = []; this.spent = new Set(); this.history = [] } // spent: only our own nullifiers
  async sync() {
    if (this.busy) return this.busy
    return this.busy = this._sync().finally(() => { this.busy = null })
  }
  async _sync() {
    for (;;) {
      const list = await this.source(this.tree.size); if (!list.length) return this
      // work on copies and commit the page as a whole: a broken page must change nothing, or a retry would count notes twice
      const leaves = [], notes = [...this.notes], spent = new Set(this.spent), history = []; let at = this.tree.size
      const h32 = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)
      for (const t of list) {
        if (t.index !== at || t.nf?.length !== 2 || t.cm?.length !== 2 || ![...t.nf, ...t.cm].every(h32)) throw new Error('the note list is broken'); at += 2
        const data = unb64(t.data), cms = t.cm.map(x => toBig(unhex(x))), mine = []
        const spentHere = notes.filter(n => t.nf.includes(n.nf)); for (const n of spentHere) spent.add(n.nf); if (data.length !== DATA_LEN) throw new Error('the note list is broken')
        cms.forEach((cm, i) => {
          const n = decryptNote(this.k, cm, data.subarray(i * NOTE_LEN, (i + 1) * NOTE_LEN)); if (!n) return
          const index = t.index + i, note = { ...n, cm, index, slot: t.slot, nf: hex(be32(nullifier(this.k.nk, cm, index))) }
          mine.push(note); if (n.amount > 0n) notes.push(note)
        })
        leaves.push(...cms)
        // our own change note carries a copy of what we sent and to whom (see send)
        const own = spentHere.length ? mine.find(n => n.memo[0] === '\x01') : null, [to, sent] = own ? [own.memo.slice(1, own.memo.indexOf('\n')), own.memo.slice(own.memo.indexOf('\n') + 1)] : [null, null]
        const out = sum(spentHere), row = { index: t.index, slot: t.slot, ext: BigInt(t.ext), fee: BigInt(t.fee), to: null, from: null, memo: '' }
        if (spentHere.length) history.push({ ...row, delta: sum(mine) - out, kind: row.ext < 0n ? 'out' : 'sent', to, memo: sent || '' })
        // one line per note, so a name never ends up next to somebody else's message
        else for (const n of mine) if (n.amount > 0n || n.memo) history.push({ ...row, index: n.index, delta: n.amount, kind: row.ext > 0n ? 'in' : 'received', memo: n.memo.replace(/^\x01/, ''), from: n.from })
      }
      this.tree.add(leaves); this.notes = notes; this.spent = spent; for (const h of history) this.history.push(h)
    }
  }
  leafBytes() { const l = this.tree.l[0], o = new Uint8Array(l.length * 32); l.forEach((x, i) => o.set(be32(x), i * 32)); return o }
  // what a browser may keep between visits, so it only reads what is new
  dump() { const big = (k, v) => typeof v === 'bigint' ? '#' + v : v; return JSON.stringify({ v: 1, leaves: b64(this.leafBytes()), notes: this.notes, spent: [...this.spent], history: this.history }, big) }
  load(s) {
    try { const o = JSON.parse(s, (k, v) => typeof v === 'string' && /^#-?\d+$/.test(v) && !['memo', 'to', 'from'].includes(k) ? BigInt(v.slice(1)) : v), b = unb64(o.leaves); if (o.v !== 1) return
      this.reset(); this.tree.add(Array.from({ length: b.length / 32 }, (_, i) => toBig(b.subarray(i * 32, i * 32 + 32)))); this.notes = o.notes; this.spent = new Set(o.spent); this.history = o.history } catch { this.reset() }
  }
  get unspent() { return this.notes.filter(n => !this.spent.has(n.nf)).sort((a, b) => a.amount < b.amount ? 1 : -1) }
  get balance() { return this.unspent.reduce((a, n) => a + n.amount, 0n) }
}

// ---------- proving ----------
const extHash = (recipient, submitter, ext, fee, data) => { const h = sha256(cat(utf.encode('shield-v1'), SHIELD.toBytes(), recipient.toBytes(), submitter.toBytes(), le(ext, 8), le(fee, 8), sha256(data))); h[0] = 0; return h }
const rnd = () => field(randomBytes(64))
const P = 21888242871839275222246405745257275088696311157297823662689037894645226208583n
// prover(input) -> snarkjs groth16 proof object
export async function build({ full, keys, wallet, inputs = [], outputs = [], ext = 0n, fee = 0n, recipient, submitter, prover }) {
  if (inputs.length > 2 || outputs.length > 2) throw new Error('two notes in, two out')
  const root = wallet.tree.root
  if (sum(inputs) + ext - (ext > 0n ? 0n : fee) !== sum(outputs)) throw new Error('amounts do not add up')
  const ins = [...inputs], outs = [...outputs]
  while (ins.length < 2) ins.push({ amount: 0n, blind: rnd(), index: 0, pad: true })
  while (outs.length < 2) outs.push({ amount: 0n, to: keys }) // padding looks exactly like a real note
  if (randomBytes(1)[0] & 1) outs.reverse()
  for (const o of outs) { o.blind = rnd(); o.to = { pk: o.to.pk, xPub: o.to.xPub, kemPub: o.to.kemPub || o.to.kem.publicKey, body: o.to.body }; o.cm = commit(o.amount, o.to.pk, o.blind) }
  if (full && sum(outs)) throw new Error('the pool is full: take out whole notes only')
  const data = full ? new Uint8Array(DATA_LEN) : cat(...outs.map(o => encryptNote(o, o.to, o.signer))) // see `full` in the program
  const nf = ins.map(n => nullifier(keys.nk, n.pad ? commit(0n, keys.pk, n.blind) : n.cm, n.index))
  const pub = ext > 0n ? ext : (R - (-ext + fee)) % R, eh = extHash(recipient, submitter, ext, ext > 0n ? 0n : fee, data)
  const input = { root, publicAmount: pub, extHash: toBig(eh), nf, cm: outs.map(o => o.cm), inAmount: ins.map(n => n.amount), inBlind: ins.map(n => n.blind), inIndex: ins.map(n => n.index),
    inPath: ins.map(n => n.pad ? Array(LEVELS).fill(0n) : wallet.tree.path(n.index)), sk: [keys.sk, keys.sk], nk: [keys.nk, keys.nk], outAmount: outs.map(o => o.amount), outPk: outs.map(o => o.to.pk), outBlind: outs.map(o => o.blind) }
  const p = await prover(input), b = s => be32(BigInt(s))
  const proof = cat(b(p.pi_a[0]), be32((P - BigInt(p.pi_a[1])) % P), b(p.pi_b[0][1]), b(p.pi_b[0][0]), b(p.pi_b[1][1]), b(p.pi_b[1][0]), b(p.pi_c[0]), b(p.pi_c[1]))
  return { proof, root: be32(root), nf: nf.map(be32), cm: outs.map(o => be32(o.cm)), ext, fee: ext > 0n ? 0n : fee, recipient, data }
}

// the seven public numbers and the proof in snarkjs form, so a relay can check a transfer before paying for it
export const publicOf = (t, submitter) => [toBig(t.root), t.ext > 0n ? t.ext : (R - (t.fee - t.ext)) % R, toBig(extHash(t.recipient, submitter, t.ext, t.fee, t.data)), ...t.nf.map(toBig), ...t.cm.map(toBig)].map(String)
export function snarkProof(b) {
  const n = i => toBig(b.slice(i * 32, i * 32 + 32)), s = String
  return { protocol: 'groth16', curve: 'bn128', pi_a: [s(n(0)), s((P - n(1)) % P), '1'], pi_b: [[s(n(3)), s(n(2))], [s(n(5)), s(n(4))], ['1', '0']], pi_c: [s(n(6)), s(n(7)), '1'] }
}

// ---------- instructions ----------
const meta = (pubkey, w = 0, s = 0) => ({ pubkey, isWritable: !!w, isSigner: !!s }), SYS = SystemProgram.programId
const ix = (name, keys, ...data) => new TransactionInstruction({ programId: SHIELD, keys, data: Buffer.from(cat(disc(name), ...data)) })
const vec = b => cat(le(b.length, 4), b)
export const statePda = () => pda('state'), vaultPda = () => pda('vault'), nfPda = nf => pda('nf', nf), notesPda = (payer, nf0) => pda('note', payer.toBytes(), nf0)
export function addressTxs(wallet, address) {
  const keys = [meta(wallet, 1, 1), meta(pda('addr', wallet.toBytes()), 1), meta(SYS)], out = []
  for (let o = 0; o < address.length; o += 900) out.push([ix('set_address', keys, le(o, 2), vec(address.slice(o, o + 900)))])
  return out
}
// open first, then the writes in any order, then transact
export function noteTxs(payer, t) {
  const notes = notesPda(payer, t.nf[0]), open = [ix('open_notes', [meta(payer, 1, 1), meta(notes, 1), meta(SYS)], t.nf[0], vec(t.data.slice(0, 900)))], writes = []
  for (let o = 900; o < t.data.length; o += 960) writes.push([ix('write_notes', [meta(payer, 1, 1), meta(notes, 1)], le(o, 2), vec(t.data.slice(o, o + 960)))])
  return { notes, open, writes }
}
export const dropIx = (payer, notes) => ix('drop_notes', [meta(payer, 1, 1), meta(notes, 1)])
export const transactIxs = (payer, treasury, t) => [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
  ix('transact', [meta(payer, 1, 1), meta(statePda(), 1), meta(vaultPda(), 1), meta(notesPda(payer, t.nf[0]), 1), meta(nfPda(t.nf[0]), 1), meta(nfPda(t.nf[1]), 1), meta(t.recipient, 1), meta(treasury, 1), meta(SYS)],
    t.proof, t.root, ...t.nf, ...t.cm, le(t.ext, 8), le(t.fee, 8))]
export const initIx = (admin, treasury, bps, cap) => ix('init', [meta(admin, 1, 1), meta(statePda(), 1), meta(vaultPda(), 1), meta(treasury, 1), meta(SYS)], le(bps, 2), le(cap, 8))
export const configIx = (admin, treasury, bps, cap, paused, newAdmin) => ix('set_config', [meta(admin, 0, 1), meta(statePda(), 1), meta(treasury, 1)], le(bps, 2), le(cap, 8), le(paused ? 1 : 0, 1), newAdmin.toBytes())

export const acceptAdminIx = admin => ix('accept_admin', [meta(admin, 0, 1), meta(statePda(), 1)])

// ---------- reading accounts ----------
export function parseState(d) {
  d = Uint8Array.from(d); const u = i => unle(d.slice(104 + i * 8, 112 + i * 8))
  return { admin: new PublicKey(d.slice(8, 40)), treasury: new PublicKey(d.slice(40, 72)), shielded: u(0), cap: u(1), feeBps: Number(u(2)), paused: u(3) !== 0n, next: Number(u(5)), totalIn: u(7), totalOut: u(8), roots: Array.from({ length: 256 }, (_, i) => hex(d.slice(1712 + i * 32, 1744 + i * 32))) }
}
export function parseNotes(d) { // null unless it is a used notes account
  d = Uint8Array.from(d); if (d.length !== HEAD + DATA_LEN || untf.decode(d.slice(0, 8)) !== 'shnotes1' || d[200] !== 1) return null
  return { index: Number(unle(d.slice(40, 48))), slot: Number(unle(d.slice(48, 56))), nf: [hex(d.slice(56, 88)), hex(d.slice(88, 120))], cm: [hex(d.slice(120, 152)), hex(d.slice(152, 184))],
    ext: String(BigInt.asIntN(64, unle(d.slice(184, 192)))), fee: String(unle(d.slice(192, 200))), data: b64(d.slice(HEAD)) }
}

// ---------- sending ----------
export async function sendTx(conn, kp, ixs) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed')
  const tx = new Transaction({ feePayer: kp.publicKey, blockhash, lastValidBlockHeight }).add(...ixs); tx.sign(kp)
  const sig = await conn.sendRawTransaction(tx.serialize())
  for (let i = 0; i < 100; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0]
    if (st?.err) throw Object.assign(new Error('failed on-chain: ' + JSON.stringify(st.err)), { sig })
    if (st && st.confirmationStatus !== 'processed') return sig
    if (i % 8 === 7 && await conn.getBlockHeight('confirmed') > lastValidBlockHeight) throw new Error('expired, try again')
    await new Promise(r => setTimeout(r, 400))
  }
  throw new Error('not confirmed: ' + sig)
}
// upload the notes and run the transfer, paid by kp
export async function submit(conn, kp, treasury, t, log = () => {}) {
  const x = noteTxs(kp.publicKey, t)
  await sendTx(conn, kp, x.open)
  try { await Promise.all(x.writes.map(w => sendTx(conn, kp, w))); return await sendTx(conn, kp, transactIxs(kp.publicKey, treasury, t)) }
  catch (e) { await sendTx(conn, kp, [dropIx(kp.publicKey, x.notes)]).catch(y => log('drop failed ' + y.message)); throw e }
}
export const wire = t => ({ proof: hex(t.proof), root: hex(t.root), nf: t.nf.map(hex), cm: t.cm.map(hex), ext: String(t.ext), fee: String(t.fee), recipient: t.recipient.toBase58(), data: b64(t.data) })

// ---------- the simple API: register, shield, send, unshield ----------
export class Private {
  // api: base url of the site. prover: input -> proof. store: { load(), save(text) }, optional
  // view: a view key from importView instead of a keypair, to look without being able to spend
  constructor({ api = '', conn, keypair, view, prover, store, direct }) {
    this.api = api; this.conn = conn; this.kp = keypair; this.prover = prover; this.store = store; this.keys = view || keysOf(keypair.secretKey); this.book = new Map(); this.direct = direct; this.pays = []
    this.w = new Shielded(this.keys, from => direct ? this.chainNotes(from) : this.get('/api/shield/notes?from=' + from).then(d => d.notes))
    try { const s = JSON.parse(store?.load() || 'null'); if (s) { this.w.load(s.w); this.anchor = s.anchor; this.pays = s.pays || [] } } catch {}
  }
  // for programs outside the site: loads the proving files once from the site and proves locally
  // rpc: your own node (or any you trust), so the site cannot make up balances. direct: read the pool from that node
  // instead of the site; together with { self: true } you can leave without our servers
  static async open(site, keypair, { rpc, direct = false, store } = {}) {
    site = site.replace(/\/$/, '')
    const [snarkjs, web3] = await Promise.all([import('snarkjs'), import('@solana/web3.js')])
    const f = async p => { const r = await fetch(site + p); if (!r.ok) throw new Error('could not load ' + p); const b = new Uint8Array(await r.arrayBuffer()); if (hex(sha256(b)) !== FILES[p]) throw new Error(p + ' is not the file this SDK was made for'); return b }
    const [wasm, zkey] = await Promise.all(Object.keys(FILES).map(f))
    return new Private({ api: site, direct, store, conn: new web3.Connection(rpc || site + '/rpc', { commitment: 'confirmed', wsEndpoint: 'wss://invalid.localhost' }), keypair, prover: async i => (await snarkjs.groth16.fullProve(i, wasm, zkey, undefined, undefined, { singleThread: true })).proof })
  }
  async get(p) { const r = await (await fetch(this.api + p)).json(); if (r.error) throw new Error(r.error); return r }
  info() { return this.get('/api/shield/info') }
  async chainState() { const a = await this.conn.getAccountInfo(statePda(), 'confirmed'); if (!a) throw new Error('private payments are not open yet'); return parseState(a.data) }
  async chainNotes(from) { return (await this.conn.getProgramAccounts(SHIELD, { commitment: 'confirmed', filters: [{ dataSize: HEAD + DATA_LEN }] })).map(a => parseNotes(a.account.data)).filter(n => n && n.index >= from).sort((a, b) => a.index - b.index) }
  keep() { try { this.store?.save(JSON.stringify({ w: this.w.dump(), anchor: this.anchor && { nf: this.anchor.nf }, pays: this.pays })) } catch {} }
  reread() { this.w.reset(); this.verified = -1; this.bal = 0n; return this.sync() }
  // follow the pool, then check the list of notes against the chain's own root. That catches a broken or made-up list as long as
  // `conn` is honest; with the site's own RPC you trust the site for both
  sync() { return this.syncing ||= this._sync().finally(() => { this.syncing = null }) }
  async _sync() {
    const n = this.w.tree.size; await this.w.sync(); if (n === this.w.tree.size && this.verified === n) return this
    const root = hex(be32(this.w.tree.root))
    if (!(await this.chainState()).roots.includes(root)) { this.w.reset(); this.verified = -1; this.bal = 0n; this.keep(); throw new Error('the private pool data does not match the chain, reading it again') }
    this.verified = this.w.tree.size; this.bal = this.w.balance; this.keep(); return this
  }
  get balance() { return this.bal ?? 0n } // only ever a balance the chain confirmed

  // Everybody downloads the whole list of private addresses and looks up the receiver at home: asking for one would tell the server who gets paid.
  async addresses() {
    for (;;) {
      const d = await this.get('/api/shield/addresses?after=' + (this.bookAt || 0)); if (this.bookId !== d.id) { const first = !this.bookAt; this.bookId = d.id; this.book.clear(); this.bookAt = 0; if (!first) continue }
      for (const [w, a, n] of d.list) { this.book.set(w, a); this.bookAt = n } if (!d.more) return this.book
    }
  }
  async lookup(wallet) { wallet = new PublicKey(wallet); if (this.direct) return addressOf(this.conn, wallet); const d = (await this.addresses()).get(wallet.toBase58()); try { return d ? parseAddress(wallet, unb64(d)) : null } catch { return null } }
  async registered() { const a = await addressOf(this.conn, this.kp.publicKey); return !!a && a.pk === this.keys.pk }
  async register() { if (await this.registered()) return; for (const t of addressTxs(this.kp.publicKey, this.keys.address)) await sendTx(this.conn, this.kp, t) }

  async shield(amount, memo = '') {
    const [st] = await Promise.all([this.chainState(), this.sync()])
    const t = await build({ keys: this.keys, wallet: this.w, outputs: [{ amount, to: this.keys, memo }], ext: amount, recipient: this.kp.publicKey, submitter: this.kp.publicKey, prover: this.prover })
    const sig = await submit(this.conn, this.kp, st.treasury, t); await this.seen(t); return sig
  }
  // wait until our own verified copy of the pool includes this transfer
  async seen(t) {
    const cm = toBig(t.cm[0]); for (let n = 0; n < 40; n++) { await this.sync().catch(() => {}); if (this.w.tree.l[0].includes(cm)) return; await new Promise(z => setTimeout(z, 700)) }
    throw new Error('not confirmed yet. Check your history before you try again')
  }
  // self: submit with our own wallet instead of the relay. Works when the relay is down, and shows our wallet on-chain
  async transfer({ inputs, self, payment, ...o }) {
    const st = await this.chainState(), submitter = self ? this.kp.publicKey : new PublicKey((await this.info()).relayer), fee = self ? 0n : RELAY_FEE, full = st.next + 2 > 1 << LEVELS
    if (full && !(o.ext < 0n)) throw new Error('the pool is full, coins can only be taken out')
    const t = await build({ full, keys: this.keys, wallet: this.w, inputs, fee, submitter, recipient: submitter, prover: this.prover, ...o })
    this.anchor ||= { nf: inputs[0].nf } // until this is settled every new try spends the same note, so two tries can never both go through
    if (payment) this.pays.push(hex(t.cm[0])); this.keep()
    let sig
    if (self) sig = await submit(this.conn, this.kp, st.treasury, t)
    else { const r = await (await fetch(this.api + '/api/shield/relay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(wire(t)) })).json(); if (r.error) throw new Error(r.error); sig = r.sig }
    if (full) for (const n of inputs) this.w.spent.add(n.nf); else await this.seen(t)
    this.settle(); this.bal = this.w.balance; return sig
  }
  settle() { this.anchor = null; this.pays = []; this.keep() }
  // two notes at most per transfer, so many small ones are merged first
  async pick(amount, self) {
    const fee = self ? 0n : RELAY_FEE
    await this.sync()
    if (this.anchor && this.w.spent.has(this.anchor.nf)) { // an earlier try that looked failed is settled: did it pay, or was the note used for something else?
      const paid = this.pays.some(x => this.w.tree.l[0].includes(toBig(unhex(x)))); this.settle(); if (paid) throw new Error('your last payment did go through after all. Nothing new was sent')
    }
    if (this.anchor && !this.w.notes.some(n => n.nf === this.anchor.nf)) throw new Error('an earlier payment is still open and its note is missing from the list. Try again in a minute')
    const total = this.w.unspent, can = total.some((_, i) => sum(total.slice(0, i + 1)) >= amount + fee * BigInt(Math.max(1, i)))
    if (amount <= 0n || !can) throw new Error('not enough private balance')
    for (;;) {
      await this.sync(); const u = this.w.unspent, a = this.anchor && u.find(n => n.nf === this.anchor.nf), need = amount + fee, small = [...u].reverse()
      if (a) { if (a.amount >= need) return [a]; const b = small.find(n => n !== a && n.amount + a.amount >= need); if (b) return [a, b] }
      else { const one = small.find(n => n.amount >= need); if (one) return [one]; if (u.length > 1 && u[0].amount + u[1].amount >= need) return u.slice(0, 2) }
      const two = a ? [a, u.find(n => n !== a)] : u.slice(0, 2); if (!two[1] || sum(two) <= fee) throw new Error('not enough private balance')
      await this.transfer({ inputs: two, self, outputs: [{ amount: sum(two) - fee, to: this.keys }] })
    }
  }
  // to: a normal wallet address whose owner turned private payments on. signed: show the receiver it was you (they could show others)
  async send(to, amount, memo = '', { signed = true, self = false } = {}) {
    if (utf.encode(memo).length > SEND_MEMO_MAX) throw new Error('message too long')
    const dest = await this.lookup(to); if (!dest) throw new Error('that wallet has not turned on private payments')
    const inputs = await this.pick(amount, self), fee = self ? 0n : RELAY_FEE
    return this.transfer({ inputs, self, payment: true, outputs: [{ amount, to: dest, memo, signer: signed ? this.kp : null }, { amount: sum(inputs) - amount - fee, to: this.keys, memo: '\x01' + dest.wallet + '\n' + memo }] })
  }
  async unshield(to, amount, { self = false } = {}) {
    const inputs = await this.pick(amount, self), fee = self ? 0n : RELAY_FEE
    return this.transfer({ inputs, self, payment: true, ext: -amount, recipient: new PublicKey(to), outputs: [{ amount: sum(inputs) - amount - fee, to: this.keys }] })
  }
}
