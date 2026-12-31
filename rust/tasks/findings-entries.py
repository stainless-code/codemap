"""The entries of each package, and the rows with "no" of the three lists of unused code.

usage: findings-entries.py <program> <results.json> <owner/repo>...
The program lies in $WORK.
"""

import os

WORK = os.environ.get("WORK", "/tmp/codemap-findings")
import sys,subprocess,sqlite3,os,shutil,json
p,out,*projects=sys.argv[1:]
env={k:v for k,v in os.environ.items() if k!='GIT_SSH_COMMAND'}
res=json.load(open(out)) if os.path.exists(out) else {}
for pr in projects:
    if pr in res: continue
    d=WORK+'/raw/'+pr.replace('/','_')
    if not os.path.isdir(d): subprocess.run(['git','clone','-q','--depth','1','https://github.com/'+pr,d],env=env,check=True)
    prog=WORK+'/'+p; subprocess.run([prog],cwd=d,capture_output=True,env=env)
    c=sqlite3.connect(d+'/.codemap/index.db'); cols=[x[1] for x in c.execute('pragma table_info(package_entries)')]
    E=[dict(zip(cols,x)) for x in c.execute('select * from package_entries')]; c.close()
    rows=[]
    for l in ('unimported-exports','exported-functions-without-callers','unreached-files'):
        o=subprocess.run([prog,'query','--json','--recipe',l,'--params','row_limit=-1'],cwd=d,capture_output=True,text=True,env=env).stdout
        rows+=[(l,r['file_path'],r.get('name')) for r in json.loads(o) if r.get('used')=='no']
    res[pr]={'entries':E,'rows':rows}; json.dump(res,open(out,'w')); shutil.rmtree(d); print(pr,len(E),len(rows),flush=True)
