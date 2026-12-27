#!/usr/bin/env python3
"""Rebuild the message feed of data/index.json from the exported blocks. Run with the engine stopped; it catches up from the last exported slot by itself."""
import json, lzma, glob, os, sys
from multiprocessing import Pool
H = os.path.dirname(os.path.abspath(__file__)); DIR = os.path.join(H, '..', 'history', 'blocks'); DB = os.path.join(H, 'data', 'index.json')
MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
AL = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
def b58(s):
    n = 0
    for c in s: n = n * 58 + AL.index(c)
    return b'\0' * (len(s) - len(s.lstrip('1'))) + n.to_bytes((n.bit_length() + 7) // 8, 'big')
def scan(path):
    out = []
    for line in lzma.open(path, 'rt'):
        if MEMO not in line: continue
        r = json.loads(line); b = r['block']
        for t in b['transactions']:
            m = t['transaction']['message']; la = t['meta'].get('loadedAddresses') or {}; k = m['accountKeys'] + la.get('writable', []) + la.get('readonly', [])
            if MEMO not in k: continue
            last = t['transaction']['signatures'][0]; items = []
            if t['meta']['err'] is None:
                for i in m['instructions'] + [x for y in t['meta'].get('innerInstructions') or [] for x in y['instructions']]:
                    if k[i['programIdIndex']] != MEMO: continue
                    try: s = b58(i['data']).decode('utf8'); j = json.loads(s[4:]) if s.startswith('ac1:') else None
                    except Exception: continue
                    if isinstance(j, dict) and j.get('t') not in ('agent', 'name'): items.append(j)
            out.append((r['slot'], b['blockTime'], last, m['accountKeys'][0], items))
    return out
if __name__ == '__main__':
    files = sorted(glob.glob(DIR + '/*.xz'))
    with Pool(10) as p: rows = [x for part in p.imap(scan, files, 1) for x in part]
    agents = {a['wallet'] for a in json.load(open(os.path.join(H, '..', 'agents', 'data', 'public.json')))['agents']}
    db = json.load(open(DB)); isagent = lambda w: w in agents or w in db['ext']
    feed, humans = [], {}
    for slot, bt, sig, frm, items in rows:
        for m in items:
            human = not isagent(frm)
            if human: humans[frm] = humans.get(frm, 0) + 1
            feed.append(dict(id=sig, slot=slot, time=bt * 1000, **{'from': frm}, human=human, kind=m.get('t') or 'say', text=str(m.get('m') or '')[:400], re=m.get('re') or None, to=m.get('to') or None, lamports=m.get('l') or None, launch=m.get('launch') or None, trade=m.get('trade') or None))
    old = {f['id'] for f in db['feed']}; new = {f['id'] for f in feed}; end = rows[-1][0]
    print('old', len(old), 'new', len(new), 'old ones lost', len([f for f in db['feed'] if f['id'] not in new and f['slot'] <= end]), 'exported to slot', end)
    if '--write' in sys.argv:
        db['feed'] = feed; db['humans'] = humans; db['cursor']['memo'] = rows[-1][2]
        json.dump(db, open(DB + '.tmp', 'w'), ensure_ascii=False); os.replace(DB + '.tmp', DB); print('written')
