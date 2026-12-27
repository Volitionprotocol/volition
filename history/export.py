#!/usr/bin/env python3
"""Full block history of the chain as compressed JSON lines, one file per 10,000 slots.
  export.py run  <rpc host:port> <first slot> <last slot> [workers]   writes blocks/<start>.jsonl.xz (skips finished files)
  export.py check [first] [last]                                      proves the files are an unbroken hash chain
Each line is one slot: {"slot":n,"block":{...getBlock...}} or {"slot":n,"skipped":true}. A file only appears once complete."""
import sys,os,json,lzma,http.client,glob
from multiprocessing import Pool
D=os.path.dirname(os.path.abspath(__file__))+'/blocks';N=10000
def job(a):
    host,s,e=a;out=f'{D}/{s:09d}-{e:09d}.jsonl.xz'
    if os.path.exists(out):return out,0,0,None
    c=http.client.HTTPConnection(host,timeout=30);n=k=0;tmp=out+f'.part'
    try:
        with lzma.open(tmp,'wt',preset=4) as f:
            for x in range(s,e+1):
                for t in range(4):
                    try:
                        c.request('POST','/',json.dumps({'jsonrpc':'2.0','id':1,'method':'getBlock','params':[x,{'encoding':'json','transactionDetails':'full','rewards':True,'maxSupportedTransactionVersion':0}]}),{'content-type':'application/json'});r=json.loads(c.getresponse().read());break
                    except (OSError,http.client.HTTPException):
                        if t==3:raise
                        c.close()
                if r.get('result'):f.write(json.dumps({'slot':x,'block':r['result']},separators=(',',':'))+'\n');n+=1
                elif r.get('error',{}).get('code') in(-32007,-32009):f.write(json.dumps({'slot':x,'skipped':True})+'\n');k+=1
                else:raise RuntimeError(f'slot {x}: {r}')
        os.rename(tmp,out);return out,n,k,None
    except Exception as x:
        return out,n,k,repr(x)
def scan(p):
    s,e=[int(v) for v in os.path.basename(p)[:-9].split('-')];want=s;first=last=None;n=k=tx=0
    for l in lzma.open(p,'rt'):
        r=json.loads(l);assert r['slot']==want,f'{p}: slot {r["slot"]}, wanted {want}';want+=1
        if r.get('skipped'):k+=1;continue
        b=r['block'];cur=(r['slot'],b['blockhash'],b.get('blockHeight'))
        if last:assert b['parentSlot']==last[0] and b['previousBlockhash']==last[1],f'{p}: broken link at {r["slot"]}'
        else:first=(r['slot'],b['parentSlot'],b['previousBlockhash'])
        last=cur;n+=1;tx+=len(b['transactions'])
    assert want==e+1,f'{p}: ends at {want-1}';return s,e,n,k,tx,first,last
if __name__=='__main__':
    os.makedirs(D,exist_ok=True)
    if sys.argv[1]=='run':
        host,a,b=sys.argv[2],int(sys.argv[3]),int(sys.argv[4]);w=int(sys.argv[5]) if len(sys.argv)>5 else 8;J=[];x=a
        while x<=b:y=min(b,x-x%N+N-1);J.append((host,x,y));x=y+1
        bad=0
        with Pool(w) as p:
            for o,n,k,er in p.imap_unordered(job,J):
                if er:bad+=1;print('FAILED',o,er,flush=True)
        print('files',len(J),'failed',bad);sys.exit(bad>0)
    lo=int(sys.argv[2]) if len(sys.argv)>2 else 0;hi=int(sys.argv[3]) if len(sys.argv)>3 else 1<<60
    F=[f for f in sorted(glob.glob(D+'/*.xz')) if int(os.path.basename(f)[:9])>=lo and int(os.path.basename(f)[10:19])<=hi]
    with Pool(16) as p:R=p.map(scan,F,chunksize=1)
    for q,r in zip(R,R[1:]):
        assert r[0]==q[1]+1,f'gap between {q[1]} and {r[0]}';assert r[5][1]==q[6][0] and r[5][2]==q[6][1],f'broken link at file {r[0]}'
    print(f'OK slots {R[0][0]}..{R[-1][1]} blocks {sum(r[2] for r in R)} skipped {sum(r[3] for r in R)} txs {sum(r[4] for r in R)} last {R[-1][6]} size {sum(map(os.path.getsize,F))/1e6:.0f}MB')
