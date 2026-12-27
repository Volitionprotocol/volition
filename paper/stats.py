import csv, json, collections, statistics as st, datetime as dt
R=[tuple(map(int,r)) for r in list(csv.reader(open('data/blocks.csv')))[1:]]
n=len(R); first,last=R[0],R[-1]; slots=last[0]-first[0]+1
span=last[2]-first[2]; print('blocks',n,'slots',slots,'skipped',slots-n,'%.4f%%'%(100*(slots-n)/slots)); print('first',dt.datetime.utcfromtimestamp(first[2]),'last',dt.datetime.utcfromtimestamp(last[2]),'span days',span/86400,'mean slot ms',span*1000/slots)
print('txs',sum(r[3] for r in R),'votes',sum(r[4] for r in R),'user',sum(r[5] for r in R),'user failed',sum(r[6] for r in R),'fees native',sum(r[7] for r in R)/1e9,'user cu',sum(r[8] for r in R))
runs=collections.Counter(); gaps=[]
for a,b in zip(R,R[1:]):
    k=b[0]-a[0]-1
    if k: runs[k]+=1
    if b[2]-a[2]>3: gaps.append((b[0],b[2]-a[2],k))
print('skip runs',dict(sorted(runs.items()))); print('time gaps >3s',len(gaps),gaps[:40])
ep=collections.defaultdict(list)
for r in R: ep[r[0]//8192].append(r)
rows=[]
for e,x in sorted(ep.items()):
    if e==max(ep): continue
    nxt=ep[e+1][0]; d=nxt[2]-x[0][2]; rows.append((e,d*1000/8192,8192-len(x),sum(r[5] for r in x),sum(r[3] for r in x)))
ms=[r[1] for r in rows]; print('epochs',len(rows),'ms min/median/mean/max',min(ms),st.median(ms),st.mean(ms),max(ms)); q=sorted(ms); print('p5,p95',q[int(.05*len(q))],q[int(.95*len(q))])
open('data/epochs.dat','w').write('epoch ms skipped user txs\n'+'\n'.join('%d %.2f %d %d %d'%r for r in rows)+'\n')
day=collections.defaultdict(lambda:[0,0,0,0])
for r in R: d=day[dt.datetime.utcfromtimestamp(r[2]).strftime('%m-%d')]; d[0]+=1; d[1]+=r[3]; d[2]+=r[5]; d[3]+=r[7]
for k,v in day.items(): print(k,*v)
big=max(R,key=lambda r:r[5]); print('most user txs in a block',big); c=collections.Counter(r[5] for r in R); print('user txs per block',sorted(c.items())[:12],'...',sorted(c.items())[-4:])
print('by tenth: ms', [round((R[min(n-1,(i+1)*n//10)][2]-R[i*n//10][2])*1000/(R[min(n-1,(i+1)*n//10)][0]-R[i*n//10][0]),1) for i in range(10)])
