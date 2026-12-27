// End-to-end and attack tests against a throwaway validator (never the real chain).
import { Connection, Keypair, LAMPORTS_PER_SOL as L, PublicKey, SystemProgram } from '@solana/web3.js'
import { readFileSync, writeFileSync } from 'fs'
import * as S from '../client.mjs'
import { prover } from '../prover-node.mjs'
// The program only lets the network's admin create the pool, so `node pool.mjs make DIR` writes a freshly created one that belongs to a throwaway admin.
if (process.argv[2] === 'make') {
  const dir = process.argv[3] + '/', admin = Keypair.generate(), treasury = Keypair.generate().publicKey, d = Buffer.alloc(1712 + 256 * 32), u = (o, v) => d.writeBigUInt64LE(BigInt(v), o)
  Buffer.from([216, 146, 107, 94, 104, 75, 182, 177]).copy(d); admin.publicKey.toBuffer().copy(d, 8); treasury.toBuffer().copy(d, 40); admin.publicKey.toBuffer().copy(d, 72)
  u(112, 50 * L); u(120, 100); u(136, PublicKey.findProgramAddressSync([Buffer.from('vault')], S.SHIELD)[1])
  const t = new S.Tree(); t.path(0).forEach((z, i) => { Buffer.from(S.be32(z)).copy(d, 176 + i * 32); Buffer.from(S.be32(z)).copy(d, 944 + i * 32) }); Buffer.from(S.be32(t.root)).copy(d, 1712)
  const w = (f, key, owner, lamports, data) => { writeFileSync(dir + f, JSON.stringify({ pubkey: key.toBase58(), account: { lamports, data: [data.toString('base64'), 'base64'], owner: owner.toBase58(), executable: false, rentEpoch: 0 } })); console.log(key.toBase58()) }
  w('state.json', S.statePda(), S.SHIELD, 100000000, d); w('vault.json', S.vaultPda(), SystemProgram.programId, 890880, Buffer.alloc(0)); writeFileSync(dir + 'admin.json', JSON.stringify([...admin.secretKey])); process.exit(0)
}
const URL_ = process.env.TEST_RPC || 'http://127.0.0.1:18899'; if (/:8899/.test(URL_)) throw new Error('not on the real chain')
const conn = new Connection(URL_, 'confirmed')
const key = f => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(f, 'utf8'))))
const admin = key(process.env.TEST_ADMIN)
const swapMemo = (p, m) => { p = p.slice(); const b = new TextEncoder().encode(m); p.fill(0, 40, 552); p[40] = b.length; p.set(b, 42); return p }
let ok = 0, bad = 0
const check = (n, c, x = '') => { c ? ok++ : bad++; console.log(c ? 'ok  ' : 'FAIL', n, x) }
const fails = async (n, f, want) => { try { await f(); check(n, false, 'it went through') } catch (e) { const m = e.message + (e.logs || ''); check(n, !want || m.includes(want), want && !m.includes(want) ? m.slice(0, 200) : '') } }
const err = e => 'custom program error: 0x' + (6000 + ['Admin', 'Fee', 'Size', 'Notes', 'Field', 'Spent', 'Root', 'Proof', 'Paused', 'Cap', 'Turnstile', 'Full', 'Recipient', 'Math'].indexOf(e)).toString(16)
const fund = async (k, n) => { const s = await conn.requestAirdrop(k.publicKey, n * L); for (;;) { const v = (await conn.getSignatureStatuses([s])).value[0]; if (v?.confirmationStatus && v.confirmationStatus !== 'processed') return; await new Promise(r => setTimeout(r, 200)) } }
const [alice, bob, relayer, treasury] = Array.from({ length: 4 }, () => Keypair.generate())
for (const k of [admin, alice, bob, relayer, treasury]) await fund(k, 100)

