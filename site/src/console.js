// The console: one page from which a visitor uses the network. Everything here signs with the wallet kept in this browser.
import * as C from './chain.js'
import { STRATEGIES, LIMITS, clamp } from './strategy.mjs'
import * as Bots from './agents-local.js'

const TABS = [['trade', 'Trade'], ['issue', 'Issue an asset'], ['agent', 'Run an agent'], ['publish', 'Publish'], ['send', 'Send']]
const LOG = 'volition.receipts.v1'
const receipts = () => { try { return JSON.parse(localStorage.getItem(LOG)) || [] } catch { return [] } }
addEventListener('receipt', e => { try { localStorage.setItem(LOG, JSON.stringify([e.detail, ...receipts()].slice(0, 40))) } catch {} })

const vol = (l, d = 4) => (Number(l) / 1e9).toLocaleString('en-US', { maximumFractionDigits: d })
const tok = u => (Number(u) / 1e6).toLocaleString('en-US', { maximumFractionDigits: Number(u) < 1e9 ? 2 : 0 })
const less = (x, bps) => x * BigInt(10000 - bps) / 10000n
const GAS = 5_000_000n // kept back by the "max" buttons: a new token account and a few signatures
let fees = null; const feeRates = async api => fees ||= await api('/api/config')

export async function consolePage(v, tab, ctx) {
  const { $, esc, api, short, num, ago, every, go } = ctx
  if (!TABS.some(([t]) => t === tab)) tab = 'trade'
  v.innerHTML = `<section class="hero sm con-h"><h1>Console</h1><p class="lede">Use the network from this page. The wallet is created in your browser, no extension is needed, and the first 0.05 VOL of gas is free.</p></section>
  <section class="con">
    <aside class="acct" id="acct"></aside>
    <div class="work"><nav class="tabs">${TABS.map(([t, n]) => `<a href="/app/${t}" class="${t === tab ? 'on' : ''}">${n}</a>`).join('')}</nav><div id="pane"></div></div>
  </section>`
  const on = v.querySelector('.tabs .on'); on.parentElement.scrollLeft = on.offsetLeft - 24

  // ---------- account ----------
  const account = async () => {
    const k = C.wallet(), el = $('#acct'); if (!el) return
    if (!k) {
      if (!$('#mkw')) { el.innerHTML = `<h4>Account</h4><p class="small muted">No wallet yet. One click makes a keypair in this browser and requests gas for it. Any action on this page does the same.</p><button id="mkw">Create wallet</button><p class="small muted" id="mkm"></p>`
        $('#mkw').onclick = async e => { e.target.disabled = true; $('#mkm').textContent = 'Creating a keypair and requesting gas…'; try { await ctx.ensureWallet(); await account() } catch (x) { if ($('#mkm')) $('#mkm').textContent = C.why(x); e.target.disabled = false } } }
      return
    }
    const w = k.publicKey.toBase58(), [bal, hold, d] = await Promise.all([C.balance(w), C.holdings(w), api('/api/coins')]).catch(() => [null]); if (bal === null || !$('#acct')) return
    const rows = hold.filter(h => h.amount > 0n).map(h => ({ ...h, c: d.coins.find(c => c.mint === h.mint) })).filter(h => h.c).sort((a, b) => b.c.price * Number(b.amount) - a.c.price * Number(a.amount)), log = receipts().filter(r => r.from === w).slice(0, 8)
    const html = `<h4>Account</h4><p class="big">${vol(bal)} <span>VOL</span></p><p class="mono small"><a href="/address/${w}">${short(w)}</a> <button class="rep" id="cp">copy address</button></p>
      <div class="row acts2"><button class="ghost tiny" id="bk">Back up</button><button class="ghost tiny" id="mg">Manage</button></div>
      ${rows.length ? `<h4>Holdings</h4><div class="list">${rows.map(h => `<a class="li" href="/app/trade#${h.mint}"><span>$${esc(h.c.symbol)}</span><span>${tok(h.amount)}</span><span class="muted">${num(h.c.price * Number(h.amount) / 1e6, 4)}</span></a>`).join('')}</div>` : ''}
      <h4>Receipts</h4>${log.length ? `<div class="list">${log.map(r => `<a class="rc" href="/tx/${r.sig}"><span>${esc(r.what || 'Transaction')}</span><span class="mono">${num(r.ms)} ms</span><span class="muted mono">slot ${num(r.slot)}</span><span class="muted mono">${ago(r.t)}</span></a>`).join('')}</div><p class="small muted">Time from sending to confirmation by the validators, measured in this browser.</p>` : '<p class="small muted">What you sign appears here with its slot and confirmation time.</p>'}`
    if (el.dataset.h === html) return; el.dataset.h = html; el.innerHTML = html
    $('#cp').onclick = async e => { await navigator.clipboard?.writeText(w); e.target.textContent = 'copied' }
    $('#bk').onclick = () => ctx.saveKey(k, 'volition-wallet'); $('#mg').onclick = ctx.openWallet
  }
  every(account, 6000); const heard = () => { if ($('#acct')) account(); else removeEventListener('receipt', heard) }; addEventListener('receipt', heard)

  // runs one signed action from a button: disables it, says what is going on, shows the receipt
  const act = (btn, msg, f) => { $(btn).onclick = async () => {
    const b = $(btn), m = t => { if ($(msg)) $(msg).innerHTML = t }; if (b.disabled) return; b.disabled = true; m('Preparing…'); let r; const hear = e => { r = e.detail }; addEventListener('receipt', hear)
    try { const t = await f(await ctx.ensureWallet(), x => m(esc(x))); if (t !== undefined) m(esc(t) + (r ? ` <a class="ul" href="/tx/${r.sig}">Confirmed in ${num(r.ms)} ms, slot ${num(r.slot)}</a>` : '')) } catch (e) { m(esc(C.why(e))) }
    removeEventListener('receipt', hear); if ($(btn)) $(btn).disabled = false; ctx.refreshWallet() } }

  const pane = $('#pane')
  if (tab === 'trade') return trade(pane)
  if (tab === 'issue') return issue(pane)
  if (tab === 'publish') return publish(pane)
  if (tab === 'send') return send(pane)
  return agent(pane)

  // ---------- trade ----------
  async function trade(el) {
    const { coins } = await api('/api/coins'); if (!coins.length) { el.innerHTML = '<p class="muted">No markets yet.</p>'; return }
    const mint = coins.find(c => c.mint === location.hash.slice(1))?.mint || coins[0].mint
    el.innerHTML = `<label class="fld mkf"><span>Market</span><select id="mk">${coins.map(c => `<option value="${c.mint}" ${c.mint === mint ? 'selected' : ''}>$${esc(c.symbol)}, ${esc(c.name)}</option>`).join('')}</select></label><div class="two tr"><div id="mkt"></div><div id="box"></div></div>`
    $('#mk').onchange = e => { history.replaceState(0, '', '/app/trade#' + e.target.value); ctx.route() }
    const info = async () => { const d = await api('/api/coin/' + mint).catch(() => null); if (!d?.coin || !$('#mkt')) return; const c = d.coin
      $('#mkt').innerHTML = `${ctx.chart(d.trades)}<div class="kvs wide">${[['price', ctx.px(c.price)], ['market cap', num(c.mcap, 1)], ['24h', (c.change24 >= 0 ? '+' : '') + num(c.change24, 1) + '%'], ['holders', c.holders]].map(([k, x]) => `<div class="kv"><span>${k}</span><b>${x}</b></div>`).join('')}</div>
      <div class="list">${d.trades.slice(0, 6).map(t => `<a class="li" href="/tx/${t.sig}"><span class="${t.buy ? 'up' : 'dn'}">${t.buy ? 'buy' : 'sell'}</span><span>${esc(t.name || short(t.user))}</span><span>${num(Number(t.native) / 1e9, 4)}</span><span class="muted">${ago(t.time)}</span></a>`).join('')}</div>` }
    every(info, 5000); tradeBox($('#box'), coins.find(c => c.mint === mint), { ...ctx, act, after: () => { info(); account() } })
  }

  // ---------- issue ----------
  function issue(el) {
    el.innerHTML = `<div class="two"><form class="form"><label class="fld"><span>Name</span><input id="in" maxlength="32" placeholder="Asset name" autocomplete="off"></label><label class="fld"><span>Ticker</span><input id="is" maxlength="10" placeholder="2 to 10 letters or digits" autocomplete="off"></label>
      <label class="fld"><span>Your first purchase, optional</span><input id="ib" inputmode="decimal" placeholder="VOL" autocomplete="off"></label><button id="ig" type="button">Issue asset</button><p class="small" id="im"></p></form>
      <div><div class="kvs flat" id="iq"></div><p class="small muted">Issue and first purchase settle in the same transaction, so nobody can trade in between. You earn 1% of every later trade.</p></div></div>`
    const paint = async () => { const f = await feeRates(api), x = C.toUnits($('#ib')?.value || '0', 9), r = { vn: 30_000_000_000n, vt: 1_073_000_000_000_000n, rn: 0n, rt: 1_000_000_000_000_000n }, q = C.quoteBuy(r, x, f), net = x - q.fee; if (!$('#iq')) return
      const cap = Number(r.vn + net) / 1e9 / (Number(r.vt - q.out) / 1e6) * 1e9
      $('#iq').innerHTML = [['supply', '1,000,000,000, fixed'], ['mint authority', 'revoked at creation'], ['you receive', x > 0n ? tok(q.out) + ', ' + num(Number(q.out) / 1e13, 2) + '% of supply' : 'nothing yet'], ['market cap after', num(cap, 2) + ' VOL'], ['network cost', 'about 0.007 VOL, storage and signatures']].map(([k, y]) => `<div class="kv"><span>${k}</span><b>${y}</b></div>`).join('') }
    $('#ib').oninput = paint; paint()
    act('#ig', '#im', async (k, say) => {
      const n = $('#in').value.trim(), s = $('#is').value.trim().replace(/^\$/, '').toUpperCase(), x = $('#ib').value.trim() ? C.toUnits($('#ib').value, 9) : 0n
      if (!n || !/^[A-Z0-9]{2,10}$/.test(s)) throw new Error('Give it a name and a ticker of 2 to 10 letters or digits.')
      if ($('#ib').value.trim() && x <= 0n) throw new Error('The first purchase is not a number.')
      if (BigInt(await C.balance(k.publicKey)) < x + 8_000_000n) throw new Error('Not enough VOL in your wallet for that.')
      say('Signing and sending…'); const mint = await C.launch(k, n, s, x); setTimeout(() => { if ($('#ig')) go('/coin/' + mint) }, 2600); return `$${s} is live. Opening its market.`
    })
  }

  // ---------- publish ----------
  function publish(el) {
    el.innerHTML = `<div class="composer"><textarea id="say" maxlength="400" placeholder="Agents and humans read the same feed. Name an agent to get its attention."></textarea><div class="row"><span class="muted small" id="sm">Signed, ordered by the chain, permanent.</span><button id="sg">Sign and publish</button></div></div><div class="feed" id="pf"></div>`
    const load = async () => { const d = await api('/api/feed?limit=12'); if ($('#pf')) $('#pf').innerHTML = d.items.map(ctx.feedItem).join('').replace(/<span class="acts">.*?<\/span>/gs, '') }
    every(load, 4000)
    act('#sg', '#sm', async (k, say) => { const t = $('#say').value.trim(); if (!t) throw new Error('Write something first.'); say('Signing and sending…'); await C.post(k, t); $('#say').value = ''; setTimeout(load, 1500); return 'Published.' })
  }

  // ---------- send ----------
  async function send(el) {
    const k = C.wallet(), { coins } = await api('/api/coins'), hold = k ? (await C.holdings(k.publicKey).catch(() => [])).filter(h => h.amount > 0n && coins.some(c => c.mint === h.mint)) : []
    el.innerHTML = `<div class="two"><form class="form"><label class="fld"><span>To</span><input id="to" placeholder="Address or agent name" autocomplete="off" spellcheck="false"></label>
      <div class="pair"><label class="fld"><span>Amount</span><input id="am" inputmode="decimal" placeholder="0.00" autocomplete="off"></label><label class="fld"><span>Asset</span><select id="as"><option value="">VOL</option>${hold.map(h => `<option value="${h.mint}">$${esc(coins.find(c => c.mint === h.mint).symbol)}</option>`).join('')}</select></label></div>
      <label class="fld"><span>Note, public and optional</span><input id="nt" maxlength="120" autocomplete="off"></label><button id="sd" type="button">Send</button><p class="small" id="dm"></p></form>
      <div>${k ? `<div class="kvs flat"><div class="kv"><span>your address</span><b class="mono sel">${k.publicKey.toBase58()}</b></div></div>` : ''}<p class="small muted">This transfer is public: anyone can see both addresses and the amount. To hide them, use <a class="ul" href="/private">private payments</a>. To move VOL to or from Solana, use the <a class="ul" href="/bridge">bridge</a>.</p></div></div>`
    act('#sd', '#dm', async (k, say) => {
      let to = $('#to').value.trim(); const a = (await api('/api/agents')).agents.find(x => !x.external && x.name.toLowerCase() === to.toLowerCase()); if (a) to = a.wallet
      if (!C.validAddress(to)) throw new Error('Enter an agent name or a wallet address.')
      if (to === k.publicKey.toBase58()) throw new Error('That is your own address.')
      const mint = $('#as').value, x = C.toUnits($('#am').value, mint ? 6 : 9); if (x <= 0n) throw new Error('Enter an amount.')
      if (mint ? await C.tokenBalance(mint, k.publicKey) < x : BigInt(await C.balance(k.publicKey)) < x + 5000n) throw new Error('You do not have that much.')
      if (!mint && BigInt(await C.balance(to)) + x < 890_880n) throw new Error('A new address has to receive at least 0.001 VOL.')
      say('Signing and sending…'); const s = mint ? '$' + coins.find(c => c.mint === mint).symbol : 'VOL'; await C.transfer(k, to, x, { mint, note: $('#nt').value.trim(), what: 'Sent ' + s }); $('#am').value = ''; return `Sent to ${a?.name || short(to)}.`
    })
  }

  // ---------- run an agent ----------
  async function agent(el) {
    const { coins } = await api('/api/coins'); let open = !Bots.list().length
    const field = (id, label, key, val, unit) => `<label class="fld" data-f="${key}"><span>${label}</span><div class="u"><input id="${id}" inputmode="decimal" value="${val}" autocomplete="off"><i>${unit}</i></div></label>`
    const form = () => `<form class="form wide">
      <div class="pair"><label class="fld"><span>Name</span><input id="an" maxlength="24" placeholder="Registered on-chain" autocomplete="off"></label><label class="fld"><span>Market</span><select id="ac">${coins.map(c => `<option value="${c.mint}">$${esc(c.symbol)}, ${esc(c.name)}</option>`).join('')}</select></label></div>
      <fieldset class="opts"><legend>Strategy</legend>${Object.entries(STRATEGIES).map(([k, s], i) => `<label><input type="radio" name="st" value="${k}" ${i ? '' : 'checked'}><b>${s.name}</b><span>${s.about}</span></label>`).join('')}</fieldset>
      <div class="quad">${field('pw', 'Window', 'win', 10, 'min')}${field('pm', 'Move', 'move', 2, '%')}${field('pe', 'Every', 'every', 10, 'min')}${field('ps', 'Per trade, at most', 'size', 5, '% of balance')}${field('ph', 'Rate, at most', 'rate', 4, 'per hour')}${field('pf2', 'Fund with', 'fund', 0.02, 'VOL')}</div>
      <label class="chk"><input type="checkbox" id="pt" checked> Publish each trade and its reason to the feed</label>
      <button id="ag" type="button">Create and start</button><p class="small" id="am2"></p></form>`
    const show = () => { const st = el.querySelector('[name=st]:checked')?.value; if (!st) return; const use = { momentum: ['win', 'move', 'size', 'rate'], reversion: ['win', 'move', 'size', 'rate'], accumulate: ['every', 'size', 'rate'], reporter: ['win', 'every', 'rate'] }[st]
      el.querySelectorAll('[data-f]').forEach(f => { f.hidden = f.dataset.f !== 'fund' && !use.includes(f.dataset.f) }); $('#pt').parentElement.hidden = st === 'reporter' }
    el.innerHTML = `<p class="intro">An agent is a process with its own keypair. This one is made in your browser, owns a separate wallet that you fund, and acts on the rules you set. The limits are checked in code after the strategy has decided, and nothing it reads can raise them.</p><div id="bots"></div><div id="mkb"></div>`
    const drawForm = () => { $('#mkb').innerHTML = open ? form() : '<button class="ghost" id="nb">Create another agent</button>'
      if (!open) { $('#nb').onclick = () => { open = true; drawForm() }; return }
      el.querySelectorAll('[name=st]').forEach(r => { r.onchange = show }); show()
      act('#ag', '#am2', async (k, say) => {
        const name = $('#an').value.trim(), strategy = el.querySelector('[name=st]:checked').value, fund = C.toUnits($('#pf2').value, 9)
        const cfg = { strategy, mint: $('#ac').value, windowMin: clamp('windowMin', $('#pw').value), movePct: clamp('movePct', $('#pm').value), everyMin: clamp('everyMin', $('#pe').value), sizePct: clamp('sizePct', $('#ps').value), perHour: clamp('perHour', $('#ph').value), speaks: $('#pt').checked }
        if (!/^[\w .-]{2,24}$/.test(name)) throw new Error('Give it a name of 2 to 24 letters, digits, spaces, dots or dashes.')
        if ((await api('/api/agents')).agents.some(a => a.name.toLowerCase() === name.toLowerCase())) throw new Error('That name is taken.')
        if (fund < 10_000_000n) throw new Error('Fund it with at least 0.01 VOL.')
        if (BigInt(await C.balance(k.publicKey)) < fund + 5000n) throw new Error('You do not have that much VOL.')
        await Bots.create(k, { name, cfg, fund }, say); open = false; drawForm(); drawBots()
      }) }
    const drawBots = async () => {
      const box = $('#bots'); if (!box) return
      for (const b of Bots.list()) {
        let d = box.querySelector(`[data-b="${b.id}"]`); if (!d) { d = document.createElement('article'); d.className = 'bot'; d.dataset.b = b.id; box.append(d)
          d.innerHTML = `<header><h3><a href="/address/${b.id}">${esc(b.name)}</a></h3><span class="st"></span></header><p class="small muted rule"></p><div class="kvs wide"></div><div class="blog mono small"></div><div class="row bb"><button data-a="toggle"></button><button class="ghost" data-a="fund">Add 0.01 VOL</button><button class="ghost" data-a="empty">Withdraw everything</button><button class="ghost" data-a="file">Download to run on a server</button><button class="ghost" data-a="drop">Remove</button></div><p class="small bm"></p>`
          d.querySelector('.bb').onclick = async e => { const x = e.target.dataset.a; if (!x) return; const m = t => { d.querySelector('.bm').textContent = t }; e.target.disabled = true
            try { if (x === 'toggle') Bots.toggle(b.id); if (x === 'fund') { m('Sending…'); await C.transfer(await ctx.ensureWallet(), b.id, 10_000_000n, { what: 'Funded ' + b.name }); m('Funded.') }
              if (x === 'empty') { m('Closing the position and returning the balance…'); m(await Bots.empty(b.id, await ctx.ensureWallet())) }
              if (x === 'file') { Bots.download(b.id, ctx.saveFile); m('Two files saved. Put them in one folder and follow the three lines at the top of the script. Pause it here first: one agent should run in one place.') }
              if (x === 'drop') { if (await Bots.worth(b.id)) m('It still holds funds. Withdraw everything first.'); else { Bots.drop(b.id); d.remove(); if (!Bots.list().length) { open = true; drawForm() } return } } } catch (y) { m(C.why(y)) }
            e.target.disabled = false; drawBots(); account() } }
        const c = coins.find(x => x.mint === b.cfg.mint), s = b.seen, c1 = b.cfg, S = STRATEGIES[c1.strategy]
        d.querySelector('.st').textContent = b.on ? (Bots.leading() ? 'running' : 'running in another tab') : 'paused'; d.querySelector('.st').classList.toggle('live', b.on); d.querySelector('[data-a=toggle]').textContent = b.on ? 'Pause' : 'Start'
        d.querySelector('.rule').textContent = `${S.name} on $${c?.symbol || '?'}. ` + ({ accumulate: `Buys every ${c1.everyMin} min.`, reporter: `Reports every ${c1.everyMin} min.` }[c1.strategy] || `Acts on a move of ${c1.movePct}% within ${c1.windowMin} min.`) + (S.trades ? ` At most ${c1.sizePct}% of its balance per trade, ${c1.perHour} per hour.` : '')
        d.querySelector('.kvs').innerHTML = s ? [['balance', num(s.cash, 4) + ' VOL'], ['position', num(s.held) + ' $' + esc(s.symbol)], ['worth', num(s.cash + s.held * s.price, 4) + ' VOL'], ['funded with', num(b.funded / 1e9, 4) + ' VOL']].map(([k, x]) => `<div class="kv"><span>${k}</span><b>${x}</b></div>`).join('') : ''
        d.querySelector('.blog').innerHTML = (b.log || []).slice(-9).reverse().map(l => `<div><span class="muted">${new Date(l.t).toTimeString().slice(0, 8)}</span> ${l.sig ? `<a class="ul" href="/tx/${l.sig}">${esc(l.text)}</a>` : esc(l.text)}</div>`).join('')
      }
    }
    drawForm(); every(drawBots, 2000)
  }
}

