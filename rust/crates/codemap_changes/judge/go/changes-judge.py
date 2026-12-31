# changes-judge.py <codemap> <project> <commits> <deleted>: `changes` against go/ast, and against the errors of `go vet`
import subprocess,sys,os,json,collections,re,random
W=os.environ['JUDGE']+'/'; B,p,n,m=sys.argv[1],sys.argv[2],int(sys.argv[3]),int(sys.argv[4]); R=os.path.realpath(W+'p/'+p)
E={**os.environ,'GOCACHE':W+'cache','GOFLAGS':'-mod=mod','GOMODCACHE':W+'mod'}
g=lambda *a:subprocess.run(['git',*a],cwd=R,capture_output=True,text=True).stdout
def commit(): g('add','-Af','.codemap/config.json'); g('add','-A'); g('-c','user.name=x','-c','user.email=x@example.com','commit','-qm','x'); return g('rev-parse','HEAD').strip()
def config(): os.makedirs(R+'/.codemap',exist_ok=True); open(R+'/.codemap/config.json','w').write('{"go":true}')
def decls(text):
    r=subprocess.run([W+'decl'],input=text,capture_output=True,text=True); return json.loads(r.stdout) if r.returncode==0 else None
def ask(base): return json.loads(subprocess.run([B,'changes','--base',base,'--limit','-1','--json'],cwd=R,capture_output=True,text=True).stdout)
open(R+'/.git/info/exclude','a').write('.codemap/*\n!.codemap/config.json\n'); g('checkout','-qf','origin/HEAD'); T=collections.Counter(); bad=[]; lost=[]
code=lambda f:f.endswith('.go') and not f.endswith('_test.go')
C=[c for c in g('log','--no-merges','--format=%H','--','*.go').split() if any(map(code,g('show','--name-only','--format=',c).split()))][:n]
for c in C:
    g('checkout','-qf',c+'~1'); g('clean','-fdq'); config(); base=commit(); g('checkout','-q',c,'--','.')
    for f in g('diff','--name-only','--diff-filter=D',c+'~1',c).split(): g('rm','-qf',f)
    commit(); d=ask(base); got=set()
    for x in d['list']:
        if code(x['file_path']): got.add((x['name'],x['change']))
    for x in d['removed_without_use_outside']:
        if code(x['file_path']): got.add((x['name'],'removed'))
    old,new=(collections.defaultdict(lambda:collections.defaultdict(list)) for _ in 'ab')
    for f in filter(code,g('diff','--name-only','--no-renames',base,'HEAD').split()):
        for side,at in ((old,base),(new,'HEAD')):
            for k,v in (decls(g('show',f'{at}:{f}')) or {}).items(): side[os.path.dirname(f)][k].append((f,v))
    want=set()
    for folder in {*old,*new}:
        for k in {*old[folder],*new[folder]}:
            a,b=(sorted(s[folder].get(k,[])) for s in(old,new))
            if [v for _,v in a]!=[v for _,v in b]: want.add((k,'added' if not a else 'removed' if not b else 'changed'))
            elif a!=b: want.add((k,'moved'))
    T['commits']+=1; T['same']+=len(want&got); T['wanted']+=len(want); T['named']+=len(got)
    bad+=[(c[:8],'missing',*x) for x in sorted(want-got)]+[(c[:8],'extra',*x) for x in sorted(got-want)]
    lost+=[(c[:8],x['name'],x['file_path'],x['package_entries'][:1]) for x in d['lost_last_use']]
print(p,dict(T)); [print('  ',*x) for x in bad[:30]]; print('  lost',lost[:14])
g('checkout','-qf','origin/HEAD'); g('clean','-fdq'); config(); base=commit(); random.seed(5); T=collections.Counter()
vet=lambda:{x[1].lstrip('./') for x in re.finditer(r'^(?:vet: )?(\.?/?[\w./-]+\.go):\d+:\d+: (?:undefined|.* undefined|cannot use|.*missing method)',subprocess.run(['go','vet','./...'],cwd=R,capture_output=True,text=True,env=E).stderr,re.M)}
vet(); F=[f for f in g('ls-files','*.go').split() if code(f) and not re.search(r'_(windows|linux|openbsd|solaris|aix|plan9|android|js|wasm|bsd|freebsd)\b',f)]; P=[(f,k) for f in F for k in (decls(open(R+'/'+f).read()) or {}) if re.match(r'^[\w.]+$',k)]; random.shuffle(P); done=0
for f,k in P:
    if done==m: break
    text=open(R+'/'+f).read(); short=k.split('.')[-1]; head=re.search(r'(?m)^func '+(r'\(\w* ?\*?'+k.split('.')[0]+r'(\[[^)]*\])?\) ' if '.' in k else '')+short+r'[\[(].*?^}\n',text,re.S)
    if not head: continue
    open(R+'/'+f,'w').write(text[:head.start()]+text[head.end():]); want={x for x in vet() if x!=f}; d=ask(base); open(R+'/'+f,'w').write(text); done+=1
    r=next((x for x in d['list'] if x['name']==k and x['change']=='removed'),None); named={x['file_path'] for x in r['used_in']['places']}|set(r['used_in']['test_files']) if r else set()
    seen=bool(r) or any(x['name']==k for x in d['removed_without_use_outside']); T['deleted']+=1; T['seen']+=seen; T['files with errors']+=len(want); T['named']+=len(want&named)
    asked=[x['interface'] for x in d.get('asked_methods',[]) if x['name']==k]; T['asked by an interface']+=bool(asked)
    if want-named or not seen: print('  deleted',k,f,'not named',sorted(want-named)[:4],'seen' if seen else 'NOT SEEN','interface',asked)
print('  ',dict(T)); g('checkout','-qf','origin/HEAD')