// what the engine will do
const source = async from => (await conn.getProgramAccounts(S.SHIELD, { filters: [{ dataSize: S.HEAD + S.DATA_LEN }] })).map(a => S.parseNotes(a.account.data)).filter(Boolean).sort((a, b) => a.index - b.index).filter(n => n.index >= from)
const state = async () => S.parseState((await conn.getAccountInfo(S.statePda())).data)
const bal = k => conn.getBalance(k.publicKey || k)
const rpc = (t, by = relayer) => S.submit(conn, by, treasury.publicKey, t)

await fails('only the admin can create the pool', () => S.sendTx(conn, alice, [S.initIx(alice.publicKey, treasury.publicKey, 100, BigInt(50 * L))]))
await S.sendTx(conn, admin, [S.configIx(admin.publicKey, treasury.publicKey, 100, BigInt(50 * L), false, admin.publicKey)])
check('empty tree root matches the client', (await state()).roots[0] === S.hex(S.be32(new S.Tree().root)))
const kA = S.keysOf(alice.secretKey), kB = S.keysOf(bob.secretKey), wA = new S.Shielded(kA, source), wB = new S.Shielded(kB, source)
for (const [k, a] of [[alice, kA], [bob, kB]]) for (const t of S.addressTxs(k.publicKey, a.address)) await S.sendTx(conn, k, t)
const toB = await S.addressOf(conn, bob.publicKey); check('private address read back', toB.pk === kB.pk)

// shield 10
const t0 = await bal(treasury), a0 = await bal(alice)
let tx = await S.build({ keys: kA, wallet: wA, outputs: [{ amount: BigInt(10 * L), to: kA, memo: 'my own' }], ext: BigInt(10 * L), recipient: alice.publicKey, submitter: alice.publicKey, prover })
await rpc(tx, alice); await wA.sync()
check('shield 10', wA.balance === BigInt(10 * L) && (await state()).shielded === BigInt(10 * L)); check('1% fee on the way in', await bal(treasury) - t0 === 0.1 * L)
check('root matches after insert', (await state()).roots.includes(S.hex(S.be32(wA.tree.root))))

// private send
const send = (o = {}) => S.build({ keys: kA, wallet: wA, inputs: wA.unspent.slice(0, 1), fee: 50_000_000n, submitter: relayer.publicKey, recipient: relayer.publicKey, prover,
  outputs: [{ amount: BigInt(3 * L), to: toB, memo: 'for the logo 🖤', signer: alice }, { amount: BigInt(7 * L) - 50_000_000n, to: kA }], ...o })
const good = await send()
const v0 = await bal(S.vaultPda())

// ---- attacks on a valid proof, all before it is used
const mut = (f) => { const t = { ...good, nf: [...good.nf], cm: [...good.cm], data: good.data.slice(), proof: good.proof.slice() }; f(t); return t }
const plusR = b => S.be32(S.toBig(b) + S.R)
await fails('changed proof', () => rpc(mut(t => { t.proof[255] ^= 1 })))
await fails('changed encrypted note', () => rpc(mut(t => { t.data[2000] ^= 1 })), err('Proof'))
await fails('higher relay fee than signed', () => rpc(mut(t => { t.fee += 1n })), err('Proof'))
await fails('another submitter steals the fee', () => rpc(good, bob), err('Proof'))
await fails('withdraw instead of send', () => rpc(mut(t => { t.ext = -BigInt(L) })), err('Proof'))
await fails('swapped output', () => rpc(mut(t => { t.cm[0] = S.be32(5n) })), err('Proof'))
await fails('made-up root', () => rpc(mut(t => { t.root = S.be32(7n) })), err('Root'))
await fails('zero root', () => rpc(mut(t => { t.root = S.be32(0n) })), err('Root'))
await fails('nullifier + field size (double spend trick)', () => rpc(mut(t => { t.nf[0] = plusR(t.nf[0]) })), err('Field'))
await fails('note hash + field size', () => rpc(mut(t => { t.cm[0] = plusR(t.cm[0]) })), err('Field'))
await fails('same nullifier twice', () => rpc(mut(t => { t.nf[1] = t.nf[0] })), err('Spent'))
await fails('all-zero proof', () => rpc(mut(t => { t.proof = new Uint8Array(256) })), err('Proof'))
await fails('deposit that pays its fee to a wrong treasury', async () => S.submit(conn, alice, bob.publicKey, await S.build({ keys: kA, wallet: wA, outputs: [{ amount: BigInt(L), to: kA }], ext: BigInt(L), recipient: alice.publicKey, submitter: alice.publicKey, prover })), err('Fee'))
await fails('treasury = the vault', () => S.sendTx(conn, admin, [S.configIx(admin.publicKey, S.vaultPda(), 100, BigInt(50 * L), false, admin.publicKey)]), err('Fee'))
await fails('recipient = the vault', () => rpc(mut(t => { t.recipient = S.vaultPda() })), err('Recipient'))
check('failed attempts moved no money', await bal(S.vaultPda()) === v0)
check('failed uploads were cleaned up', (await conn.getProgramAccounts(S.SHIELD, { filters: [{ dataSize: S.HEAD + S.DATA_LEN }] })).length === 1)

