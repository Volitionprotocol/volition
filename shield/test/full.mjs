// A pool whose tree is already full: coins must still be able to leave, and change must never vanish.
// `node full.mjs make DIR` writes the crafted accounts, `node full.mjs` runs against them.
import { Connection, Keypair, LAMPORTS_PER_SOL as L, PublicKey, SystemProgram } from '@solana/web3.js'
import { writeFileSync, readFileSync } from 'fs'
import * as S from '../client.mjs'
import { prover } from '../prover-node.mjs'
const alice = Keypair.fromSeed(new Uint8Array(32).fill(7)), relayer = Keypair.fromSeed(new Uint8Array(32).fill(8)), k = S.keysOf(alice.secretKey)
const n = { amount: BigInt(10 * L), blind: 42n, index: 0 }; n.cm = S.commit(n.amount, k.pk, n.blind); const tree = new S.Tree(); tree.push(n.cm, 1n)
if (process.argv[2] === 'make') {
  const d = Buffer.alloc(1712 + 256 * 32), u = (i, v) => d.writeBigUInt64LE(BigInt(v), 104 + i * 8); Buffer.from([216, 146, 107, 94, 104, 75, 182, 177]).copy(d)
  u(0, 10 * L); u(1, 100 * L); u(2, 100); u(4, PublicKey.findProgramAddressSync([Buffer.from('vault')], S.SHIELD)[1]); u(5, 1 << 24); Buffer.from(S.be32(tree.root)).copy(d, 1712)
  const w = (f, key, owner, lamports, data) => writeFileSync(process.argv[3] + '/' + f, JSON.stringify({ pubkey: key.toBase58(), account: { lamports, data: [data.toString('base64'), 'base64'], owner: owner.toBase58(), executable: false, rentEpoch: 0, space: data.length } }))
  w('state.json', S.statePda(), S.SHIELD, 100000000, d); w('vault.json', S.vaultPda(), SystemProgram.programId, 10 * L + 890880, Buffer.alloc(0)); w('relayer.json', relayer.publicKey, SystemProgram.programId, 100 * L, Buffer.alloc(0)); console.log(S.statePda().toBase58(), S.vaultPda().toBase58(), relayer.publicKey.toBase58()); process.exit(0)
}
const conn = new Connection(process.env.TEST_RPC || 'http://127.0.0.1:18899', 'confirmed'), to = Keypair.generate().publicKey, wallet = { tree }, other = Keypair.generate().publicKey // any treasury: withdrawals don't look at it
let bad = 0; const check = (x, c, m = '') => { if (!c) bad++; console.log(c ? 'ok  ' : 'FAIL', x, m) }, o = { keys: k, wallet, inputs: [n], submitter: relayer.publicKey, recipient: to, prover }
const run = async t => { try { await S.submit(conn, relayer, other, t); return 'went through' } catch (e) { return e.message.match(/0x[0-9a-f]+/)?.[0] || e.message } }
check('full: a withdrawal with change is refused, not swallowed', await run(await S.build({ ...o, ext: -BigInt(L), outputs: [{ amount: BigInt(9 * L), to: k }] })) === '0x177b')
check('full: private send refused', await run(await S.build({ ...o, recipient: relayer.publicKey, outputs: [{ amount: BigInt(10 * L), to: k }] })) === '0x177b')
const whole = await S.build({ ...o, full: true, ext: -BigInt(10 * L) }); const r = await run(whole); check('full: the whole note can leave', r === 'went through' && await conn.getBalance(to) === 10 * L, r)
check('full: and only once', await run(whole) === '0x1775'); process.exit(bad ? 1 : 0)
