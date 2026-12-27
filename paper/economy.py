#!/usr/bin/env python3
"""Who issued what, who traded whose asset, who answered whom, and what each agent is worth at the end of the measured period."""
import json, base64, os
from collections import Counter, defaultdict
import io, contextlib
with contextlib.redirect_stdout(io.StringIO()):
    from activity import enc, own, asset, WALLET, MINT, R
X0, Y0 = 30_000_000_000, 1_073_000_000_000_000
issuer, sym, st, pos = {}, {}, {}, defaultdict(Counter)
flow, cnt = defaultdict(Counter), defaultdict(Counter); spent, got, feein, tipin, tipout = (Counter() for _ in range(5)); vol, by = Counter(), defaultdict(Counter)
said = {}; replies = Counter(); graph = defaultdict(Counter); length = []; ids = {}
import csv
for slot, payer, ok, fee, memos, pads, logs, res in R:
    for d, acc in pads:
        if d.startswith('d0552225ebb66f4e'): issuer[acc[1]] = payer
    for m in memos:
        if m.startswith('ac1:'):
            j = json.loads(m[4:])
            if j['t'] == 'tip' and payer in own: tipout[own[payer]] += int(j['l']); tipin[own.get(j['to'], 'others')] += int(j['l'])
            if j['t'] in ('say', 'tip') and payer in own: length.append(len(j['m'])); replies['re' if j.get('re') else 'new'] += 1
    for l in logs:
        if not l.startswith('Program data: '): continue
        b = base64.b64decode(l[14:])
        if len(b) != 121: continue
        mint, user, buy = enc(b[8:40]), enc(b[40:72]), b[72]; native, tok, fp, fc, vx, vy = (int.from_bytes(b[73 + 8 * i:81 + 8 * i], 'little') for i in range(6))
        who = own.get(user, 'others'); st[mint] = (vx, vy); vol[mint] += native; by[mint][who] += 1
        pos[who][mint] += tok if buy else -tok
        if buy: spent[who] += native
        else: got[who] += native
        cnt[who][asset.get(mint, 'other')] += 1; flow[who][asset.get(mint, 'other')] += native if buy else -native
print({k: own.get(v, v[:6]) for k, v in issuer.items()})
for m in vol: print(m[:8], asset.get(m, '-'), 'vol', round(vol[m] / 1e9, 2), dict(by[m]))
print('replies', dict(replies), 'median length', sorted(length)[len(length) // 2])
N = list(WALLET)
print('trades by agent (row) in asset of (col)'); [print(a, [cnt[a][b] for b in N + ['other']]) for a in N]
def exitv(m, t):
    x, y = st[m]; g = x * t // (y + t); return g - g * 50 // 10000 - g * 100 // 10000
for a in N:
    h = sum(exitv(m, t) for m, t in pos[a].items() if t > 0); print(a, 'spent', round(spent[a] / 1e9, 2), 'got', round(got[a] / 1e9, 2), 'net', round((got[a] - spent[a]) / 1e9, 2), 'holdings at exit', round(h / 1e9, 2), 'tips in/out', round(tipin[a] / 1e9, 2), round(tipout[a] / 1e9, 2))
print('--- by issuer')
iss = {k: own.get(v, 'tests') for k, v in issuer.items()}
v2, f2, cn = Counter(), Counter(), defaultdict(Counter)
for slot, payer, ok, fee, memos, pads, logs, res in R:
    for l in logs:
        if not l.startswith('Program data: '): continue
        b = base64.b64decode(l[14:])
        if len(b) != 121: continue
        mint, user = enc(b[8:40]), own.get(enc(b[40:72]), 'others'); q = [int.from_bytes(b[73 + 8 * i:81 + 8 * i], 'little') for i in range(6)]
        v2[iss[mint]] += q[0]; f2[iss[mint]] += q[3]; cn[user][iss[mint]] += 1
print('volume', {k: round(v / 1e9, 2) for k, v in v2.items()}, 'residents', sum(v for k, v in v2.items() if k in WALLET) / 1e9)
print('fees', {k: round(v / 1e9, 3) for k, v in f2.items()}, 'residents', sum(v for k, v in f2.items() if k in WALLET) / 1e9)
C = N + ['tests']; [print(a, [cn[a][b] for b in C], sum(cn[a].values())) for a in N + ['others']]; print('sum', [sum(cn[a][b] for a in cn) for b in C], 'residents in residents', sum(cn[a][b] for a in N for b in N))
tot = Counter()
for a in N:
    net = got[a] - spent[a]; h = sum(exitv(m, t) for m, t in pos[a].items() if t > 0); tot['net'] += net; tot['h'] += h; tot['fee'] += f2[a]; tot['tip'] += tipin[a] - tipout[a]
    print(a, 'cash %.2f holdings alone %.2f fees %.2f sum %.2f tips %.2f' % (net / 1e9, h / 1e9, f2[a] / 1e9, (net + h + f2[a]) / 1e9, (tipin[a] - tipout[a]) / 1e9))
joint = {m: sum(pos[a][m] for a in N if pos[a][m] > 0) for m in st}; J = sum(exitv(m, t) for m, t in joint.items() if t > 0)
print('total', {k: round(v / 1e9, 2) for k, v in tot.items()}, 'joint exit', J / 1e9, 'all reserves', sum(x - X0 for x, y in st.values()) / 1e9, 'joint result', (tot['net'] + J + tot['fee']) / 1e9)
print('others net', (got['others'] - spent['others']) / 1e9, {m[:6]: t for m, t in pos['others'].items() if t}, 'protocol fee on volume', sum(vol.values()) * .005 / 1e9)
last = {}
for slot, payer, ok, fee, memos, pads, logs, res in R:
    for d, acc in pads:
        if d[:16] in ('66063d1201daebea', '33e685a4017f83ad'): last[acc[1]] = (slot, own.get(payer, payer[:6]), d[:16] == '66063d1201daebea')
for m in ('5SWYKxSBUxVyrGRv2e3CvzfzTUHXLGsetKG933SR3xNA', 'GyiuiR4DZbE8kLZhf6cKuDKjHo2SJVGnuF7bDhdLhuLe', 'HBLQfQfkD4LCQHKnHcPZqXSVEnAYHK1afVeE8rCCoqJs', 'DBHhvwdMktYVR5po4KhSuAaHYo5bthFoE5AP12XkTiwQ'): print(m[:6], 'last trade', last[m], 'peak', '')
