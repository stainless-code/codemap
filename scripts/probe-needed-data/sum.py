import json,os,sys,collections,statistics as st
W=os.path.expanduser('~/tmp/cm-016/553/out/')
R=collections.defaultdict(list)
for f in sys.argv[1:]:
    for l in open(W+f): d=json.loads(l); R[d['cfg']].append(d)
base=None
for c,ds in R.items():
    m=lambda k: st.median([d[k] for d in ds if d.get(k) is not None]) if any(d.get(k) is not None for d in ds) else None
    print(f"{c:22} n={len(ds)} sec={m('sec')} [{min(d['sec'] for d in ds)}-{max(d['sec'] for d in ds)}] ginstr={m('ginstr')} cpu={m('cpu')} foot={m('foot_mb')} rss={m('rss_mb')} db={m('db_mb')} side={m('side_mb')} cache={m('cache_mb')} load={min(d['load'] for d in ds)}-{max(d['load'] for d in ds)} codes={set(d['code'] for d in ds)}", ds[0].get('res') or '')
S={c:{tuple(x for x in d['sums']) for d in ds if d.get('sums')} for c,ds in R.items()}
for c in ('rest','siderest','clones'): print(c,'== default',S.get(c)==S.get('default'), len(S.get(c,[])))
