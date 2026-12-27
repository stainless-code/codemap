import json,glob,os,re,subprocess,shutil,time,urllib.request,collections
W=os.path.expanduser('~/tmp/cm-016/553'); D=W+'/builds/p4/dist/index.mjs'; L=os.path.expanduser('~/tmp/cm-016/735/logs/')
SMALL='uses,calls,jsx,behaviour,components,types,notes,css'
calls=collections.defaultdict(list)
for f in sorted(glob.glob(L+'*.a.jsonl')):
    b=os.path.basename(f); k=0
    for l in open(f):
        d=json.loads(l)
        if d.get('type')=='assistant':
            for c in d['message']['content']:
                if c.get('type')=='tool_use' and c['name'].startswith('mcp__codemap__'): k+=1; calls[b.split('-')[0]].append((b[:-8],k,c['name'][14:],c['input']))
res={}
for repo in ('vite','nest','excalidraw'):
    for j,(v,drop) in enumerate(dict(all='',small=SMALL,uses='uses',calls='calls').items()):
        R=f'{W}/m/rp-{repo}-{v}'; shutil.rmtree(R,ignore_errors=True); subprocess.run(f'cp -Rc {W}/repos/{repo} {R}; rm -rf {R}/.codemap',shell=True)
        env=dict(os.environ,CODEMAP_PROBE_DROP=drop); subprocess.run(['nice','-n','15','node',D,'--full'],cwd=R,env=env,capture_output=True)
        port=8100+j; sv=subprocess.Popen(['node',D,'serve','--no-watch','--port',str(port)],cwd=R,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        for _ in range(100):
            try: urllib.request.urlopen(f'http://127.0.0.1:{port}/health',timeout=2); break
            except Exception: time.sleep(.1)
        for s,k,n,a in calls[repo]:
            rq=urllib.request.Request(f'http://127.0.0.1:{port}/tool/{n}',data=json.dumps(a).encode(),headers={'Content-Type':'application/json'})
            try: o=urllib.request.urlopen(rq,timeout=100).read().decode()
            except urllib.error.HTTPError as e: o='HTTP '+e.read().decode()
            res.setdefault((s,k,n),{})[v]=re.sub(r'(\d+(\.\d+)?) ?(ms|s)\b','<t>',o.replace(R,'<R>'))
        sv.terminate(); sv.wait(); shutil.rmtree(R,ignore_errors=True)
C=collections.Counter()
for (s,k,n),r in res.items():
    ch=[v for v in ('small','uses','calls') if r[v]!=r['all']]; C[(n,'changed' if 'small' in ch else 'same')]+=1
    if ch or r['all'].startswith('HTTP'): print(s,k,n,ch,len(r['all']),len(r['small']),r['all'][:60])
print(C)
S=collections.defaultdict(list)
for (s,k,n),r in res.items(): S[s].append((k,r['small']!=r['all']))
print('sessions',len(S),'all calls ok on small',sum(not any(c for _,c in x) for x in S.values()),'first bad call',collections.Counter(min(k for k,c in x if c) for x in S.values() if any(c for _,c in x)))
