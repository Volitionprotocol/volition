#!/usr/bin/env python3
"""Recompute every trade in the history from the formulas of the issuance section and compare with what the chain recorded."""
import json, base64, os
from agents import b58
from activity import enc, own, asset
H = os.path.dirname(os.path.abspath(__file__)); R = json.load(open(H + '/data/user-txs.json'))
X0, Y0, S = 30_000_000_000, 1_073_000_000_000_000, 10**15
st = {}; n = bad = 0; ex = []; dust = 0
for slot, payer, ok, fee, memos, pads, logs, res in R:
    if not ok: continue
    for l in logs:
        if not l.startswith('Program data: '): continue
        b = base64.b64decode(l[14:])
        if len(b) != 121: continue
        mint, user, buy = enc(b[8:40]), enc(b[40:72]), b[72]
        native, tok, fp, fc, vx, vy = (int.from_bytes(b[73 + 8 * i:81 + 8 * i], 'little') for i in range(6))
        x, y = st.get(mint, (X0, Y0)); n += 1
        if buy:
            p, c = native * 50 // 10_000, native * 100 // 10_000; net = native - p - c; t = y * net // (x + net); nx, ny = x + net, y - t; good = (t, p, c) == (tok, fp, fc)
        else:
            g = x * tok // (y + tok); p, c = g * 50 // 10_000, g * 100 // 10_000; nx, ny = x - g, y + tok; good = (p, c) == (fp, fc) and native in (g, g - p - c)
        good = good and (nx, ny) == (vx, vy) and nx * ny >= x * y and nx >= X0 and Y0 - ny <= S
        bad += not good; st[mint] = (vx, vy)
        if not good and bad < 4: print('BAD', slot, buy, native, tok, fp, fc, (vx, vy), (nx, ny))
        if user in own and mint in asset: ex.append((slot, own[user], asset[mint], buy, native, tok, fp, fc, x, y, vx, vy))
print('trades', n, 'mismatches', bad, 'assets', len(st))
for m, (x, y) in st.items(): print(asset.get(m, m[:6]), 'held', (x - X0) / 1e9, 'float', (Y0 - y) / 1e12, 'M', 1e9 * x / 1e9 / (y / 1e6), 'excess k', x * y / (X0 * Y0) - 1)
for e in ex[-6:]: print(e)