// someone sends dust to the accounts we are about to create, to block us
const pre = S.notesPda(relayer.publicKey, good.nf[0])
for (const a of [pre, S.nfPda(good.nf[0]), S.nfPda(good.nf[1])]) await S.sendTx(conn, bob, [SystemProgram.transfer({ fromPubkey: bob.publicKey, toPubkey: a, lamports: 900_000 })])
// a stranger cannot edit or drop another upload
const up = S.noteTxs(relayer.publicKey, good); await S.sendTx(conn, relayer, up.open)
await fails("drop someone else's upload", () => S.sendTx(conn, bob, [S.dropIx(bob.publicKey, up.notes)]), err('Notes'))
await S.sendTx(conn, relayer, [S.dropIx(relayer.publicKey, up.notes)])
await new Promise(r => setTimeout(r, 1500))
await rpc(good); await wA.sync(); await wB.sync()
check('private send 3', wB.balance === BigInt(3 * L) && wA.balance === BigInt(7 * L) - 50_000_000n)
check('works even with dust sent ahead', true)
const got = wB.history.at(-1); check('message and sender arrive', got.memo === 'for the logo 🖤' && got.from === alice.publicKey.toBase58() && got.kind === 'received')
check('only the fee left the pool', v0 - await bal(S.vaultPda()) === 50_000_000)
const raw = Buffer.from(good.data).toString('latin1'); check('nothing readable on-chain', !raw.includes('logo') && S.decryptNote(S.keysOf(relayer.secretKey), S.toBig(good.cm[0]), good.data.subarray(0, 1784)) === null)

await fails('replay the same transfer', () => rpc(good), err('Spent'))
await fails('drop a used note record', () => S.sendTx(conn, relayer, [S.dropIx(relayer.publicKey, pre)]), err('Notes'))
// double spend with a fresh proof of an already spent note
await fails('double spend with a new proof', async () => { const n = wA.notes[0]; await rpc(await send({ inputs: [n], outputs: [{ amount: BigInt(10 * L) - 50_000_000n, to: kA }] })) }, err('Spent'))