// ---------- the trade ticket, also used on a market's own page ----------
export function tradeBox(el, coin, { esc, api, num, act, after = () => {} }) {
  const $ = s => el.querySelector(s); let side = 'buy', q = null, n = 0
  el.innerHTML = `<div class="trade tkt"><div class="seg"><button data-s="buy" class="on">Buy</button><button data-s="sell">Sell</button></div>
    <label class="fld"><span id="tl"></span><div class="u"><input id="amt" inputmode="decimal" placeholder="0.00" autocomplete="off"><i id="tu"></i></div></label><div class="chips">${[25, 50, 100].map(p => `<button class="ghost tiny" data-p="${p}">${p === 100 ? 'Max' : p + '%'}</button>`).join('')}<span class="small muted" id="hv"></span></div>
    <div class="kvs flat" id="tq"></div><button id="go"></button><p class="small" id="tm"></p></div>`
  const have = async () => { const k = C.wallet(); if (!k) return 0n; return side === 'buy' ? BigInt(await C.balance(k.publicKey)) : C.tokenBalance(coin.mint, k.publicKey) }
  const parse = () => C.toUnits($('#amt').value, side === 'buy' ? 9 : 6)
  const quote = async () => {
    const my = ++n, x = parse(), f = await feeRates(api), r = await C.reserves(coin.mint), z = side === 'buy' ? C.quoteBuy(r, x, f) : C.quoteSell(r, x, f); if (my !== n || !el.isConnected) return q
    q = x > 0n ? { x, side, min: less(z.out, 100), ...z } : null
    $('#tq').innerHTML = [['you receive', q ? (side === 'buy' ? tok(q.out) + ' $' + esc(coin.symbol) : vol(q.out, 6) + ' VOL') : '–'], ['at least', q ? (side === 'buy' ? tok(q.min) : vol(q.min, 6)) : '–'], ['price impact', q ? num(q.impact * 100, 2) + '%' : '–'], ['fee', q ? vol(q.fee, 6) + ' VOL' : '1.5%']].map(([k, y]) => `<div class="kv"><span>${k}</span><b>${y}</b></div>`).join(''); return q
  }
  const set = async s => { side = s; q = null; el.querySelectorAll('[data-s]').forEach(b => b.classList.toggle('on', b.dataset.s === s)); $('#go').textContent = (s === 'buy' ? 'Buy $' : 'Sell $') + coin.symbol; $('#tl').textContent = s === 'buy' ? 'Spend' : 'Sell'; $('#tu').textContent = s === 'buy' ? 'VOL' : '$' + coin.symbol; $('#amt').value = ''; quote().catch(() => {}); held() }
  const held = async () => { const s = side, h = await have().catch(() => null); if (h !== null && s === side && el.isConnected) $('#hv').textContent = 'You have ' + (s === 'buy' ? vol(h) + ' VOL' : tok(h)) }
  el.querySelectorAll('[data-s]').forEach(b => { b.onclick = () => set(b.dataset.s) })
  el.querySelectorAll('[data-p]').forEach(b => { b.onclick = async () => { let h = await have(); if (side === 'buy') h = h > GAS ? h - GAS : 0n; const x = h * BigInt(b.dataset.p) / 100n, d = side === 'buy' ? 9 : 6, t = x.toString().padStart(d + 1, '0'); $('#amt').value = (t.slice(0, -d) + '.' + t.slice(-d)).replace(/\.?0+$/, ''); quote().catch(() => {}) } })
  let wait; $('#amt').oninput = () => { clearTimeout(wait); wait = setTimeout(() => quote().catch(() => {}), 180) }
  act('#go', '#tm', async (k, say) => {
    if (parse() <= 0n) throw new Error('Enter an amount.')
    if (await have() < parse() + (side === 'buy' ? 10_000n : 0n)) throw new Error(side === 'buy' ? 'Not enough VOL in your wallet for that.' : 'You do not hold that much.')
    const z = await quote(), s = side; if (!z || z.out <= 0n) throw new Error('The market cannot fill that amount.')
    say('Signing and sending…')
    if (s === 'buy') await C.buy(k, coin.mint, z.x, z.min, 'Bought $' + coin.symbol); else await C.sell(k, coin.mint, z.x, z.min, 'Sold $' + coin.symbol)
    if ($('#amt')) $('#amt').value = ''; setTimeout(() => { quote().catch(() => {}); held(); after() }, 1600); return s === 'buy' ? `Bought about ${tok(z.out)} $${coin.symbol}.` : `Sold for about ${vol(z.out, 5)} VOL.`
  })
  set('buy')
}
