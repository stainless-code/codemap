import subprocess,sys,os,re,json,time,shutil,sqlite3
W=os.path.expanduser('~/tmp/cm-016/553'); D=W+'/builds/p5/dist/index.mjs'
SMALL='uses,calls,jsx,behaviour,components,types,notes,css'
CFG={'clones':dict(clones=1),'default':{},'nouses':dict(drop='uses'),'small':dict(drop=SMALL),'sidesmall':dict(side='write'),'medium':dict(drop='uses,calls',flag=1,only=1),'mediumplain':dict(drop='uses,calls'),'sidemedium':dict(side='write',only=1,flag=1),'smallflag':dict(drop=SMALL,flag=1)}
EDIT={'excalidraw':'packages/element/src/mutateElement.ts','cal.com':'packages/lib/isRecurringEvent.ts','n8n':'packages/cli/src/response-helper.ts'}
CONF=dict(boundaries=[dict(name='packages-no-apps',from_glob='packages/**',to_glob='apps/**',action='deny')],
 gates=[dict(name='cycles',recipe='circular-imports',scope='introduced',max=0,level='error'),dict(name='layers',recipe='rule-violations',params=dict(kind='boundary'),scope='introduced',max=0,level='error'),dict(name='packages',recipe='package-mismatches',scope='introduced',max=0,level='error')])
repo=sys.argv[1]; R=f'{W}/repos/{repo}'; C=R+'/.codemap'
def envof(c): 
    e=dict(os.environ,CODEMAP_PROBE_DROP=c.get('drop',c.get('name','')))
    if c.get('flag'): e['CODEMAP_PROBE_FLAG']='1'
    if c.get('add'): e['CODEMAP_PROBE_ADD']='1'
    if c.get('only'): e['CODEMAP_PROBE_ONLY']='1'
    if c.get('side'): e['CODEMAP_PROBE_SIDE']=c['side']
    return e
def run(args,env):
    l=os.getloadavg()[0]; t=time.time(); p=subprocess.run(['nice','-n','15','/usr/bin/time','-l','node',D,*args],cwd=R,env=env,capture_output=True,text=True); dt=time.time()-t; e=p.stderr
    g=lambda rx: int((re.search(rx,e) or [0,0])[1])
    u=re.search(r'([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys',e)
    return dict(sec=round(dt,2),ginstr=round(g(r'(\d+)\s+instructions retired')/1e9,2),cpu=round(float(u[2])+float(u[3]),2),rss_mb=round(g(r'(\d+)\s+maximum resident')/2**20),foot_mb=round(g(r'(\d+)\s+peak memory footprint')/2**20),code=p.returncode,load=round(l,1)),p.stdout,e
def size(d=C): 
    return round(sum(os.path.getsize(os.path.join(d,f)) for f in os.listdir(d) if f.startswith('index.db'))/2**20,1)
def side(): return round(os.path.getsize(C+'/side.bin')/2**20,1) if os.path.exists(C+'/side.bin') else None
def phases(o): return {m[0]:int(m[1]) for m in re.findall(r'^\s+(\w+):\s+(\d+)\s+\d+ MB',o,re.M)}
def out(name,r,**k): print(json.dumps(dict(repo=repo,cfg=name,**r,**k)),flush=True)
def git(*a): return subprocess.run(['git','-c','user.name=p','-c','user.email=p@x',*a],cwd=R,capture_output=True,text=True).stdout.strip()
SUM='select '+','.join(f'(select count(*) from "{t}")' for t in ['symbols','imports','exports','dependencies','module_cycles','references','bindings','calls','call_sources','scopes','jsx_elements','jsx_attributes','type_heritage','type_members','function_params','decorators','markers','components'])+',(select sum(scope_local_id) from symbols),(select sum(resolved_symbol_id) from bindings),(select sum(callee_symbol_id) from calls),(select sum(caller_symbol_id) from calls),(select sum(base_symbol_id) from type_heritage)'
def sums(): return list(sqlite3.connect(f'file:{C}/index.db?mode=ro',uri=True).execute(SUM).fetchone())
cur={}
def step(name):
    global cur
    if name in ('restmedium','siderestmedium'):
        r,o,e=run(['--full','--performance'],envof(dict(drop='jsx,behaviour,components,notes,css,types,tests',add=1,only=1,side='read' if name[0]=='s' else None))); out(name,r,side_mb=side(),db_mb=size(),phases=phases(o),sums=sums(),err=e[-300:] if r['code'] else ''); return
    if name in ('rest','siderest'):
        r,o,e=run(['--full','--performance'],envof(dict(drop='',add=1,side='read' if name=='siderest' else None))); out(name,r,side_mb=side(),db_mb=size(),phases=phases(o),sums=sums(),err=e[-300:] if r['code'] else ''); return
    if name.startswith('update'):
        f=R+'/'+EDIT[repo]; s=open(f).read()
        for i in range(int(name[6:] or 1)):
            open(f,'w').write(s+f'\nexport const probe{i} = {i};\n' ); r,o,e=run([],envof(cur)); out('update:'+cur['name'],r)
        open(f,'w').write(s); run([],envof(cur)); return
    if name=='gate':
        f=R+'/'+EDIT[repo]; s=open(f).read(); h=git('rev-parse','HEAD'); open(f,'w').write(s+'\nexport const probeGate = 1;\n'); git('commit','-qam','probe'); run([],envof(cur))
        shutil.rmtree(C+'/audit-cache',ignore_errors=True)
        for k in ('first','again'):
            r,o,e=run(['gate','--base','HEAD~1','--json'],envof(cur)); 
            try: res=[(g['name'],g['count'],g['status']) for g in json.loads(o)['gates']]
            except Exception: res=(o+e)[-400:]
            out(f'gate-{k}:'+cur['name'],r,res=res,cache_mb=round(int(subprocess.run(['du','-sk',C+'/audit-cache'],capture_output=True,text=True).stdout.split()[0] or 0)/1024))
        shutil.rmtree(C+'/audit-cache',ignore_errors=True); git('reset','-q','--hard',h); run([],envof(cur)); return
    c=dict(CFG.get(name) or dict(drop=name.replace('+',','))); c['name']=name; cur=c
    os.makedirs(C,exist_ok=True)
    for x in os.listdir(C):
        if x.startswith('index.') or x=='side.bin': os.remove(C+'/'+x)
    if git('ls-files','.codemap/config.json')=='':
        json.dump(CONF,open(C+'/config.json','w')); git('add','-f','.codemap/config.json'); git('commit','-qm','config')
    ex=R+'/.git/info/exclude'
    if '.codemap' not in open(ex).read(): open(ex,'a').write('\n.codemap\n')
    r,o,e=run(['--full','--performance']+(['--with-clones'] if c.get('clones') else []),envof(c)); out(name,r,db_mb=size(),side_mb=side(),phases=phases(o),sums=sums(),err=e[-300:] if r['code'] else '')
for i in range(int(sys.argv[3])):
    for s in sys.argv[2].split('/'): step(s)
