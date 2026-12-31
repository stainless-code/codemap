# judge.py <binary> <project>…: test files that run code of a file, and that `affected` doesn't name for it
import sqlite3,subprocess,sys,os,json,collections
from concurrent.futures import ThreadPoolExecutor
W=os.environ['JUDGE']+'/'; b=sys.argv[1]
for n in sys.argv[2:]:
    root=os.path.realpath(W+'p/'+n); db=sqlite3.connect(W+f'cov/{n}.db')
    cfg=f'{W}state/{os.path.basename(b)}-{n}/config.json'; os.makedirs(os.path.dirname(cfg),exist_ok=True); open(cfg,'w').write('{"python":true}')
    truth=collections.defaultdict(set)
    q="select f.path,c.context from context c join (select file_id,context_id from line_bits union select file_id,context_id from arc) x on x.context_id=c.id join file f on f.id=x.file_id where c.context<>'' group by 1,2"
    for path,ctx in db.execute(q):
        path=os.path.realpath(path)
        if path.startswith(root+'/'): truth[path[len(root)+1:]].add(ctx.split('::')[0].split('|')[0])
    env={**os.environ,'CODEMAP_STATE_DIR':f'{W}state/{os.path.basename(b)}-{n}'}
    subprocess.run([b],cwd=root,env=env,capture_output=True)
    def ask(f):
        r=json.loads(subprocess.run([b,'affected',f,'--json','--with-summary','--no-auto-index'],cwd=root,env=env,capture_output=True,text=True).stdout)
        return f,{m['test_path'] for m in r['matches']},r['summary']
    pairs=missed=named=sure=0; silent=collections.Counter(); per=collections.Counter(); ends=collections.Counter()
    with ThreadPoolExecutor(3) as pool:
        for f,got,s in pool.map(ask,sorted(truth)):
            t={x for x in truth[f] if os.path.exists(root+'/'+x)}; m=t-got
            pairs+=len(t); missed+=len(m); named+=len(got); ends[s['terminated_by']]+=1
            for x in m: per[x]+=1
            if m: silent[f]=len(m); sure+=len(m)*(s['terminated_by']=='exhausted')
    print(f'{n}: {len(truth)} files, {pairs} pairs of file and test file, {missed} missed in {len(silent)} files; of them {sure} without a word; named {named}; ends {dict(ends)}')
    print('   by test file',per.most_common(12)); print('   by source',silent.most_common(12))
