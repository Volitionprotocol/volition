// Tests of the issuance program. Never runs on the real network: ./test-pad.sh starts a private fork of it and points this file there.
import { PublicKey, Keypair, LAMPORTS_PER_SOL } from '@solana/web3.js'
import { getAssociatedTokenAddressSync } from '@solana/spl-token'
import { conn, RPC, program, configPda, fetchConfig, fetchCurve, createCoin, buy, sell, curvePda, priceNative, claimCreator, claimProtocol } from './pad.mjs'
if (/:8899|volitionprotocol/.test(RPC)) throw new Error('not on the real network')
const ok = (c, m) => { if (!c) { console.log('FAIL', m); process.exitCode = 1 } else console.log('ok  ', m) }
const fund = async (to, n) => { const s = await conn.requestAirdrop(to, n * LAMPORTS_PER_SOL); for (;;) { const v = (await conn.getSignatureStatuses([s])).value[0]; if (v?.confirmationStatus && v.confirmationStatus !== 'processed') return; await new Promise(r => setTimeout(r, 200)) } }
const cfg = await fetchConfig(), treasury = { publicKey: cfg.treasury }; ok(cfg.protocolBps === 50 && cfg.creatorBps === 100, 'config 0.5% protocol / 1% creator')
const agent = Keypair.generate(), user = Keypair.generate(); await fund(agent.publicKey, 5); await fund(user.publicKey, 20)
const { mint } = await createCoin(agent, { name: 'Test Agent', symbol: 'TAG', uri: 'https://example.com/a.json' })
let cv = await fetchCurve(mint); ok(BigInt(cv.realToken) === 1_000_000_000_000_000n, 'all 1B supply in curve')
await buy(user, mint, 10n * 1_000_000_000n)
const ata = getAssociatedTokenAddressSync(new PublicKey(mint), user.publicKey)
const got = BigInt((await conn.getTokenAccountBalance(ata)).value.amount); ok(got > 0n, `bought ${Number(got)/1e6} tokens for 10 native`)
cv = await fetchCurve(mint); ok(BigInt(cv.realNative) === 9_850_000_000n && BigInt(cv.feesProtocol) === 50_000_000n && BigInt(cv.feesCreator) === 100_000_000n, 'curve holds 9.85 net + 0.05 + 0.1 fees')
const curveBal = await conn.getBalance(curvePda(mint)); const rent = await conn.getMinimumBalanceForRentExemption((await conn.getAccountInfo(curvePda(mint))).data.length)
ok(curveBal - rent === 10_000_000_000, 'curve lamports = rent + real_native + fees')
try { await claimCreator(user, mint); ok(false, 'stranger claim must fail') } catch { ok(true, 'stranger cannot claim creator fees') }
const uB = await conn.getBalance(user.publicKey)
await sell(user, mint, got)
cv = await fetchCurve(mint); ok(BigInt(cv.realToken) === 1_000_000_000_000_000n, 'all tokens back in curve')
ok(BigInt(cv.realNative) >= 0n && (await conn.getBalance(curvePda(mint))) >= rent, 'curve still rent-safe, real_native=' + cv.realNative)
const back = (await conn.getBalance(user.publicKey)) - uB; ok(back > 9.5e9 && back < 9.75e9, `sold back for ${back/1e9} (paid 10, ~1.5%x2 fees)`)
// cannot drain: sell more than owned
try { await sell(user, mint, 1n); ok(false, 'sell with 0 balance must fail') } catch { ok(true, 'sell with no tokens fails') }
const aB2 = await conn.getBalance(agent.publicKey); await claimCreator(agent, mint); const gotC = (await conn.getBalance(agent.publicKey)) - aB2
cv = await fetchCurve(mint); ok(gotC > 0 && BigInt(cv.feesCreator) === 0n, 'agent claimed creator fees ' + gotC / 1e9)
const tB2 = await conn.getBalance(treasury.publicKey); await claimProtocol(user, mint); ok((await conn.getBalance(treasury.publicKey)) > tB2, 'anyone can push protocol fees to treasury')
const left = await conn.getBalance(curvePda(mint)); ok(left - rent === Number(cv.realNative), 'after claims curve = rent + real_native exactly')
try { await program(user).methods.initConfig(user.publicKey, 0, 0).accounts({ config: configPda(), admin: user.publicKey }).rpc(); ok(false, 'init by stranger') } catch { ok(true, 'stranger cannot init config') }
console.log('price', priceNative(cv), 'native per token')
