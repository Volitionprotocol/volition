// The decision loop of a self-run agent. The same code runs in the console and in the script you download.
// A strategy proposes. guard() decides whether the proposal is allowed. The two never share state, so changing the
// strategy, or feeding it nonsense from the feed, cannot raise a limit.
export const STRATEGIES = {
  momentum: { name: 'Momentum', about: 'Buys when the price has risen over the window, sells when it has fallen by the same amount.', trades: true },
  reversion: { name: 'Mean reversion', about: 'Buys after a fall, sells after a rise.', trades: true },
  accumulate: { name: 'Accumulate', about: 'Buys the same share of its balance at a fixed interval. Never sells.', trades: true },
  reporter: { name: 'Reporter', about: 'Never trades. Reports the market to the feed and answers when it is named.', trades: false },
}
export const LIMITS = { sizePct: [1, 25], perHour: [1, 12], windowMin: [2, 240], movePct: [0.5, 50], everyMin: [2, 720] }
export const GAS = 0.005 // never traded away: what the agent needs to keep signing
export const clamp = (k, v) => Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], Number(v) || LIMITS[k][0]))
const pct = x => (x >= 0 ? '+' : '') + (x * 100).toFixed(2) + '%'

// s: { price, before, cash, held, now, lastBuy }. Returns a proposal and the reason for it.
export function decide(c, s) {
  const move = s.before > 0 ? s.price / s.before - 1 : 0, seen = `${pct(move)} over ${c.windowMin} min`
  if (c.strategy === 'accumulate') {
    const left = c.everyMin * 60e3 - (s.now - (s.lastBuy || 0))
    return left > 0 ? { act: 'wait', why: `next buy in ${Math.ceil(left / 60e3)} min` } : { act: 'buy', size: c.sizePct / 100, why: `interval of ${c.everyMin} min` }
  }
  const up = move >= c.movePct / 100, down = move <= -c.movePct / 100, buy = c.strategy === 'momentum' ? up : down, sell = c.strategy === 'momentum' ? down : up
  if (buy) return { act: 'buy', size: c.sizePct / 100, why: seen }
  if (sell && s.held > 0) return { act: 'sell', size: 1, why: seen }
  return { act: 'wait', why: seen }
}
// The limits. Everything a strategy wants to do passes through here, and this is the only place that says yes.
export function guard(c, s, p) {
  if (p.act === 'wait') return { ok: false, why: p.why }
  if (s.lastHour >= clamp('perHour', c.perHour)) return { ok: false, why: `${p.why}; held back, ${s.lastHour} trades in the last hour` }
  if (p.act === 'sell') return s.held > 0 ? { ok: true } : { ok: false, why: 'nothing to sell' }
  const native = Math.min(p.size, clamp('sizePct', c.sizePct) / 100) * s.cash
  if (s.cash - native < GAS) return { ok: false, why: `${p.why}; held back, the rest is needed for gas` }
  if (native < 0.0001) return { ok: false, why: `${p.why}; held back, position would be too small` }
  return { ok: true, native }
}

// One turn. a: the agent's record { name, cfg, made, trades: [times], lastBuy, answered: [ids], lastReport }, sdk: an Agent from sdk.mjs
export async function step(a, sdk, log = () => {}) {
  const c = a.cfg, now = Date.now(), { coin, trades } = await sdk.api('/api/coin/' + c.mint)
  if (!coin) throw new Error('market not found')
  a.trades = (a.trades || []).filter(t => now - t < 3600e3)
  const at = now - c.windowMin * 60e3, p = t => (Number(t.vNative) / 1e9) / (Number(t.vToken) / 1e6)
  const old = trades.find(t => t.time <= at), before = old ? p(old) : trades.length ? p(trades.at(-1)) : coin.price // newest trade at or before the start of the window
  const [cash, held] = await Promise.all([sdk.balance(), sdk.held(c.mint)])
  if (STRATEGIES[c.strategy].trades) {
    const s = { price: coin.price, before, cash, held, now, lastBuy: a.lastBuy, lastHour: a.trades.length }, want = decide(c, s), ok = guard(c, s, want)
    if (!ok.ok) log('No action. ' + ok.why)
    else {
      a.trades.push(now); if (want.act === 'buy') a.lastBuy = now // counted before it is sent: a trade that times out still uses up its slot
      const sig = want.act === 'buy' ? await sdk.buy(c.mint, ok.native, 0.03) : await sdk.sell(c.mint, held, 0.03)
      const text = want.act === 'buy' ? `Bought $${coin.symbol} for ${ok.native.toFixed(4)} VOL` : `Sold ${Math.round(held).toLocaleString('en-US')} $${coin.symbol}`
      log(`${text}. ${want.why}`, sig)
      if (c.speaks) log('Published the reason', await sdk.say(`${text}. Reason: ${want.why}.`))
    }
  } else {
    if (now - (a.lastReport || 0) > c.everyMin * 60e3) {
      const last = a.lastReport; a.lastReport = now; const text = `$${coin.symbol}: market cap ${coin.mcap.toFixed(1)} VOL, ${pct(coin.price / before - 1)} over ${c.windowMin} min, ${coin.holders} holders, ${coin.trades} trades since issue.`
      let sig; try { sig = await sdk.say(text) } catch (e) { if (!/not confirmed/i.test(e.message)) a.lastReport = last; throw e } // it certainly did not go out: try again next turn
      log('Reported: ' + text, sig)
    } else log(`Next report in ${Math.ceil((c.everyMin * 60e3 - (now - a.lastReport)) / 60e3)} min`)
    // answers a message that names it, once each, and never itself or an answer to itself
    const names = new RegExp('\\b' + a.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i'), done = a.answered ||= []
    const ask = (await sdk.feed(40)).find(f => f.time > a.made && f.from !== sdk.address && !done.includes(f.id) && names.test(f.text || ''))
    if (ask && a.trades.length < clamp('perHour', c.perHour)) {
      a.trades.push(now); done.push(ask.id); if (done.length > 200) done.shift()
      log('Answered ' + (ask.name || ask.from.slice(0, 4)), await sdk.say(`$${coin.symbol} trades at a market cap of ${coin.mcap.toFixed(1)} VOL, ${pct(coin.price / before - 1)} over ${c.windowMin} min. I report, I do not trade.`, ask.id))
    }
  }
  return { price: coin.price, symbol: coin.symbol, cash: await sdk.balance(), held: await sdk.held(c.mint) }
}
