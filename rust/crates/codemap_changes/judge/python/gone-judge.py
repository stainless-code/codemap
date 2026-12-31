# gone-judge.py <binary> <project> <n>: delete a function, compare "was used in" with the files where Pyright finds new errors
import ast,subprocess,sys,os,json,random,collections
W=os.environ['JUDGE']+'/'; B,p,n=sys.argv[1],sys.argv[2],int(sys.argv[3]); R=os.path.realpath(W+'p/'+p)
g=lambda *a:subprocess.run(['git',*a],cwd=R,capture_output=True,text=True).stdout
def pyright():
    r=subprocess.run(['uvx','--quiet','pyright','--outputjson','--pythonversion','3.13','.'],cwd=R,capture_output=True,text=True,env={**os.environ,'UV_CACHE_DIR':W+'uv','UV_TOOL_DIR':W+'uvt'})
    c=collections.Counter()
    for d in json.loads(r.stdout)['generalDiagnostics']:
        if d['severity']=='error': c[os.path.relpath(d['file'],R),d['message'].split('\n')[0]]+=1
    return c
head=g('rev-parse','HEAD').strip(); g('clean','-fdqx'); os.makedirs(R+'/.codemap',exist_ok=True); open(R+'/.codemap/config.json','w').write('{"python":true}'); g('add','-Af','.codemap/config.json'); g('-c','user.name=x','-c','user.email=x@example.com','commit','-qm','b')
F=[f for f in g('ls-files','*.py').split() if 'test' not in f and 'docs' not in f and 'example' not in f and 'setup' not in f and 'performance' not in f]; C=[]
for f in F:
    t=ast.parse(open(R+'/'+f).read())
    for x in t.body:
        if isinstance(x,ast.FunctionDef): C.append((f,x.name,x,None))
        if isinstance(x,ast.ClassDef):
            m=[y for y in x.body if isinstance(y,ast.FunctionDef)]
            C+=[(f,x.name+'.'+y.name,y,x) for y in m if not y.name.startswith('__') and not y.decorator_list and len(x.body)>1]
random.seed(11); random.shuffle(C); base=pyright(); T=collections.Counter()
for f,name,x,_ in C[:n]:
    P=R+'/'+f; old=open(P).read(); L=old.split('\n'); s=min([x.lineno,*[d.lineno for d in x.decorator_list]])-1
    open(P,'w').write('\n'.join(L[:s]+L[x.end_lineno:]))
    new=pyright(); want={k[0] for k,v in new.items() if v>base.get(k,0)}
    d=json.loads(subprocess.run([B,'changes','--base','HEAD','--limit','-1','--json'],cwd=R,capture_output=True,text=True).stdout)
    r=next((q for q in d['list'] if q['name']==name and q['change']=='removed'),None); short=name.split('.')[-1]
    got={q['file_path'] for q in r['used_in']['places']}|set(r['used_in']['test_files']) if r else set()
    got|={q['file_path'] for c in d.get('still_called',[]) if c['name']==name for q in c['places']}
    maybe={q['file_path'] for q in r['possible_uses']['first']} if r else set()
    T['files that Pyright names']+=len(want); T['named']+=len(want&got); T['only possible']+=len((want-got)&maybe); T['removed seen']+=bool(r) or any(name in json.dumps(q) for q in d['removed_without_use_outside']); T['deleted']+=1
    if want-got-maybe: print('  missing',name,f,sorted(want-got-maybe)[:4],[k[1][:90] for k in new if k[0] in want-got and new[k]>base.get(k,0)][:2])
    if got-want: T['more than Pyright']+=len(got-want)
    open(P,'w').write(old)
g('checkout','-qf',head); print(p,dict(T))
