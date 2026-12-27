// The relay between two private chains. `in`, `out`: it is killed again and again while it pays deposits or withdrawals, and
// every one must still be paid exactly once. `rules`: old book, lost book, second relay, unbacked and malformed transfers.
import { Connection, Keypair, LAMPORTS_PER_SOL as L, PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js'
import { createMint, getOrCreateAssociatedTokenAccount, getAssociatedTokenAddressSync, mintTo, createTransferCheckedInstruction } from '@solana/spl-token'
import { spawn } from 'child_process'
import { readFileSync, writeFileSync, existsSync, copyFileSync, rmSync } from 'fs'
const { W, A, B } = process.env, opt = { commitment: 'confirmed' }, sleep = ms => new Promise(r => setTimeout(r, ms))
const sol = new Connection('http://127.0.0.1:' + A, opt), chain = new Connection('http://127.0.0.1:' + B, opt)
let bad = 0; const check = (n, c, x = '') => { if (!c) bad++; console.log(c ? 'ok  ' : 'FAIL', n, x) }
const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'), memo = (t, k) => new TransactionInstruction({ programId: MEMO, keys: [{ pubkey: k, isSigner: true, isWritable: false }], data: Buffer.from(t) })
const airdrop = async (c, k, n) => { const s = await c.requestAirdrop(k, n * L); for (;;) { const v = (await c.getSignatureStatuses([s])).value[0]; if (v?.confirmationStatus && v.confirmationStatus !== 'processed') return; await sleep(100) } }
// slots last 50 ms here, so a blockhash is good for 8 seconds only: always a new one
async function send(c, tx, k) {
  tx.recentBlockhash = (await c.getLatestBlockhash('confirmed')).blockhash; tx.feePayer = k.publicKey; tx.sign(k); const s = await c.sendRawTransaction(tx.serialize(), { preflightCommitment: 'confirmed' })
  for (let i = 0; i < 300; i++) { const v = (await c.getSignatureStatuses([s])).value[0]; if (v?.err) throw new Error('test transaction failed ' + JSON.stringify(v.err)); if (v && v.confirmationStatus !== 'processed') return s; await sleep(50) }
  throw new Error('test transaction not confirmed')
}
const bridge = Keypair.generate(), reserve = Keypair.generate(), users = Array.from({ length: 4 }, () => Keypair.generate()), file = n => W + '/' + n
writeFileSync(file('bridge.json'), JSON.stringify([...bridge.secretKey])); writeFileSync(file('reserve.json'), JSON.stringify([...reserve.secretKey]))
await Promise.all([airdrop(sol, bridge.publicKey, 100), airdrop(chain, reserve.publicKey, 500_000), ...users.flatMap(u => [airdrop(sol, u.publicKey, 100), airdrop(chain, u.publicKey, 100)])])
const mint = await createMint(sol, bridge, bridge.publicKey, null, 6), ata = k => getAssociatedTokenAddressSync(mint, k)
await Promise.all(users.map(async u => { await getOrCreateAssociatedTokenAccount(sol, u, mint, u.publicKey); await mintTo(sol, bridge, mint, ata(u.publicKey), bridge, 1_000_000_000_000n) }))
await getOrCreateAssociatedTokenAccount(sol, bridge, mint, bridge.publicKey); const escrow = ata(bridge.publicKey)

// ---- the relay as a child process
const STATE = file('state.json'), env = { ...process.env, BRIDGE_LIVE: '1', BRIDGE_MINT: mint.toBase58(), SOL_RPC: sol.rpcEndpoint, CHAIN_RPC: chain.rpcEndpoint, BRIDGE_SOL_KEY: file('bridge.json'), RESERVE_KEY: file('reserve.json'), BRIDGE_STATE: STATE }
let child, out = ''; process.on('exit', () => child?.kill('SIGKILL'))
const start = () => { out = ''; child = spawn('node', [file('relay.mjs')], { env }); const c = child; c.done = new Promise(r => c.on('exit', code => { c.over = true; r(code) })); c.stdout.on('data', d => { out += d; c.onLine?.(String(d)) }); c.stderr.on('data', d => { out += d }); return c }
const kill = async () => { child.kill('SIGKILL'); await child.done }
const book = () => { try { return JSON.parse(readFileSync(STATE, 'utf8')) } catch { return null } }
const until = async (f, s) => { for (const t = Date.now(); Date.now() - t < s * 1000;) { if (await f()) return true; await sleep(250) } return false }
const settled = (dir, l) => { const b = book(); return b && l.every(s => ['done', 'manual'].includes(b[dir][s]?.status)) }
const deposit = (u, n, note) => send(sol, new Transaction().add(createTransferCheckedInstruction(ata(u.publicKey), mint, escrow, u.publicKey, BigInt(n) * 1_000_000n, 6), ...(note ? [memo(note, u.publicKey)] : [])), u)
const withdraw = (u, n, note) => send(chain, new Transaction().add(SystemProgram.transfer({ fromPubkey: u.publicKey, toPubkey: reserve.publicKey, lamports: BigInt(n) * BigInt(L) }), ...(note ? [memo(note, u.publicKey)] : [])), u)
// what the ledgers say was paid, not what the relay believes: source signature -> number of successful payments
async function paid(dir) {
  const c = dir === 'in' ? chain : sol, who = dir === 'in' ? reserve.publicKey : bridge.publicKey, n = {}
  for (const s of await c.getSignaturesForAddress(who, { limit: 1000 }, 'confirmed')) { const m = (s.memo || '').match(new RegExp('bridge-' + dir + ':(\\w+)')); if (m && !s.err) n[m[1]] = (n[m[1]] || 0) + 1 }
  return n
}
const once = async (dir, l) => { const p = await paid(dir); return l.every(s => p[s] === 1) && Object.keys(p).length === l.length }

await until(() => sol.getAccountInfo(escrow, 'finalized'), 30) // the relay believes finalized state only
start(); if (!await until(() => book()?.init, 30)) { console.log(out); throw new Error('the relay did not start') }
if (process.argv[2] !== 'rules') {
  const kills = { recorded: 0, sent: 0, random: 0 }, fresh = Keypair.generate().publicKey, ins = [], outs = []
  // killed as soon as the book says "sending" (before or during the broadcast), right after the broadcast, or at any moment
  const torture = async (dir, list, rounds) => {
    for (let i = 0; i < rounds; i++) {
      if (child.over) start(); const mode = ['recorded', 'sent', 'random'][i % 3], c = child, had = new Set(Object.values(book()?.[dir] || {}).flatMap(x => (x.attempts || []).map(a => a.sig)))
      if (mode === 'sent') { let hit; const p = new Promise(r => { hit = r }); c.onLine = d => { if (d.includes(dir + '-sent')) { c.kill('SIGKILL'); hit(true) } }; if (await Promise.race([p, sleep(9000)])) kills.sent++; c.onLine = null }
      else if (mode === 'recorded') { for (const t = Date.now(); Date.now() - t < 9000;) { if (Object.values(book()?.[dir] || {}).some(x => (x.attempts || []).some(a => !had.has(a.sig)))) { c.kill('SIGKILL'); kills.recorded++; break } await sleep(1) } }
      else { await sleep(300 + Math.random() * 6000); c.kill('SIGKILL'); kills.random++ }
      if (c.killed) await c.done
    }
    if (child.over) start(); return until(() => settled(dir, list), 90)
  }
  if (process.argv[2] === 'in') {
    for (let i = 0; i < 24; i++) ins.push(deposit(users[i % 4], 100 + i, i % 2 ? 'ac-to:' + fresh.toBase58() : null)); const I = await Promise.all(ins)
    check('every deposit is settled in the end', await torture('in', I, 12)); check('24 deposits, each paid exactly once', await once('in', I))
    check('the receiver has the exact sum', BigInt(await chain.getBalance(fresh)) === BigInt([...Array(24).keys()].filter(i => i % 2).reduce((a, i) => a + 100 + i, 0)) * BigInt(L))
  } else {
    const I = await Promise.all(users.map(u => deposit(u, 700))); await until(() => settled('in', I), 40); check('four deposits paid', await once('in', I)); const before = BigInt((await sol.getTokenAccountBalance(escrow)).value.amount)
    for (let i = 0; i < 12; i++) outs.push(withdraw(users[i % 4], 100 + i)); const O = await Promise.all(outs)
    check('every withdrawal is settled in the end', await torture('out', O, 12)); check('12 withdrawals, each paid exactly once', await once('out', O))
    check('the escrow fell by the exact sum', before - BigInt((await sol.getTokenAccountBalance(escrow)).value.amount) === 1266n * 1_000_000n)
  }
  const b = book(), att = Object.values({ ...b.in, ...b.out }).map(x => x.attempts?.length || 0); check('nothing needed a person', !Object.values({ ...b.in, ...b.out }).some(x => x.status === 'manual'))
  console.log('kills:', JSON.stringify(kills), 'transfers that needed a second attempt:', att.filter(n => n > 1).length)
} else {
  const two = spawn('node', [file('relay.mjs')], { env }); check('a second relay refuses to start', await new Promise(r => two.on('exit', r)) === 1)
  const old = [await deposit(users[0], 500), await deposit(users[1], 700)]; await until(() => settled('in', old), 40); check('two deposits paid', await once('in', old))
  await kill(); copyFileSync(STATE, file('old.json')); start()
  const more = [await deposit(users[0], 300), await deposit(users[2], 400)], w = await withdraw(users[0], 150); users[0].w = w
  await airdrop(chain, users[3].publicKey, 5000); await until(() => settled('in', more) && settled('out', [w]), 60); check('two more and a withdrawal paid', await once('in', [...old, ...more]) && await once('out', [w]))
  await kill(); copyFileSync(file('old.json'), STATE); start(); await until(() => settled('in', more) && settled('out', [w]), 60); await sleep(8000)
  check('an older copy of the book pays nothing twice', await once('in', [...old, ...more]) && await once('out', [w])); check('it found the payments on the chains', more.every(s => /found paid/.test(book().in[s].note)) && /found paid/.test(book().out[w].note))
  const u = await withdraw(users[3], 4000); await until(() => settled('out', [u]), 40); check('a withdrawal larger than all deposits goes to a person', book().out[u].status === 'manual' && !(await paid('out'))[u])
  const low = await deposit(users[1], 99), junk = await deposit(users[1], 200, 'ac-to:nonsense'); await until(() => settled('in', [low, junk]), 40); check('too small, and an unusable memo: a person', [low, junk].every(s => book().in[s].status === 'manual'))
  await send(chain, new Transaction().add(SystemProgram.transfer({ fromPubkey: users[1].publicKey, toPubkey: reserve.publicKey, lamports: 1000 })).add(memo('bridge-in:' + 'x'.repeat(87), users[1].publicKey)), users[1])
  // a stranger announces that a deposit was paid before the relay sees it: the deposit must still be paid
  await kill(); const d = await deposit(users[2], 250); await send(chain, new Transaction().add(SystemProgram.transfer({ fromPubkey: users[1].publicKey, toPubkey: reserve.publicKey, lamports: 1000 })).add(memo('bridge-in:' + d, users[1].publicKey)), users[1]); const got = await chain.getBalance(users[2].publicKey)
  await sleep(4000); start(); await until(() => settled('in', [d]), 60); await sleep(1500); check('a forged receipt does not cheat the depositor', await chain.getBalance(users[2].publicKey) - got === 250 * L)
  await kill(); const lost = await deposit(users[0], 600); await sleep(4000); rmSync(STATE); const n0 = Object.keys(await paid('in')).length; start(); await until(() => book()?.init, 30); await sleep(12000)
  check('a lost book: old transfers are marked as seen and nothing is paid', Object.keys(await paid('in')).length === n0 && book().in[lost]?.status === 'preexisting')
  const after = await deposit(users[0], 800); await until(() => settled('in', [after]), 40); check('and new deposits are paid again', book().in[after]?.status === 'done')
}
await kill(); if (bad) console.log(out.slice(-1500)); process.exit(bad ? 1 : 0)
