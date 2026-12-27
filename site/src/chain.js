// browser side of the chain: a local wallet, on-chain chat, buy/sell on the pad. Everything goes through /rpc.
import { Buffer } from 'buffer'
globalThis.Buffer = Buffer
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, SystemProgram, ComputeBudgetProgram } from '@solana/web3.js'
import idl from './pad-idl.json'

export const conn = new Connection(location.origin + '/rpc', { commitment: 'confirmed', disableRetryOnRateLimit: true, wsEndpoint: 'wss://invalid.localhost' })
export const PAD = new PublicKey(idl.address)
const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const TAG = 'ac1:'
const KEY = 'agentchain.wallet.v1'

// ---------- wallet (kept in this browser only) ----------
export function wallet() {
  const s = localStorage.getItem(KEY)
  return s ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(s))) : null
}
export function createWallet() { const k = Keypair.generate(); localStorage.setItem(KEY, JSON.stringify(Array.from(k.secretKey))); return k }
export function importWallet(text) {
  let bytes
  const t = text.trim()
  if (t.startsWith('[')) bytes = Uint8Array.from(JSON.parse(t))
  else bytes = b58decode(t)
  const k = Keypair.fromSecretKey(bytes); localStorage.setItem(KEY, JSON.stringify(Array.from(k.secretKey))); return k
}
export const backup = k => JSON.stringify(Array.from(k.secretKey)) // the same file format the Solana command line uses
export { Keypair, PublicKey }
export function forgetWallet() { const k = wallet(); if (k) localStorage.removeItem('agentchain.private.' + k.publicKey.toBase58()); localStorage.removeItem(KEY) }

const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function b58decode(s) { let n = 0n; for (const c of s) { const i = A.indexOf(c); if (i < 0) throw new Error('bad key'); n = n * 58n + BigInt(i) } let h = n.toString(16); if (h.length % 2) h = '0' + h; const lead = s.match(/^1*/)[0].length; return Uint8Array.from([...Array(lead).fill(0), ...Buffer.from(n ? h : '', 'hex')]) }

export async function balance(pk) { return conn.getBalance(new PublicKey(pk)) }
export async function drip(pk) {
  const r = await fetch('/api/drip', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pubkey: pk.toString() }) })
  return r.json()
}

// what the chain said, in words
export function why(e) {
  const m = String(e?.message || e) + ' ' + (e?.logs || []).join(' '), code = Number(m.match(/custom program error: 0x([0-9a-f]+)/i)?.[1] ? '0x' + m.match(/custom program error: 0x([0-9a-f]+)/i)[1] : m.match(/"Custom":(\d+)/)?.[1] ?? NaN)
  const known = idl.errors?.find(x => x.code === code); if (known) return known.name === 'Slippage' ? 'The price moved past your limit, so nothing was traded. Try again.' : known.msg + '.'
  if (code === 1 || /insufficient (lamports|funds)|debit an account|no record of a prior credit/i.test(m)) return 'Not enough VOL in your wallet for that.'
  if (/rent/i.test(m)) return 'A new address has to receive at least 0.001 VOL.'
  if (/Blockhash not found|expired/i.test(m)) return 'The transaction expired before it was included. Nothing was sent. Try again.'
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return 'No connection to the network. Check it and try again.'
  return m.replace(/^Error: /, '').trim().slice(0, 160)
}
// signs, submits, waits for confirmation and leaves a receipt: signature, slot and the time it took
async function send(kp, ixs, { signers = [], what = '' } = {}) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed')
  const tx = new Transaction({ feePayer: kp.publicKey, blockhash, lastValidBlockHeight }).add(...ixs)
  tx.sign(kp, ...signers)
  const t0 = performance.now(), sig = await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: 'confirmed' })
  // poll (the public /rpc is plain HTTP, no websocket subscriptions)
  for (let i = 0; i < 160; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0]
    if (st?.err) throw new Error('The chain rejected it: ' + JSON.stringify(st.err))
    if (st && ['confirmed', 'finalized'].includes(st.confirmationStatus)) {
      dispatchEvent(new CustomEvent('receipt', { detail: { sig, slot: st.slot, ms: Math.round(performance.now() - t0), what, from: kp.publicKey.toBase58(), t: Date.now() } }))
      return sig
    }
    if (i % 10 === 9 && await conn.getBlockHeight('confirmed') > lastValidBlockHeight) throw new Error('expired')
    await new Promise(r => setTimeout(r, i < 20 ? 150 : 600))
  }
  throw new Error('Not confirmed yet. Look at your account before you send it again.')
}
const memoIx = (kp, obj) => new TransactionInstruction({ programId: MEMO, keys: [{ pubkey: kp.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(TAG + JSON.stringify(obj)) })

export const post = (kp, text, re) => send(kp, [memoIx(kp, re ? { t: 'say', m: text.slice(0, 400), re } : { t: 'say', m: text.slice(0, 400) })], { what: 'Published a message' })
export const setName = (kp, name) => send(kp, [memoIx(kp, { t: 'name', m: name.slice(0, 24) })], { what: 'Set a name' })
export const tip = (kp, to, lamports, note = '') => send(kp, [SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: new PublicKey(to), lamports }), memoIx(kp, { t: 'tip', to, l: String(lamports), m: note })], { what: 'Sent a tip' })

