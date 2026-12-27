#!/usr/bin/env python3
"""Reads the exported history (history/blocks/*.jsonl.xz) and writes one row per block:
slot,parent,time,txs,votes,user,user_failed,fees_lamports,user_cu"""
import sys, glob, lzma, json, os
from concurrent.futures import ProcessPoolExecutor
VOTE = 'Vote111111111111111111111111111111111111111'
def one(f):
    out = []; prog = {}
    with lzma.open(f, 'rt') as h:
        for line in h:
            d = json.loads(line); b = d.get('block')
            if not b: continue
            v = u = bad = fee = cu = 0
            for t in b['transactions']:
                m = t['transaction']['message']; keys = m['accountKeys']; meta = t['meta'] or {}
                ps = [keys[i['programIdIndex']] for i in m['instructions'] if i['programIdIndex'] < len(keys)]
                fee += meta.get('fee', 0)
                if VOTE in ps and len(ps) == 1: v += 1; continue
                u += 1; bad += meta.get('err') is not None; cu += meta.get('computeUnitsConsumed') or 0
                for p in set(ps): prog[p] = prog.get(p, 0) + 1
            out.append((d['slot'], b['parentSlot'], b.get('blockTime') or 0, v + u, v, u, bad, fee, cu))
    return out, prog
if __name__ == '__main__':
    here = os.path.dirname(os.path.abspath(__file__)); files = sorted(glob.glob(here + '/../history/blocks/*.jsonl.xz')); total = {}
    with ProcessPoolExecutor(int(sys.argv[1]) if len(sys.argv) > 1 else 16) as ex, open(here + '/data/blocks.csv', 'w') as o:
        o.write('slot,parent,time,txs,votes,user,failed,fees,cu\n')
        for rows, prog in ex.map(one, files):
            for r in rows: o.write(','.join(map(str, r)) + '\n')
            for k, n in prog.items(): total[k] = total.get(k, 0) + n
    json.dump(dict(sorted(total.items(), key=lambda x: -x[1])), open(here + '/data/programs.json', 'w'), indent=1)
