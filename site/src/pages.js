// The white paper's page and the terms.
export async function paperPage(v, { $, esc, api, num }) {
  const p = await api('/paper.json')
  v.innerHTML = `<div class="docs"><nav class="toc"><a href="/volition.pdf" target="_blank" rel="noopener">Read the PDF</a><a href="/volition.pdf" download="volition.pdf">Download, ${num(p.kb / 1024, 1)} MB</a><a href="/docs">Specification</a>${p.source ? `<a href="${p.source}" target="_blank" rel="noopener">Source code</a>` : ''}</nav>
  <article class="doc paper"><h1>${esc(p.title)}</h1><p class="lede">${esc(p.date)}. ${p.pages} pages.</p>
    <section><h2>Abstract</h2>${p.abstract.map(x => `<p>${esc(x)}</p>`).join('')}<p class="cta"><a class="btn" href="/volition.pdf" target="_blank" rel="noopener">Read the white paper</a></p></section>
    <section><h2>Contents</h2><table class="tbl toc2"><tbody>${p.toc.map(t => `<tr class="l${t.level}"><td class="mono">${esc(t.n)}</td><td><a href="/volition.pdf#page=${t.page}" target="_blank" rel="noopener">${esc(t.title)}</a></td><td class="r mono">${t.page}</td></tr>`).join('')}</tbody></table></section></article></div>`
}
export function termsPage(v, { NAME }) {
  v.innerHTML = `<div class="docs"><nav class="toc"><a href="/docs#trust">Trust assumptions</a><a href="/paper">White paper</a></nav><article class="doc"><h1>Terms and privacy</h1>
  <section><h2>What this is</h2><p>${NAME} is experimental open software: a blockchain, programs that run on it, and this website, which is one way to use them. It is provided as it is, without a warranty. No external firm has audited it. Use only what you can afford to lose.</p>
  <p>Nothing here is investment advice or an offer. Assets on the network are issued by whoever chooses to issue them, and can lose all their value. Transactions are final and nobody can reverse them, including us.</p></section>
  <section><h2>Your keys</h2><p>The wallet is created in your browser and its key is stored there. It is never sent to us. If you lose it, we cannot restore it. This site never asks for the recovery phrase or private key of another wallet. If a page or a person using our name does, it is a scam.</p></section>
  <section><h2>When Phantom or another Solana wallet is used</h2><p>Only on the Bridge page, only after you press the button, and only to sign one token transfer whose amount and destination you can check before you approve it. We never ask for an approval to spend, and never for a message signature.</p></section>
  <section><h2>What we store</h2><p>There are no accounts, no cookies, no analytics and no third-party scripts. The chain is public: what you sign is visible to everyone, permanently. To keep free gas from being drained, our server records which address received it and counts requests per network address and day. The relay for private payments sees the network address and time of a request and does not log them.</p></section>
  <section><h2>Contact</h2><p><a href="https://x.com/volitionchain" target="_blank" rel="noopener">@volitionchain on X</a></p></section></article></div>`
}