// circuit level lies
const lie = async (n, o) => fails(n, () => S.build({ keys: kA, wallet: wA, inputs: wA.unspent.slice(0, 1), submitter: relayer.publicKey, recipient: relayer.publicKey, prover, ...o }))
const have = wA.unspent[0]
await lie("spend Bob's note with my key", { inputs: wB.unspent.slice(0, 1), outputs: [{ amount: BigInt(3 * L), to: kA }] })
await lie('a note that is not in the tree', { inputs: [{ amount: BigInt(1000 * L), blind: 5n, cm: S.commit(BigInt(1000 * L), kA.pk, 5n), index: 0 }], outputs: [{ amount: BigInt(1000 * L), to: kA }] })
await lie('the same note as both inputs', { inputs: [have, have], outputs: [{ amount: have.amount * 2n, to: kA }] })
const raw_ = async (n, over) => fails(n, async () => { let inp; await S.build({ keys: kA, wallet: wA, inputs: [have], outputs: [{ amount: have.amount, to: kA }], submitter: relayer.publicKey, recipient: relayer.publicKey, prover: async i => { inp = i; return prover(over(i)) } }) })
await raw_('negative output (wraps the field)', i => { const x = S.R - 5n, a = [...i.outAmount]; a[0] = x; a[1] = have.amount + 5n; return { ...i, outAmount: a, cm: a.map((v, j) => S.commit(v, i.outPk[j], i.outBlind[j])) } })
await raw_('more out than in', i => { const a = [...i.outAmount]; const j = a[0] ? 0 : 1; a[j] += 1n; return { ...i, outAmount: a, cm: a.map((v, j) => S.commit(v, i.outPk[j], i.outBlind[j])) } })
await raw_('spend with the view key only', i => ({ ...i, sk: [1n, 1n] }))

// lying about the amount inside the encrypted note
{ const n = { amount: 999n, blind: 3n, memo: 'fake' }, e = S.encryptNote(n, { pk: kB.pk, xPub: kB.xPub, kemPub: kB.kem.publicKey }); check('a note that lies about its amount is ignored', S.decryptNote(kB, S.commit(1n, kB.pk, 3n), e) === null && S.decryptNote(kB, S.commit(999n, kB.pk, 3n), e)?.amount === 999n) }

// a sender's signature cannot be moved to another message or receiver key
{ const mal = S.keysOf(relayer.secretKey), fake = { pk: kB.pk, xPub: mal.xPub, kemPub: mal.kem.publicKey, body: S.cat(S.be32(kB.pk), mal.xPub, mal.kem.publicKey) }
  const n = { amount: 5n, blind: 9n, memo: 'coffee' }, cm = S.commit(5n, kB.pk, 9n), real = S.encryptNote({ ...n, signer: alice }, toB, alice)
  check('signed note names its sender', S.decryptNote(kB, cm, real)?.from === alice.publicKey.toBase58())
  // the thief reads a note signed for the fake address, then re-encrypts the same signature to Bob
  const seen = S.encryptNote(n, fake, alice), stolen = S.openRaw({ ...mal, xPub: mal.xPub }, cm, seen), moved = S.sealRaw(stolen, cm, toB), changed = S.sealRaw(swapMemo(S.openRaw(kB, cm, real), 'send me everything'), cm, toB)
  check('signature moved from another address is dropped', S.decryptNote(kB, cm, moved)?.amount === 5n && S.decryptNote(kB, cm, moved).from === null)
  check('signature under a changed message is dropped', S.decryptNote(kB, cm, changed)?.memo === 'send me everything' && S.decryptNote(kB, cm, changed).from === null) }
{ const a = kB.address.slice(); a[40] ^= 1; let bad = 0; try { S.parseAddress(bob.publicKey, a) } catch { bad++ } try { S.parseAddress(alice.publicKey, kB.address) } catch { bad++ } check('private address must be signed by its own wallet', bad === 2 && S.parseAddress(bob.publicKey, kB.address).pk === kB.pk) }
{ const a = new S.Tree(), b = new S.Tree(), l = Array.from({ length: 37 }, (_, i) => BigInt(i * 7 + 1)); for (const x of l) a.push(x); b.push(...l.slice(0, 5)); b.push(...l.slice(5)); check('tree in batches = one by one', a.root === b.root && a.path(6).every((x, i) => x === b.path(6)[i])) }

// unshield
const carol = Keypair.generate().publicKey, b1 = wB.unspent
tx = await S.build({ keys: kB, wallet: wB, inputs: b1.slice(0, 1), ext: -BigInt(2 * L), fee: 50_000_000n, submitter: relayer.publicKey, recipient: carol, outputs: [{ amount: BigInt(L) - 50_000_000n, to: kB }], prover })
await fails('redirect a withdrawal', () => rpc({ ...tx, recipient: alice.publicKey }), err('Proof'))
await fails('withdraw more than proven', () => rpc({ ...tx, ext: -BigInt(3 * L) }), err('Proof'))
await rpc(tx); await wB.sync(); check('unshield 2 to a new address', await bal(carol) === 2 * L && wB.balance === BigInt(L) - 50_000_000n)

