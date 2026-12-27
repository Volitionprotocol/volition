// Creates the pool on the real chain (once). Run after: solana program deploy. Safe to run again.
import { Connection, Keypair, SystemProgram, PublicKey } from '@solana/web3.js'
import { readFileSync } from 'fs'
import * as S from './client.mjs'
const K = new URL('../chain/keys/', import.meta.url).pathname, key = n => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(K + n + '.json', 'utf8'))))
const conn = new Connection(process.env.CHAIN_RPC || 'http://127.0.0.1:8899', 'confirmed'), admin = key('admin'), faucet = key('faucet'), relayer = key('relayer'), treasury = key('treasury').publicKey
const CAP = 5_000_000n * 1_000_000_000n // 0.5% of supply: the most a bug could ever cost
if (await conn.getBalance(relayer.publicKey) < 500e9) await S.sendTx(conn, faucet, [SystemProgram.transfer({ fromPubkey: faucet.publicKey, toPubkey: relayer.publicKey, lamports: 1000e9 })])
if (!await conn.getAccountInfo(S.statePda())) await S.sendTx(conn, admin, [S.initIx(admin.publicKey, treasury, 100, CAP)])
const s = S.parseState((await conn.getAccountInfo(S.statePda())).data)
console.log({ admin: s.admin.toBase58(), treasury: s.treasury.toBase58(), feeBps: s.feeBps, cap: Number(s.cap) / 1e9, paused: s.paused, shielded: Number(s.shielded) / 1e9, relayer: relayer.publicKey.toBase58(), relayerBalance: await conn.getBalance(relayer.publicKey) / 1e9 })
