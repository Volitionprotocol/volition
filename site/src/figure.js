// The ledger, drawn: every plate is one real block in the shape of the mark. The newest one lands on top.
const V = [[[0, 0], [66, 0], [113, 94], [80, 160]], [[96, 160], [176, 0], [242, 0], [162, 160]]].map(q => q.map(([x, y]) => [x - 121, y - 80]))
const N = 44, GAP = 4.4, THICK = 2.5, INK = '#0b0c0e', PAPER = '#ffffff', LIVE = '#e8440a'
export function ledger(cv, onBlock) {
  const g = cv.getContext('2d'), still = matchMedia('(prefers-reduced-motion: reduce)').matches
  let plates = [], queue = [], drop = 1, seen = 0, W = 0, H = 0, S = 1, mx = 0, ang = .2, last = performance.now()
  const size = () => { const r = cv.getBoundingClientRect(), d = Math.min(2, devicePixelRatio || 1); W = r.width; H = r.height; cv.width = W * d; cv.height = H * d; g.setTransform(d, 0, 0, d, 0, 0); S = Math.min(W / 290, H / 335) }
  const P = (x, y, z) => { const c = Math.cos(ang), s = Math.sin(ang); return [W / 2 + (x * c - y * s) * S, H * .56 + ((x * s + y * c) * .74 - z * .67) * S] }
  const poly = (q, z) => { g.beginPath(); q.forEach(([x, y], i) => { const [a, b] = P(x, y, z); i ? g.lineTo(a, b) : g.moveTo(a, b) }); g.closePath() }
  function plate(z, fill, stroke, w) {
    g.lineWidth = w; g.strokeStyle = stroke; g.lineJoin = 'round'
    for (const q of V) {
      for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4]; g.beginPath(); [[a, z - THICK], [b, z - THICK], [b, z], [a, z]].forEach(([p, h], k) => { const [x, y] = P(p[0], p[1], h); k ? g.lineTo(x, y) : g.moveTo(x, y) }); g.closePath(); g.fillStyle = PAPER; g.fill(); g.stroke() }
      poly(q, z); g.fillStyle = fill; g.fill(); g.stroke()
    }
  }
  function draw() {
    g.clearRect(0, 0, W, H); if (!plates.length) return
    const e = 1 - Math.pow(1 - drop, 3), n = plates.length
    plates.forEach((b, i) => { // 0 = oldest
      const top = i === n - 1, z = (i - (n > N ? e : 0) - N * .42) * GAP
      if (n > N && i === 0) g.globalAlpha = 1 - e
      if (top) { g.globalAlpha = Math.min(1, .15 + e); plate(z + (1 - e) * 46, INK, drop < 1 ? LIVE : INK, 1.2) }
      else plate(z, i === n - 2 && drop < 1 ? INK : PAPER, INK, b.txs > 2 ? 1.5 : .62)
      g.globalAlpha = 1
    })
  }
  function tick(t) {
    if (!cv.isConnected) return
    const dt = Math.min(60, t - last); last = t
    ang += ((.2 + mx * .3 + (still ? 0 : Math.sin(t / 9000) * .08)) - ang) * .04
    if (drop < 1) { drop = Math.min(1, drop + dt / 300); if (drop >= 1 && plates.length > N) plates.shift() }
    else if (queue.length) { if (queue.length > 14) { plates.push(...queue.splice(0, queue.length - 6)); plates = plates.slice(-N) } const b = queue.shift(); plates.push(b); drop = still ? 1 : 0; if (still) plates = plates.slice(-N); onBlock(b) }
    draw(); requestAnimationFrame(tick)
  }
  addEventListener('resize', () => cv.isConnected && size()); size()
  cv.parentElement.onpointermove = e => { const r = cv.getBoundingClientRect(); mx = (e.clientX - r.left) / r.width * 2 - 1 }
  cv.parentElement.onpointerleave = () => { mx = 0 }
  requestAnimationFrame(tick)
  return blocks => { // newest first
    const fresh = blocks.filter(b => b.slot > seen).reverse(); if (!fresh.length) return
    seen = fresh.at(-1).slot
    if (!plates.length) { plates = fresh.slice(-N); onBlock(plates.at(-1)) } else queue.push(...fresh)
  }
}
