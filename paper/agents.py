#!/usr/bin/env python3
"""Per-agent table and activity totals, straight from the exported blocks. usage: agents.py [HISTORY_DIR]"""
import json, lzma, glob, os, sys, struct
from multiprocessing import Pool
from collections import Counter, defaultdict
HERE = os.path.dirname(os.path.abspath(__file__))
DIR = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '..', 'history', 'blocks')
LAST = 1_419_999
PAD = '7UjrnjeYAsDFUZp3jKSenbSHkLxJwkf3qwk2djxLraym'
RESERVE = 'AGBqkkgPAMNjk4f272xBwcaWQmFNHiamUQkgTCsmcJKL'
VOTE = 'Vote111111111111111111111111111111111111111'
AL = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
def b58(s):
    n = 0
    for c in s: n = n * 58 + AL.index(c)
    b = n.to_bytes((n.bit_length() + 7) // 8, 'big')
    return b'\0' * (len(s) - len(s.lstrip('1'))) + b
BUY, SELL = bytes.fromhex('66063d1201daebea'), bytes.fromhex('33e685a4017f83ad')
def scan(path):
    out = []
    for line in lzma.open(path, 'rt'):
        r = json.loads(line); b = r.get('block')
        if not b or r['slot'] > LAST: continue
        for t in b['transactions']:
            m = t['transaction']['message']; k = m['accountKeys'] + (t['meta'].get('loadedAddresses') or {}).get('writable', []) + (t['meta'].get('loadedAddresses') or {}).get('readonly', [])
            progs = [k[i['programIdIndex']] for i in m['instructions']]
            if progs == [VOTE]: continue
            memos = [b58(i['data']).decode('utf8', 'replace') for i, p in zip(m['instructions'], progs) if p.startswith('Memo')]
            pads = [(b58(i['data'])[:16].hex(), [k[a] for a in i['accounts']]) for i, p in zip(m['instructions'], progs) if p == PAD]
            out.append((r['slot'], m['accountKeys'][0], t['meta']['err'] is None, t['meta']['fee'], memos, pads, t['meta'].get('logMessages') or [], RESERVE in k))
    return out
if __name__ == '__main__':
    files = [f for f in sorted(glob.glob(DIR + '/*.xz')) if int(os.path.basename(f)[:9]) <= LAST]
    with Pool(10) as p: rows = [x for part in p.imap(scan, files, 1) for x in part]
    json.dump(rows, open(os.path.join(HERE, 'data', 'user-txs.json'), 'w'))
    print(len(rows), 'user transactions')