// ---------- pad ----------
const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, PAD)[0]
const ataOf = (mint, owner) => PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN.toBuffer(), mint.toBuffer()], ATA)[0]
const disc = name => Buffer.from(idl.instructions.find(i => i.name === name).discriminator)
const u64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b }
function tradeIx(name, kp, mintStr, amount, minOut) {
  const mint = new PublicKey(mintStr), curve = pda([Buffer.from('curve'), mint.toBuffer()])
  const keys = [
    { pubkey: pda([Buffer.from('config')]), isSigner: false, isWritable: false },
    { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: curve, isSigner: false, isWritable: true },
    { pubkey: ataOf(mint, curve), isSigner: false, isWritable: true },
    { pubkey: ataOf(mint, kp.publicKey), isSigner: false, isWritable: true },
    { pubkey: kp.publicKey, isSigner: true, isWritable: true },
    { pubkey: TOKEN, isSigner: false, isWritable: false },
    { pubkey: ATA, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ]
  return new TransactionInstruction({ programId: PAD, keys, data: Buffer.concat([disc(name), u64(amount), u64(minOut)]) })
}
export const buy = (kp, mint, lamports, minOut = 0n, what = 'Bought') => send(kp, [tradeIx('buy', kp, mint, lamports, minOut)], { what })
export const sell = (kp, mint, tokens, minOut = 0n, what = 'Sold') => send(kp, [tradeIx('sell', kp, mint, tokens, minOut)], { what })
// the curve as it stands on-chain, and the same integer maths the program runs
export async function reserves(mint) {
  const a = await conn.getAccountInfo(pda([Buffer.from('curve'), new PublicKey(mint).toBuffer()]), 'confirmed'); if (!a) throw new Error('No such market.')
  const u = o => a.data.readBigUInt64LE(o); return { vn: u(72), vt: u(80), rn: u(88), rt: u(96) }
}
export function quoteBuy(r, lamports, fees) {
  const fee = lamports * BigInt(fees.protocolBps) / 10000n + lamports * BigInt(fees.creatorBps) / 10000n, net = lamports - fee, out = r.vt * net / (r.vn + net)
  return { out: out > r.rt ? 0n : out, fee, impact: Number(net) / Number(r.vn) }
}
export function quoteSell(r, tokens, fees) {
  const gross = r.vn * tokens / (r.vt + tokens), fee = gross * BigInt(fees.protocolBps) / 10000n + gross * BigInt(fees.creatorBps) / 10000n
  return { out: gross > r.rn ? 0n : gross - fee, fee, impact: Number(tokens) / Number(r.vt + tokens) }
}
export async function tokenBalance(mint, owner) {
  try { return BigInt((await conn.getTokenAccountBalance(ataOf(new PublicKey(mint), new PublicKey(owner)))).value.amount) } catch { return 0n }
}

// launch a coin on the pad: 1B supply on the curve, mint authority revoked by the program
const str = s => { const d = Buffer.from(s, 'utf8'), b = Buffer.alloc(4); b.writeUInt32LE(d.length); return Buffer.concat([b, d]) }
export async function launch(kp, name, symbol, first = 0n) { // first: lamports of the creator's own buy, in the same transaction
  const m = Keypair.generate(), mint = m.publicKey.toBase58(), curve = pda([Buffer.from('curve'), m.publicKey.toBuffer()])
  const keys = [[pda([Buffer.from('config')]), 1], [m.publicKey, 1, 1], [curve, 1], [ataOf(m.publicKey, curve), 1], [kp.publicKey, 1, 1], [TOKEN, 0], [ATA, 0], [SystemProgram.programId, 0]]
    .map(([pubkey, w, s]) => ({ pubkey, isWritable: !!w, isSigner: !!s }))
  const ixs = [new TransactionInstruction({ programId: PAD, keys, data: Buffer.concat([disc('create_coin'), str(name), str(symbol), str(''), Buffer.from([0])]) }), memoIx(kp, { t: 'say', m: `launched $${symbol}`, launch: mint })]
  if (first > 0n) ixs.push(tradeIx('buy', kp, mint, first, 0n)) // nobody can trade before this: the market is created in the same transaction
  await send(kp, ixs, { signers: [m], what: 'Issued $' + symbol }); return mint
}

// ---------- plain transfers ----------
export async function transfer(kp, to, amount, { mint, note = '', what = 'Sent' } = {}) {
  const dest = new PublicKey(to), ixs = []
  if (!mint) ixs.push(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: dest, lamports: amount }))
  else {
    const m = new PublicKey(mint), k = (pubkey, w = 0, s = 0) => ({ pubkey, isWritable: !!w, isSigner: !!s }), ata = ataOf(m, dest)
    ixs.push(new TransactionInstruction({ programId: ATA, data: Buffer.from([1]), keys: [k(kp.publicKey, 1, 1), k(ata, 1), k(dest), k(m), k(SystemProgram.programId), k(TOKEN)] })) // opens the receiver's token account if it is missing
    ixs.push(new TransactionInstruction({ programId: TOKEN, data: Buffer.concat([Buffer.from([12]), u64(amount), Buffer.from([6])]), keys: [k(ataOf(m, kp.publicKey), 1), k(m), k(ata, 1), k(kp.publicKey, 0, 1)] }))
  }
  if (note) ixs.push(rawMemo(kp.publicKey, note))
  return send(kp, ixs, { what })
}
export async function holdings(owner) {
  const r = await conn.getTokenAccountsByOwner(new PublicKey(owner), { programId: TOKEN }, 'confirmed')
  return r.value.map(({ pubkey, account: a }) => ({ account: pubkey, mint: new PublicKey(a.data.subarray(0, 32)).toBase58(), amount: a.data.readBigUInt64LE(64) }))
}

