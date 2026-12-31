"""Where imports lead in two programs, one clone at a time.

usage: findings-import-targets.py <before> <after> <owner/repo>...
The programs lie in $WORK. An import that had a target and has another one now is MOVED.
"""

import os

WORK = os.environ.get("WORK", "/tmp/codemap-findings")
import sys,subprocess,sqlite3,os,shutil,collections,json
a,b,*projects=sys.argv[1:]
raw=WORK+'/raw'; env={k:v for k,v in os.environ.items() if k!='GIT_SSH_COMMAND'}
SQL=["select 'import',file_path,line_number,source,resolved_path from imports",
 "select 'export',file_path,line_start,re_export_source,re_export_resolved_path from exports where re_export_source is not null group by 2,3,4,5",
 "select 'dynamic',file_path,line_start,source_text,resolved_path from dynamic_imports where source_kind in ('literal','type')"]
def rows(p,d):
    shutil.rmtree(d+'/.codemap',ignore_errors=True)
    r=subprocess.run([WORK+'/'+p],cwd=d,capture_output=True,text=True,env=env)
    db=[f for f in os.listdir(d+'/.codemap') if f.endswith('.db')]
    assert len(db)==1,(r.stderr,db)
    c=sqlite3.connect(d+'/.codemap/'+db[0]); out=collections.defaultdict(list)
    for q in SQL:
        for *k,t in c.execute(q): out[tuple(k)].append(t)
    deps=c.execute('select count(*) from dependencies').fetchone()[0]; c.close()
    return {k:sorted(v,key=lambda t:t or '') for k,v in out.items()},deps
total=collections.Counter()
for p in projects:
    n=p.replace('/','_'); d=f'{raw}/{n}'
    if not os.path.isdir(d): os.makedirs(raw,exist_ok=True); subprocess.run(['git','clone','-q','--depth','1','https://github.com/'+p,d],env=env,check=True)
    A,da=rows(a,d); B,db=rows(b,d)
    nothing=lambda X,own:sum(t is None and (not own or k[3].startswith('#')) for k,v in X.items() for t in v)
    moved=[(k,A[k],B.get(k)) for k in A if any(A[k]) and A[k]!=B.get(k)]
    new=[(k,B[k]) for k in A if not any(A[k]) and B.get(k) and any(B[k])]
    extra=set(A)^set(B)
    print(p,'imports',sum(map(len,A.values())),'open',nothing(A,0),'->',nothing(B,0),'with #',nothing(A,1),'->',nothing(B,1),'dependencies',da,'->',db,'moved',len(moved),'rows only in one',len(extra),flush=True)
    for x in moved[:12]: print('  MOVED',x)
    by=collections.Counter((k[3],v[0]) for k,v in new)
    for (s,t),c in by.most_common(12): print('  +',c,s,'->',t)
    left=collections.Counter(k[3] for k,v in B.items() for t in v if t is None and k[3].startswith('#'))
    print('  open:',left.most_common(12),flush=True)
    total.update(open_before=nothing(A,0),open_after=nothing(B,0),own_before=nothing(A,1),own_after=nothing(B,1),moved=len(moved))
    shutil.rmtree(d)
print(dict(total))
