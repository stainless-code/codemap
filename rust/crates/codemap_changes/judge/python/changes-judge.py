# changes-judge.py <binary> <project> <commits>: `changes` on real commits against Python's own `ast`
import ast,subprocess,sys,os,json,collections,re
W=os.environ['JUDGE']+'/'; B,p,n=sys.argv[1],sys.argv[2],int(sys.argv[3]); R=W+'p/'+p
g=lambda *a:subprocess.run(['git',*a],cwd=R,capture_output=True,text=True).stdout
G=['-c','user.name=x','-c','user.email=x@example.com']
def strip(node):
    for x in ast.walk(node):
        if isinstance(x,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef,ast.Module)) and x.body and isinstance(x.body[0],ast.Expr) and isinstance(getattr(x.body[0],'value',None),ast.Constant) and isinstance(x.body[0].value.value,str): x.body=x.body[1:] or [ast.Pass()]
    return node
def decls(text):
    out=collections.defaultdict(list)
    def add(k,x): out[k].append(ast.dump(x))
    t=strip(ast.parse(text)); F=(ast.FunctionDef,ast.AsyncFunctionDef)
    def level(body,sig=None):
        for x in body:
            if isinstance(x,F): add(x.name,x)
            elif isinstance(x,ast.ClassDef):
                rest=[]
                for y in x.body:
                    if isinstance(y,F): add(x.name+'.'+y.name,y)
                    else: rest.append(y)
                add(x.name,ast.ClassDef(name=x.name,bases=x.bases,keywords=x.keywords,body=rest,decorator_list=x.decorator_list))
            elif isinstance(x,ast.Assign):
                for q in x.targets:
                    if isinstance(q,ast.Name): add(q.id,x)
            elif isinstance(x,ast.AnnAssign) and isinstance(x.target,ast.Name): add(x.target.id,x)
            elif isinstance(x,(ast.If,ast.Try)): level([*x.body,*getattr(x,'orelse',[]),*[z for h in getattr(x,'handlers',[]) for z in h.body]])
    level(t.body); return {k:sorted(v) for k,v in out.items()}
commits=[c for c in g('log','--no-merges','--format=%H','-n','400','--diff-filter=M','--','*.py').split() if any(f.endswith('.py') and not re.search(r'(^|/)(tests?|docs|examples)/|test_|conftest',f) for f in g('show','--name-only','--format=',c).split())][:n]
T=collections.Counter(); bad=[]; head=g('rev-parse','HEAD').strip()
for c in commits:
    g('checkout','-qf',c+'~1'); g('clean','-fdqx','-e','.git'); os.makedirs(R+'/.codemap',exist_ok=True); open(R+'/.codemap/config.json','w').write('{"python":true}')
    g('add','-Af','.codemap/config.json'); g(*G,'commit','-qm','b'); base=g('rev-parse','HEAD').strip()
    g('checkout','-q',c,'--','.'); gone=[f for f in g('diff','--name-only','--diff-filter=D',c+'~1',c).split('\n') if f]
    if gone: g('rm','-qf',*gone)
    g('add','-A'); g(*G,'commit','-qm','a')
    r=subprocess.run([B,'changes','--base',base,'--limit','-1','--json'],cwd=R,capture_output=True,text=True)
    if r.returncode: bad.append((c[:8],'ERROR',r.stderr[-200:])); continue
    d=json.loads(r.stdout); got=set()
    def walk(l,files):
        for x in l:
            kind=x['change']; got.add((x['file_path'],x['name'],kind))
    walk(d['list'],None); [print('   STILL',c[:8],x['name'],x['places'][:2]) for x in d.get('still_called',[])]; T['still']+=len(d.get('still_called',[])); walk(d.get('left_out') or [] if isinstance(d.get('left_out'),list) else [],None)
    want=set()
    for f in [x for x in g('diff','--name-only','--no-renames',base,'HEAD').split('\n') if x.endswith('.py')]:
        if re.search(r'(^|/)tests?/|(^|/)test_[^/]*$|_test\.py$|conftest\.py$',f): continue
        o,a=(decls(g('show',f'{x}:{f}')) for x in(base,'HEAD'))
        for k in {*o,*a}:
            if o.get(k)!=a.get(k): want.add((f,k,'added' if k not in o else 'removed' if k not in a else 'changed'))
    names={(f,k) for f,k,_ in got}; T['commits']+=1; T['same']+=len(want&got); T['wanted']+=len(want); T['got']+=len(got)
    for x in sorted(want-got): bad.append((c[:8],'missing',*x))
    for x in sorted(got-want): bad.append((c[:8],'extra',*x))
g('checkout','-qf',head); print(p,dict(T)); [print('  ',*x) for x in bad[:60]]
