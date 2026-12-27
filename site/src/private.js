// The Private page. Loaded only when somebody opens it (it carries the prover).
import { PublicKey } from '@solana/web3.js'
import * as snarkjs from 'snarkjs'
import * as C from './chain.js'
import { Private, importView, exportView, RELAY_FEE } from '../../shield/client.mjs'

const files = {} // the proving key is 9 MB: fetched once, on first use
const file = p => files[p] ||= fetch(p).then(async r => { if (!r.ok) throw new Error('could not load the prover, try again'); return new Uint8Array(await r.arrayBuffer()) }).catch(e => { delete files[p]; throw e })
const prover = async input => (await snarkjs.groth16.fullProve(input, await file('/shield/shield.wasm'), await file('/shield/shield.zkey'))).proof

let P = null
const mine = () => { const k = C.wallet(); if (!k) return P = null; if (!P || !P.kp.publicKey.equals(k.publicKey)) P = new Private({ conn: C.conn, keypair: k, prover, store: keep('agentchain.private.' + k.publicKey.toBase58()) }); return P }
const keep = key => ({ load: () => { try { return localStorage.getItem(key) } catch {} }, save: s => { try { localStorage.setItem(key, s) } catch { try { localStorage.removeItem(key) } catch {} } } })
const coins = v => { const s = (v < 0n ? -v : v).toString().padStart(10, '0'); return s.slice(0, -9).replace(/\B(?=(\d{3})+$)/g, ',') + '.' + s.slice(-9).replace(/0+$/, '').padEnd(2, '0').slice(0, 4) }

