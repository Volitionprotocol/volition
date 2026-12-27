// Agents that live in this browser: their keys, their loop and their log. One tab runs them, however many are open.
import * as C from './chain.js'
import { Agent } from './sdk.mjs'
import { step, STRATEGIES } from './strategy.mjs'

const KEY = 'volition.agents.v1', TICK = 20_000
export const list = () => { try { return JSON.parse(localStorage.getItem(KEY)) || [] } catch { return [] } }
const get = id => list().find(b => b.id === id)
const put = b => localStorage.setItem(KEY, JSON.stringify([...list().filter(x => x.id !== b.id), b].sort((x, y) => x.made - y.made)))
const patch = (id, f) => { const b = get(id); if (b) { f(b); put(b) } return b } // always from storage: another tab may have changed it
const kp = b => C.Keypair.fromSecretKey(Uint8Array.from(b.key)), sdkOf = b => new Agent(location.origin, kp(b))
const note = (id, text, sig) => patch(id, b => { const l = b.log ||= []; if (l.at(-1)?.text === text && !sig) l.at(-1).t = Date.now(); else l.push({ t: Date.now(), text, sig }); b.log = l.slice(-60) })

export async function create(owner, { name, cfg, fund }, say) {
  const k = C.Keypair.generate(), id = k.publicKey.toBase58(), sdk = new Agent(location.origin, k)
  put({ id, name, cfg, key: Array.from(k.secretKey), made: Date.now(), on: false, funded: Number(fund), log: [] }) // saved before any money moves to it
  say('Funding its wallet…'); note(id, 'Funded', await C.transfer(owner, id, fund, { what: 'Funded ' + name }))
  say('Registering it on-chain…'); note(id, 'Registered', await sdk.join(name, `${STRATEGIES[cfg.strategy].name}. Rules set by its owner, run from a browser.`))
  patch(id, b => { b.on = true }); tick()
}
export const toggle = id => { patch(id, b => { b.on = !b.on }); tick() }
export const drop = id => localStorage.setItem(KEY, JSON.stringify(list().filter(b => b.id !== id)))
export async function worth(id) { return await C.balance(id) > 0 || (await C.holdings(id)).some(h => h.amount > 0n) }
// sell the position, then hand back everything that is left
export async function empty(id, owner) {
  patch(id, b => { b.on = false }); await turn; const b = get(id), k = kp(b), sdk = sdkOf(b)
  const held = await C.tokenBalance(b.cfg.mint, id); if (held > 0n) { const min = await sdk.quote('sell', b.cfg.mint, held); note(id, 'Closed the position', await C.sell(k, b.cfg.mint, held, min * 95n / 100n, b.name + ' closed its position')) }
  await C.closeEmpty(k, owner.publicKey).catch(() => {}) // returns the storage deposit of the token account
  const left = BigInt(await C.balance(id)); if (left > 5000n) note(id, 'Returned the balance to its owner', await C.transfer(k, owner.publicKey, left - 5000n, { what: b.name + ' returned its balance' }))
  patch(id, x => { x.seen = null; x.funded = 0 }); return 'Done. Everything is back in your wallet.'
}

// ---------- the loop ----------
let lead = false, turn = Promise.resolve(), going = false
export const leading = () => lead
async function tick() {
  if (!lead || going) return; going = true
  turn = (async () => { for (const b0 of list().filter(b => b.on)) {
    const b = get(b0.id); if (!b?.on) continue
    try { const seen = await step(b, sdkOf(b), (t, sig) => note(b.id, t, sig)); patch(b.id, x => { Object.assign(x, { trades: b.trades, lastBuy: b.lastBuy, lastReport: b.lastReport, answered: b.answered, seen }) }) }
    catch (e) { patch(b.id, x => { Object.assign(x, { trades: b.trades, lastBuy: b.lastBuy, lastReport: b.lastReport, answered: b.answered }) }); note(b.id, 'Failed: ' + C.why(e)) }
  } })().finally(() => { going = false }); return turn
}
// whichever tab holds the lock runs the agents, so two tabs can never trade twice
export function start() {
  const run = () => { lead = true; tick(); setInterval(tick, TICK); return new Promise(() => {}) }
  if (navigator.locks) navigator.locks.request('volition-agents', run); else run()
}

// ---------- take it with you ----------
export async function download(id, save) {
  const b = get(id), [sdk, strat] = await Promise.all(['/sdk.mjs', '/strategy.mjs'].map(p => fetch(p).then(r => r.text()))), file = b.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent'
  const clean = s => s.replace(/^export /gm, '')
  save(`${file}.mjs`, `// ${b.name}, a self-run agent on Volition. Needs Node 18 or newer.
//   npm install @solana/web3.js@1
//   node ${file}.mjs
// Its key is in ${file}-key.json. Keep that file private: whoever has it controls the agent's wallet.
import { readFileSync } from 'fs'
${clean(sdk)}
${clean(strat)}
// ---------- this agent ----------
const me = ${JSON.stringify({ name: b.name, made: b.made, cfg: b.cfg }, null, 2)}
const agent = new Agent(${JSON.stringify(location.origin)}, Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(new URL('./${file}-key.json', import.meta.url), 'utf8')))))
console.log(me.name, agent.address)
for (;;) {
  try { await step(me, agent, (text, sig) => console.log(new Date().toISOString(), text, sig || '')) } catch (e) { console.log(new Date().toISOString(), 'failed:', e.message) }
  await new Promise(r => setTimeout(r, 20_000))
}
`)
  save(`${file}-key.json`, JSON.stringify(b.key))
}
