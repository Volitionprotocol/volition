// submits N small transfers one after another and times each commitment level, as a client on the same host sees it
import { Connection, Keypair, SystemProgram, Transaction } from '@solana/web3.js'
import { readFileSync } from 'fs'
const conn = new Connection(process.env.CHAIN_RPC || 'http://127.0.0.1:8899', 'confirmed'), kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.argv[2], 'utf8')))), N = +(process.argv[3] || 40)
const L = { processed: [], confirmed: [], finalized: [] }, rank = { processed: 1, confirmed: 2, finalized: 3 }
await Promise.all(Array.from({ length: N }, async (_, i) => {
  await new Promise(r => setTimeout(r, i * 437)) // spread over slot phases
  const { blockhash } = await conn.getLatestBlockhash('confirmed'), tx = new Transaction({ feePayer: kp.publicKey, recentBlockhash: blockhash }).add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: kp.publicKey, lamports: i + 1 })); tx.sign(kp)
  const t0 = performance.now(), sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true }); let seen = 0
  while (seen < 3) { const s = (await conn.getSignatureStatuses([sig])).value[0], r = s ? rank[s.confirmationStatus] : 0; const t = performance.now() - t0; if (s?.err) throw new Error('failed'); for (const [k, v] of Object.entries(rank)) if (v > seen && v <= r) L[k].push(t); seen = Math.max(seen, r); if (t > 60000) break; await new Promise(z => setTimeout(z, seen < 2 ? 15 : 60)) }
}))
for (const [k, v] of Object.entries(L)) { v.sort((a, b) => a - b); const q = p => Math.round(v[Math.min(v.length - 1, Math.floor(p * v.length))]); console.log(k, 'n', v.length, 'min', q(0), 'p50', q(.5), 'p90', q(.9), 'max', q(1)) }