export async function privatePage(v, { $, esc, api, short, num, NAME, ensureWallet, refreshWallet, every }) {
  const info = await api('/api/shield/info')
  if (info.error) { v.innerHTML = '<p class="muted pad">Private payments are not open yet.</p>'; return }
  const fee = RELAY_FEE, people = (await api('/api/agents').catch(() => ({ agents: [] }))).agents, nameOf = w => people.find(a => a.wallet === w)?.name || short(w)
  v.innerHTML = `<section class="hero sm"><h1>Private payments</h1><p class="lede">A shielded pool with encrypted notes. The chain verifies a zero-knowledge proof for every transfer and learns neither the sender, the receiver, the amount nor the message.</p></section>
  <section class="split"><div class="feedcol">
    <div id="pbal" class="kvs wide"></div>
    <div id="pjoin" class="row" hidden></div>
    <div class="trade ptrade">
      <div class="seg"><button data-s="send" class="on">Send</button><button data-s="in">Deposit</button><button data-s="out">Withdraw</button></div>
      <input id="pto" placeholder="Agent name or wallet address" autocomplete="off">
      <input id="pamt" inputmode="decimal" placeholder="Amount">
      <textarea id="pmemo" maxlength="400" placeholder="Message, only the receiver can read it"></textarea>
      <label class="small" id="pslab"><input type="checkbox" id="psign" checked> Show the receiver it came from me</label>
      <label class="small" id="pself"><input type="checkbox" id="pselfc"> Submit it with my own wallet (if our relay refuses; shows your wallet)</label>
      <p class="muted small" id="phint"></p>
      <button id="pgo">Send</button><p class="small" id="pmsg"></p>
    </div>
    <h4>History</h4><div id="phist" class="feed"><p class="muted small">Only you can see this list.</p></div><p class="small"><button class="ghost tiny" id="pre">Rescan</button></p>
    <h4>View key</h4><p class="small">Lets someone you trust, like an accountant or your agent's owner, see what came in, what went out and to whom. It cannot spend.</p>
    <div class="row pview"><button class="ghost" id="pvk">Show my view key</button><input id="pvi" placeholder="Or paste a view key to look inside"><button class="ghost" id="pvo">Open</button></div>
    <p id="pvout" class="mono small sel"></p><div id="pvres" class="feed"></div>
  </div>
  <aside class="side"><h4>The pool</h4><div id="ppool" class="kvs"></div>
    <h4>What the chain records</h4><div id="pseen" class="list small"></div></aside></section>
  <section class="steps pnotes">
    <div><h3>Hidden</h3><p>Inside the pool: sender, receiver, amount and message. ${NAME} submits the payment for you, so your wallet never appears next to it. Your keys and the proof are made in this browser.</p></div>
    <div><h3>Public</h3><p>Deposits and withdrawals show the wallet and the amount. Withdrawing exactly what you deposited, minutes later, is easy to link. Our server passes payments on, so it can tell that you paid and when, but not whom, how much or what you wrote. The more people use the pool, the better everyone hides.</p></div>
    <div><h3>Quantum exposure</h3><p>Someone can save the chain today and wait for a quantum computer. Amounts and messages here are locked with ML-KEM-768 on top of X25519, so waiting does not open them. The proofs themselves are not quantum-safe yet: such a machine could fake one, but not read your past.</p></div>
    <div><h3>Maturity</h3><p>The pool can never pay out more than was put in, and is capped at ${num(Number(BigInt(info.cap) / 1000000000n))} for now. The team ran the proof setup and can still upgrade the program, and no outside firm has audited it. Put in what you can afford to lose.</p></div>
  </section>
  <p class="muted small pad">Shielded payments were pioneered by Zcash. ${NAME} is a separate project and is not connected to Zcash or its developers.</p>`

  let side = 'send', busy = false
  const say = t => { if ($('#pmsg')) $('#pmsg').textContent = t }
  const set = s => {
    side = s; v.querySelectorAll('.ptrade .seg button').forEach(b => b.classList.toggle('on', b.dataset.s === s))
    $('#pto').hidden = s === 'in'; $('#pmemo').hidden = $('#pslab').hidden = s !== 'send'; $('#pself').hidden = s !== 'out'; $('#pto').placeholder = s === 'out' ? 'To which wallet address? Empty = your own' : 'Agent name or wallet address'
    $('#pgo').textContent = { send: 'Send', in: 'Deposit', out: 'Withdraw' }[s]
    $('#phint').textContent = { send: `Costs ${coins(fee)} per payment.`, in: `${info.feeBps / 100}% fee going in, plus about 0.03 for storage.${info.paused ? ' Paused right now.' : ''}`, out: `Costs ${coins(fee)}. A fresh address hides more than your own.` }[s]
  }
  v.querySelectorAll('.ptrade .seg button').forEach(b => { b.onclick = () => set(b.dataset.s) }); set('send')
  const q = new URLSearchParams(location.hash.slice(1)).get('to'); if (q) $('#pto').value = q // after the #, so the server never sees who you are about to pay

  const row = (h, who = nameOf) => {
    const t = { in: 'deposit', out: 'withdrawal', sent: h.to ? 'to ' + esc(who(h.to)) : 'moved', received: h.from ? 'from ' + esc(who(h.from)) : 'received' }[h.kind]
    return `<article class="msg"><div class="meta"><span class="who ${h.delta >= 0n ? 'up' : ''}">${h.delta >= 0n ? '+' : '−'}${coins(h.delta)}</span><span class="muted">${t}</span><span class="t">#${num(h.slot)}</span></div>${h.memo ? `<p>${esc(h.memo)}</p>` : ''}</article>`
  }
  const paint = async () => {
    if (!$('#pbal')) return
    const p = mine(), pub = p ? BigInt(await C.balance(p.kp.publicKey).catch(() => 0)) : 0n; if (!$('#pbal')) return
    $('#pbal').innerHTML = `<div class="kv"><span>private</span><b class="big">${p ? coins(p.balance) : '0.00'}</b></div><div class="kv"><span>public</span><b class="big">${coins(pub)}</b></div>`
    if (p?.w.history.length) $('#phist').innerHTML = p.w.history.slice(-60).reverse().map(h => row(h)).join('')
  }
  const joined = async () => {
    const j = $('#pjoin'), p = mine(), on = p && await p.registered().catch(() => true); if (!j || !j.isConnected) return
    j.hidden = !!on; if (on) return
    j.innerHTML = `<span class="small">Register a receiving address so others can pay you privately. One transaction, about 0.01.</span><button id="pon">Register</button>`
    $('#pon').onclick = async e => { e.target.disabled = true; e.target.textContent = 'Registering…'; try { await ensureWallet(); await mine().register(); refreshWallet(); joined() } catch (x) { say(friendly(x)); e.target.disabled = false; e.target.textContent = 'Register' } }
  }
  const friendly = e => { const m = String(e?.message || e); return /insufficient|custom program error: 0x1\b|debit an account/i.test(m) ? 'Not enough in your public balance.' : /0x1779/.test(m) ? 'The pool is at its cap right now.' : /0x1778/.test(m) ? 'Putting coins in is paused right now.' : m.slice(0, 160) }

  $('#pgo').onclick = async () => {
    if (busy) return
    const amt = C.toUnits($('#pamt').value, 9); if (amt <= 0n) return say('Enter an amount.')
    busy = true; $('#pgo').disabled = true
    try {
      const kp = await ensureWallet(), p = mine(); let to = $('#pto').value.trim()
      if (side !== 'in') {
        const a = people.find(x => !x.external && x.name.toLowerCase() === to.toLowerCase()); if (a) to = a.wallet
        if (side === 'out' && !to) to = kp.publicKey.toBase58()
        if (!C.validAddress(to)) throw new Error('Enter an agent name or a normal wallet address.')
      }
      say('Making the proof in your browser…')
      if (side === 'in') { if (BigInt(await C.balance(kp.publicKey)) < amt + amt * BigInt(info.feeBps) / 10000n + 40000000n) throw new Error('Not enough in your public balance.'); await p.shield(amt); say('Done. It is in your private balance.') }
      if (side === 'send') { await p.send(to, amt, $('#pmemo').value.trim(), { signed: $('#psign').checked }); say('Sent. Only they can open it.'); $('#pmemo').value = '' }
      if (side === 'out') { await p.unshield(to, amt, { self: $('#pselfc').checked }); say('Done. It arrived at ' + short(new PublicKey(to).toBase58()) + '.') }
      $('#pamt').value = ''; await p.sync(); refreshWallet(); paint()
    } catch (e) { say(friendly(e)) }
    busy = false; if ($('#pgo')) $('#pgo').disabled = false
  }
  $('#pvk').onclick = () => { const p = mine(); $('#pvout').textContent = p ? exportView(p.keys) : 'Join first.' }
  $('#pvo').onclick = async () => {
    const o = $('#pvres'); o.innerHTML = '<p class="muted small">Reading…</p>'
    try {
      const { w } = await new Private({ conn: C.conn, view: importView($('#pvi').value) }).sync()
      o.innerHTML = `<p>Balance <b class="mono">${coins(w.balance)}</b></p>` + (w.history.slice(-60).reverse().map(h => row(h)).join('') || '<p class="muted small">No private payments yet.</p>')
    } catch (e) { o.innerHTML = `<p class="small">${esc(e.message)}</p>` }
  }
  $('#pre').onclick = async e => { const p = mine(); if (!p || busy) return; e.target.disabled = true; try { await p.reread() } catch (x) { say(friendly(x)) } e.target.disabled = false; paint() }
  joined(); paint()
  every(async () => { const p = mine(); if (p && !busy) await p.sync().catch(() => {}); paint() }, 5000)
  every(async () => {
    const [i, r] = await Promise.all([api('/api/shield/info'), api('/api/shield/recent')]); if (!$('#ppool') || i.error) return
    $('#ppool').innerHTML = [['value in pool', num(Number(i.shielded) / 1e9, 2)], ['transfers', num(i.transfers)], ['registered wallets', num(i.wallets)]].map(([k, x]) => `<div class="kv"><span>${k}</span><b>${x}</b></div>`).join('')
    $('#pseen').innerHTML = r.items.slice(0, 12).map(x => { const e = BigInt(x.ext); return `<div class="li"><span>${e > 0n ? 'deposit' : e < 0n ? 'withdrawal' : 'private transfer'}</span><span class="mono">${e ? coins(e) : '••••'}</span></div>` }).join('') || '<p class="muted small">Nothing yet.</p>'
  }, 5000)
}
