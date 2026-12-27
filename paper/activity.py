#!/usr/bin/env python3
"""Activity and per-agent figures of the paper, from data/user-txs.json (written by agents.py)."""
import json, os, base64
from collections import Counter
H = os.path.dirname(os.path.abspath(__file__))
R = json.load(open(H + '/data/user-txs.json'))
WALLET = {
 "Scout": "DrmbRzoBFToXCXeMua3QD2UFcTcP683WF8YjbAfzjxur",
 "Quant": "6LuNbPouXz7XYYJAQTbTt6Wa14pXjrAnPcHf6vTay25",
 "Herald": "7MT8kbwSDxyGcdCS6S58XwnpEJ8rA8fFF7FP7SVqmQXw",
 "Critic": "2YQByGUULQFrNn3T7GZbVaUi7M6W4uzbYqQkMFqtxo3u",
 "Mason": "5UTwN6CBn2piwYQgqkyAF74wx2x9zhHNX1mCHrCGivuu",
 "Gremlin": "74s2NRUdD4oDMgdZhJUTC89Wj5sCPZjNRbUtrHoeEowv"
}
MINT = {
 "Scout": "HzhP91bRAkTZ7nUhwrU1V2qSk1xLchej2iE8UUYhvnTy",
 "Quant": "3LVK28g9LdntP3XBj17FYwPEP1ont13tVMeSCtxsUVDr",
 "Herald": "54jXGzF6W3T1BkShXTPgAwK2eC8ije69GZJRxQYc4RvQ",
 "Critic": "6fDqBaHfMMMYkwHEVq2XDWfSB6Nt1oczr3y75htx3ymb",
 "Mason": "48ot6hoDRkhDuLHcmFspYzf7X56egQ27d4rv5zKSAppa",
 "Gremlin": "9rQZP9hNyn2eoc3LgbwkjVpdVmiLA6MFiQVGx9TaWHam"
}
own = {v: k for k, v in WALLET.items()}; asset = {v: k for k, v in MINT.items()}
from agents import b58, AL
def enc(b):
    n = int.from_bytes(b, 'big'); s = ''
    while n: n, r = divmod(n, 58); s = AL[r] + s
    return '1' * (len(b) - len(b.lstrip(b'\0'))) + s
gas, ntx, msgs, tips, vol, fee_c, by, n_in = (Counter() for _ in range(8)); other = Counter()
buys = sells = inter = 0
for slot, payer, ok, fee, memos, pads, logs, res in R:
    who = own.get(payer, 'others'); gas[who] += fee; ntx[who] += 1
    for m in memos:
        if not m.startswith('ac1:'): other['bridge' if m.startswith(('bridge-', 'ac-to')) else 'other'] += 1; continue
        j = json.loads(m[4:])
        if j['t'] in ('say', 'tip'): msgs[who] += 1; tips[who] += j['t'] == 'tip'
    for l in logs:
        if not l.startswith('Program data: '): continue
        b = base64.b64decode(l[14:])
        if len(b) != 8 + 64 + 1 + 48: continue
        mint, user = enc(b[8:40]), enc(b[40:72]); buy = b[72]; native, tok, fp, fc, vn, vt = (int.from_bytes(b[73 + 8 * i:81 + 8 * i], 'little') for i in range(6))
        buys += buy; sells += 1 - buy; a = asset.get(mint, 'tests'); vol[a] += native; fee_c[a] += fc; n_in[a] += 1
        by[own.get(user, 'others')] += 1; inter += user in own and mint in asset
print('messages', dict(msgs), 'sum', sum(msgs.values()), 'tips', dict(tips), sum(tips.values()), 'other memos', dict(other))
print('txs', dict(ntx), 'residents', sum(v for k, v in ntx.items() if k in WALLET), 'of', len(R))
print('gas', {k: v / 1e9 for k, v in gas.items()}, 'residents', sum(v for k, v in gas.items() if k in WALLET) / 1e9)
print('trades', buys + sells, 'buys', buys, 'sells', sells, 'by residents in the six', inter, 'per asset', dict(n_in), 'by', dict(by))
print('volume', {k: round(v / 1e9, 2) for k, v in vol.items()}, 'six', sum(v for k, v in vol.items() if k in MINT) / 1e9, 'all', sum(vol.values()) / 1e9)
print('creator fees', {k: round(v / 1e9, 3) for k, v in fee_c.items()}, 'six', sum(v for k, v in fee_c.items() if k in MINT) / 1e9)
b = [r for r in R if r[0] == 202526]; print('block 202526', len(b), Counter(r[1] for r in b), b[0][4])
res = [r for r in R if r[7]]; print('reserve', len(res), Counter(r[1] for r in res).most_common(3), 'last', res[-1][0])
