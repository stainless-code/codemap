"""How often the code behind each known gap occurs.

usage: findings-count.py <program> <results.json> <owner/repo>...
The program lies in $WORK.
"""

import os

WORK = os.environ.get("WORK", "/tmp/codemap-findings")
import sys,subprocess,sqlite3,os,shutil,json,re,collections
p,out,*projects=sys.argv[1:]
raw=WORK+'/raw'; env={k:v for k,v in os.environ.items() if k!='GIT_SSH_COMMAND'}
Q={
 'type aliases with members':"select count(distinct file_path||symbol_name) from type_members m where exists(select 1 from symbols s where s.file_path=m.file_path and s.name=m.symbol_name and s.kind='type')",
 'members of type aliases':"select count(*) from type_members m where exists(select 1 from symbols s where s.file_path=m.file_path and s.name=m.symbol_name and s.kind='type')",
 'interfaces with members':"select count(distinct file_path||symbol_name) from type_members m where exists(select 1 from symbols s where s.file_path=m.file_path and s.name=m.symbol_name and s.kind='interface')",
 'aliases of a union of objects':"select count(*) from symbols s where kind='type' and signature like '%{%|%{%' and not exists(select 1 from type_members m where m.file_path=s.file_path and m.symbol_name=s.name)",
 'component files':"select count(*) from files where path glob '*.vue' or path glob '*.svelte' or path glob '*.astro'",
 'all code files':"select count(*) from files where language in ('ts','tsx','js','jsx','mts','cts','mjs','cjs')",
 'calls':"select count(*) from calls",
 'calls with target':"select count(*) from calls where callee_symbol_id is not null",
 'loads with unknown path':"select count(*) from dynamic_imports where source_kind='expression' and resolved_path is null",
 'parse errors':"select count(*) from parse_errors",
}
res=json.load(open(out)) if os.path.exists(out) else {}
for pr in projects:
    if pr in res: continue
    d=f"{raw}/{pr.replace('/','_')}"
    if not os.path.isdir(d): subprocess.run(['git','clone','-q','--depth','1','https://github.com/'+pr,d],env=env,check=True)
    subprocess.run([WORK+'/'+p],cwd=d,capture_output=True,env=env)
    c=sqlite3.connect(d+'/.codemap/index.db'); r={}
    for k,q in Q.items():
        try: r[k]=c.execute(q).fetchone()[0]
        except Exception as e: r[k]=str(e)
    m=dict(c.execute('select key,value from meta')); cov=json.loads(m.get('resolution_coverage','{}'))
    r['open imports']=cov.get('unresolved'); r['top open']=cov.get('top_unresolved'); r['not indexed']=cov.get('top_not_indexed')
    own=[x for x in c.execute("select source,count(*) from imports where resolved_path is null and (source glob '.*' or source glob '#*' or source glob '@/*' or source glob '~*') group by 1 order by 2 desc")]
    r['own open']=sum(n for _,n in own); r['own open top']=own[:15]
    c.close()
    files=subprocess.run(['git','ls-files'],cwd=d,capture_output=True,text=True,errors='replace').stdout.split('\n')
    nx=[f for f in files if re.search(r'(^|/)nuxt\.config\.\w+$',f)]
    r['nuxt apps']=len(nx); r['nuxt files by name']=sum(bool(re.search(r'(^|/)(composables|utils|components)/.*\.(vue|[cm]?[jt]sx?)$',f)) and any(f.startswith(n.rsplit('/',1)[0]+'/' if '/' in n else '') for n in nx) for f in files) if nx else 0
    r['wasm']=sum(f.endswith('.wasm') for f in files); r['jsr.json']=sum(f.endswith('jsr.json') for f in files)
    r['serverless']=sum(bool(re.search(r'(serverless|template)\.ya?ml$',f)) for f in files)
    g=lambda rx:len(subprocess.run(['git','grep','-hIE',rx,'--','*.ts','*.tsx','*.js','*.mjs','*.jsx'],cwd=d,capture_output=True,text=True,errors='replace').stdout.splitlines())
    r['with type text']=g(r"with \{ *type: *['\"](text|bytes)"); r['raw']=g(r"from ['\"]\./?.*\.[cm]?[jt]sx?\?(raw|url)")
    r['await import(x).y']=g(r"\(await import\([^'\"`)]+\)\)[.\[]"); r['x[key]()']=g(r"[A-Za-z_]\[[a-z][A-Za-z]*\]\(")
    r['new Function/eval']=g(r"new Function\(|[^.A-Za-z]eval\(")
    res[pr]=r; json.dump(res,open(out,'w'),indent=1); shutil.rmtree(d); print(pr,r['open imports'],r['own open'],flush=True)
