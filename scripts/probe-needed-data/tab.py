import json,os,sys,re
W=os.path.expanduser('~/tmp/cm-016/553/out/'); w=sys.argv[1]; vs=sys.argv[2].split(',')
a=json.load(open(W+f'm-{w}-all.json')); b=json.load(open(W+f'm-{w}-all2.json'))
def clean(k,o):
    o=re.sub(r'"(id|signal_id|surface_id|commit)":\s*"[^"]*"','',o); o=re.sub(r'sig_\w+|probe-?needed\S*|fix-\w+|ex-\w+','',o); return o
R={}
for v in vs:
    c=json.load(open(W+f'm-{w}-{v}.json'))
    for k in a:
        if clean(k,a[k]['o'])!=clean(k,c[k]['o']): R.setdefault(k,[]).append(v)
print('noise',[k for k in a if clean(k,a[k]['o'])!=clean(k,b[k]['o'])])
json.dump({k:R.get(k,[]) for k in a},open(W+f'tab-{w}.json','w'))
for k in a: print(k,'|',' '.join(R.get(k,[])) or '-')
