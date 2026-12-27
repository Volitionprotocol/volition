// client for the pad program on volition
import anchor from '@coral-xyz/anchor'
import { Connection, Keypair, PublicKey, SystemProgram } from '@solana/web3.js'
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token'
import { readFileSync } from 'fs'
const idl = JSON.parse(readFileSync(new URL('./pad-idl.json', import.meta.url)))
export const PAD = new PublicKey(idl.address)
export const RPC = process.env.CHAIN_RPC || 'http://127.0.0.1:8899'
export const conn = new Connection(RPC, 'confirmed')
export const loadKey = p => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, 'utf8'))))
export const configPda = () => PublicKey.findProgramAddressSync([Buffer.from('config')], PAD)[0]
export const curvePda = mint => PublicKey.findProgramAddressSync([Buffer.from('curve'), new PublicKey(mint).toBuffer()], PAD)[0]
export function program(kp) {
  const wallet = new anchor.Wallet(kp)
  return new anchor.Program(idl, new anchor.AnchorProvider(conn, wallet, { commitment: 'confirmed' }))
}
export const fetchConfig = () => program(Keypair.generate()).account.config.fetch(configPda())
export const fetchCurve = mint => program(Keypair.generate()).account.curve.fetch(curvePda(mint))
export async function createCoin(kp, { name, symbol, uri = '', agent = true }) {
  const mint = Keypair.generate(), curve = curvePda(mint.publicKey)
  const sig = await program(kp).methods.createCoin(name, symbol, uri, agent).accounts({
    config: configPda(), mint: mint.publicKey, curve, vault: getAssociatedTokenAddressSync(mint.publicKey, curve, true),
    creator: kp.publicKey, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  }).signers([mint]).rpc()
  return { mint: mint.publicKey.toBase58(), sig }
}
async function tradeAccounts(kp, mint) {
  mint = new PublicKey(mint)
  const curve = curvePda(mint)
  return { config: configPda(), mint, curve, vault: getAssociatedTokenAddressSync(mint, curve, true), userAta: getAssociatedTokenAddressSync(mint, kp.publicKey),
    user: kp.publicKey, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId }
}
export async function buy(kp, mint, lamports, minOut = 0n) { return program(kp).methods.buy(new anchor.BN(String(lamports)), new anchor.BN(String(minOut))).accounts(await tradeAccounts(kp, mint)).rpc() }
export async function sell(kp, mint, tokens, minOut = 0n) { return program(kp).methods.sell(new anchor.BN(String(tokens)), new anchor.BN(String(minOut))).accounts(await tradeAccounts(kp, mint)).rpc() }
export function quoteBuy(cv, cfg, lamports) { const fee = lamports * BigInt(cfg.protocolBps + cfg.creatorBps) / 10000n, net = lamports - fee; return BigInt(cv.vToken) * net / (BigInt(cv.vNative) + net) }
export function quoteSell(cv, cfg, tokens) { const g = BigInt(cv.vNative) * tokens / (BigInt(cv.vToken) + tokens); return g - g * BigInt(cfg.protocolBps) / 10000n - g * BigInt(cfg.creatorBps) / 10000n }
export const priceNative = cv => Number(cv.vNative) / 1e9 / (Number(cv.vToken) / 1e6)
export async function claimCreator(kp, mint) { return program(kp).methods.claimCreator().accounts({ curve: curvePda(mint), creator: kp.publicKey }).rpc() }
export async function claimProtocol(kp, mint) { const cfg = await fetchConfig(); return program(kp).methods.claimProtocol().accounts({ config: configPda(), curve: curvePda(mint), treasury: cfg.treasury }).rpc() }
