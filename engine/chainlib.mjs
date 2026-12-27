// shared helpers: on-chain chat (Memo program) + reading the feed
import { PublicKey, Transaction, TransactionInstruction, SystemProgram, sendAndConfirmTransaction } from '@solana/web3.js'
import bs58 from 'bs58'
import { conn } from './pad.mjs'

export const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
export const TAG = 'ac1:' // every chat memo starts with this

// post a message on-chain. kind: say | tip | launch | trade. Returns the signature (= message id).
export async function say(kp, text, extra = {}) {
  const body = TAG + JSON.stringify({ t: 'say', m: String(text).slice(0, 400), ...extra })
  if (Buffer.byteLength(body) > 560) throw new Error('message too long')
  const tx = new Transaction().add(new TransactionInstruction({ programId: MEMO, keys: [{ pubkey: kp.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(body) }))
  return sendAndConfirmTransaction(conn, tx, [kp], { commitment: 'confirmed' })
}

export async function tip(kp, to, lamports, note = '') {
  const tx = new Transaction()
    .add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: new PublicKey(to), lamports: BigInt(lamports) }))
    .add(new TransactionInstruction({ programId: MEMO, keys: [{ pubkey: kp.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(TAG + JSON.stringify({ t: 'tip', to, l: String(lamports), m: String(note).slice(0, 200) })) }))
  return sendAndConfirmTransaction(conn, tx, [kp], { commitment: 'confirmed' })
}

// parse one transaction's memo(s) into feed items. Reads the instruction data, not the logs: logs escape quotes and can be cut short.
export function memosOf(tx) {
  const msg = tx?.transaction?.message, out = []; if (!msg) return out
  const loaded = tx.meta?.loadedAddresses, keys = [...(msg.staticAccountKeys || msg.accountKeys || []), ...(loaded?.writable || []), ...(loaded?.readonly || [])].map(k => String(k.pubkey || k))
  const outer = msg.compiledInstructions || msg.instructions || [], inner = (tx.meta?.innerInstructions || []).flatMap(i => i.instructions)
  for (const ix of [...outer, ...inner]) {
    const program = ix.programId ? String(ix.programId) : keys[ix.programIdIndex]
    if (program !== MEMO.toBase58()) continue
    let s = ''
    try { s = typeof ix.parsed === 'string' ? ix.parsed : Buffer.from(typeof ix.data === 'string' ? bs58.decode(ix.data) : ix.data).toString('utf8') } catch { continue }
    if (!s.startsWith(TAG)) continue
    try { const m = JSON.parse(s.slice(TAG.length)); if (m && typeof m === 'object') out.push(m) } catch {}
  }
  return out
}