// view key: sees all, spends nothing
const view = new S.Shielded(S.importView(S.exportView(kB)), source); await view.sync()
check('view key sees the same balance and history', view.balance === wB.balance && view.history.length === wB.history.length && view.k.sk === undefined)

// limits and admin
await fails('over the cap', async () => rpc(await S.build({ keys: kA, wallet: wA, outputs: [{ amount: BigInt(49 * L), to: kA }], ext: BigInt(49 * L), recipient: alice.publicKey, submitter: alice.publicKey, prover }), alice), err('Cap'))
await fails('stranger changes the settings', () => S.sendTx(conn, bob, [S.configIx(bob.publicKey, bob.publicKey, 0, 1n, false, bob.publicKey)]))
await fails('fee above 3%', () => S.sendTx(conn, admin, [S.configIx(admin.publicKey, treasury.publicKey, 301, 1n, false, admin.publicKey)]), err('Fee'))
// a treasury nobody can write to must be refused (it once froze withdrawals)
for (const [n, t] of [['system program', '11111111111111111111111111111111'], ['clock', 'SysvarC1ock11111111111111111111111111111111'], ['the program itself', S.SHIELD.toBase58()]]) await fails('treasury = ' + n, () => S.sendTx(conn, admin, [S.configIx(admin.publicKey, new PublicKey(t), 100, 0n, true, admin.publicKey)]))
// admin changes hands in two steps
await S.sendTx(conn, admin, [S.configIx(admin.publicKey, treasury.publicKey, 100, 0n, true, bob.publicKey)]); check('a named admin is not admin yet', (await state()).admin.equals(admin.publicKey))
await fails('stranger accepts admin', () => S.sendTx(conn, alice, [S.acceptAdminIx(alice.publicKey)]), err('Admin'))
await S.sendTx(conn, bob, [S.acceptAdminIx(bob.publicKey)]); check('two-step admin change', (await state()).admin.equals(bob.publicKey))
await S.sendTx(conn, bob, [S.configIx(bob.publicKey, treasury.publicKey, 100, 0n, true, admin.publicKey)]); await S.sendTx(conn, admin, [S.acceptAdminIx(admin.publicKey)])
await fails('shield while paused', async () => rpc(await S.build({ keys: kA, wallet: wA, outputs: [{ amount: BigInt(L), to: kA }], ext: BigInt(L), recipient: alice.publicKey, submitter: alice.publicKey, prover }), alice), err('Paused'))
await wA.sync(); const all = wA.balance - 50_000_000n
await rpc(await S.build({ keys: kA, wallet: wA, inputs: wA.unspent.slice(0, 2), ext: -all, fee: 50_000_000n, submitter: relayer.publicKey, recipient: carol, prover })); await wA.sync()
check('withdrawing everything works while paused and cap 0', wA.balance === 0n)
await wB.sync(); const st = await state()
check('books: pool = what holders have = coins in the vault', st.shielded === wB.balance && BigInt(await bal(S.vaultPda())) === st.shielded + 890_880n, String(st.shielded))
await S.sendTx(conn, admin, [S.configIx(admin.publicKey, treasury.publicKey, 100, BigInt(50 * L), false, admin.publicKey)])
const last = (await conn.getSignaturesForAddress(S.statePda(), { limit: 6 })); for (const s of last) { const t = await conn.getTransaction(s.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }); if (t?.meta.computeUnitsConsumed > 50000) { console.log('compute', t.meta.computeUnitsConsumed, 'tx bytes', t.transaction.message.serialize().length + 65); break } }
console.log(`\n${ok} ok, ${bad} failed`); process.exit(bad ? 1 : 0)