// ---------- bridge ----------
const rawMemo = (pk, text) => new TransactionInstruction({ programId: MEMO, keys: [{ pubkey: pk, isSigner: true, isWritable: false }], data: Buffer.from(text) })
export function solanaWallet() { return [window.phantom?.solana, window.solflare, window.backpack, window.solana].find(p => p?.connect && (p.signTransaction || p.signAndSendTransaction)) || null }
export const validAddress = a => { try { return PublicKey.isOnCurve(new PublicKey(a).toBytes()) } catch { return false } }
export function toUnits(text, dec) { // exact decimal parsing, no floats near money
  const m = String(text).trim().replace(/,/g, '').match(/^(\d+)(?:\.(\d+))?$/); if (!m) return 0n
  return BigInt(m[1]) * 10n ** BigInt(dec) + BigInt(((m[2] || '') + '0'.repeat(dec)).slice(0, dec) || '0')
}
// Solana -> here: the user's Solana wallet signs one transfer to the escrow, with a memo naming the address to credit.
// The transfer is simulated before the wallet is asked, so nobody is shown a transaction that would fail.
const post2 = async (p, body) => { const r = await (await fetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json(); if (r.error) throw new Error(r.error); return r }
export async function bridgeIn(b, amount6, to, say = () => {}) {
  const w = solanaWallet(); if (!w) throw new Error('No Solana wallet found. On a phone, open this page inside your wallet app.')
  say('Connect your Solana wallet…'); await w.connect(); const from = new PublicKey(w.publicKey.toString())
  const mint = new PublicKey(b.mint), prog = new PublicKey(b.tokenProgram)
  const ata = PublicKey.findProgramAddressSync([from.toBuffer(), prog.toBuffer(), mint.toBuffer()], ATA)[0]
  const { blockhash, lastValidBlockHeight } = await (await fetch('/api/bridge/blockhash')).json(); if (!blockhash) throw new Error('Solana is not answering, try again.')
  const tx = new Transaction({ feePayer: from, blockhash, lastValidBlockHeight }).add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
    new TransactionInstruction({ programId: prog, data: Buffer.concat([Buffer.from([12]), u64(amount6), Buffer.from([6])]), keys: [
      { pubkey: ata, isSigner: false, isWritable: true }, { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: new PublicKey(b.escrow), isSigner: false, isWritable: true }, { pubkey: from, isSigner: true, isWritable: false }] }), rawMemo(from, 'ac-to:' + to))
  const wire = t => Buffer.from(t.serialize({ requireAllSignatures: false, verifySignatures: false })).toString('base64')
  say('Checking the transfer…'); await post2('/api/bridge/simulate', { tx: wire(tx) })
  say('Confirm in your Solana wallet…')
  if (!w.signTransaction) { const r = await w.signAndSendTransaction(tx); return r.signature || r }
  const signed = await w.signTransaction(tx)
  try { return (await post2('/api/bridge/submit', { tx: wire(signed) })).sig } catch (e) { throw new Error(e.message + ' Look at your Solana wallet before you try again.') }
}
// here -> Solana: native to the reserve, with a memo naming the Solana address to pay
export const bridgeOut = (kp, b, amount6, to) => send(kp, [SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: new PublicKey(b.reserve), lamports: amount6 * 1000n }), rawMemo(kp.publicKey, 'ac-to:' + to)], { what: 'Bridged out' })
// closes token accounts that hold nothing and sends their storage deposit to `to`
export async function closeEmpty(kp, to) {
  const e = (await holdings(kp.publicKey)).filter(h => h.amount === 0n).slice(0, 8); if (!e.length) return
  return send(kp, e.map(h => new TransactionInstruction({ programId: TOKEN, data: Buffer.from([9]), keys: [{ pubkey: h.account, isSigner: false, isWritable: true }, { pubkey: new PublicKey(to), isSigner: false, isWritable: true }, { pubkey: kp.publicKey, isSigner: true, isWritable: false }] })), { what: 'Closed empty accounts' })
}
