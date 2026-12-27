import subprocess,sys,os,re,json,time,shutil,urllib.request,urllib.parse,signal
W=os.path.expanduser('~/tmp/cm-016/553'); WT='~/codemap'; D=os.environ.get('DIST') or WT+'/dist/index.mjs'
SMALL='uses,calls,jsx,behaviour,components,types,notes,css'
KINDS=['uses','calls','jsx','behaviour','components','types','notes','css','tests']
GATES=[dict(name='cycles',recipe='circular-imports',scope='introduced',max=0,level='error'),dict(name='complex',recipe='functions-by-cognitive-complexity',params={'min_score':15},scope='introduced',max=0,level='error'),dict(name='unimported',recipe='unimported-exports',scope='introduced',max=0,level='error')]
def sh(c,cwd): return subprocess.run(c,cwd=cwd,shell=True,capture_output=True,text=True)
def prep(which):
    src=f'{W}/m/{which}'; 
    if os.path.exists(src): return src
    os.makedirs(f'{W}/m',exist_ok=True)
    if which=='fix':
        shutil.copytree(WT+'/fixtures/minimal',src); 
        c=json.load(open(src+'/.codemap/config.json')); c['gates']=GATES+[dict(name='rules',recipe='rule-violations',max=0,level='error')]; json.dump(c,open(src+'/.codemap/config.json','w'))
        open(src+'/.gitignore','w').write('.codemap/index*\n.codemap/audit-cache\n.codemap/*.log\n')
        sh('git init -q && git add -A -f && git -c user.name=p -c user.email=p@x commit -qm a',src)
        f=src+'/src/api/client.ts'
    else:
        sh(f'cp -Rc {W}/repos/excalidraw {src}; rm -rf {src}/.codemap',W); os.makedirs(src+'/.codemap',exist_ok=True)
        json.dump(dict(gates=GATES),open(src+'/.codemap/config.json','w')); open(src+'/.git/info/exclude','a').write('.codemap\n')
        f=src+'/packages/element/src/mutateElement.ts'
    s=open(f).read(); open(f,'w').write(s+'\nexport function probeAdded(x: number) {\n  return probeInner(x);\n}\nfunction probeInner(x: number) {\n  return x + 1;\n}\nexport const probeUnused = 1;\n')
    sh('git add -A && git -c user.name=p -c user.email=p@x commit -qm b',src)
    return src
def jobs(which):
    J=[]  # (id, kind, payload)
    T=lambda n,i,**a: J.append((f'{n}:{i}','tool',n,a))
    if which=='fix':
        sc=json.load(open(WT+'/fixtures/golden/scenarios.json'))['scenarios']
        for s in sc:
            if s.get('sql'): T('query','golden#'+s['id'],sql=s['sql'])
            if s.get('recipe'): T('query_recipe',s['recipe']+'#'+s['id'],recipe=s['recipe'],params=s.get('params') or {})
        a=dict(sym='createClient',file='src/api/client.ts',comp='ProductCard',hook='usePermissions',frm='run',to='handshake',cls='Dog',q='Cl%',css='x')
    else:
        a=dict(sym='mutateElement',file='packages/element/src/mutateElement.ts',comp='Dialog',hook='useDevice',frm='restoreElements',to='isValidLinearElement',cls='Scene',q='render%')
        P={'call-path':dict([('from','restoreElements'),('to','randomInteger')]),'copies-of-file':dict(target=a['file']),'find-by-param-type':dict(type_text='AppState'),'find-call-sites':dict(callee='mutateElement'),'find-export-sites':dict(name='mutateElement'),'find-import-sites':dict(imported_name='mutateElement'),'find-jsx-usages':dict(component_name='Dialog'),'find-references':dict(name='mutateElement'),'find-symbol-references':dict(name='mutateElement',file_path=a['file']),'find-text':dict(text='excalidraw-state'),'importers-of-file':dict(target=a['file']),'migrate-deprecated':dict(symbol='mutateElement',replacement='mutate2',require_deprecated=False),'migrate-import-source':dict(old_source='clsx',new_source='classnames'),'migrate-jsx-prop':dict(old_name='className',new_name='class',component_name='Dialog'),'public-api':dict(entry='packages/element/src/index.ts'),'rename-preview':dict(old='mutateElement',new='mutateElement2'),'type-ancestors':dict(symbol_name='LibraryIndexedDBAdapter'),'type-descendants':dict(symbol_name='Error'),'unused-imports':{}}
        rs=json.loads(subprocess.run(['node',D,'recipes','--json','--root',f'{W}/m/ex'],capture_output=True,text=True).stdout); rs=rs if isinstance(rs,list) else rs['recipes']
        for r in rs: T('query_recipe',r['id'],recipe=r['id'],params=P.get(r['id'],{}))
    T('query_recipe','params:row_limit-all unimported',recipe='unimported-exports',params=dict(row_limit=-1))
    T('show','name',name=a['sym']); T('show','source',name=a['sym'],source=True); T('show','query',query=a['q'])
    T('search','text',texts=[a['sym']],format='json'); T('search','regex',texts=[a['sym']+'\\('],regex=True)
    for d in ('up','down','both'): T('impact',d,target=a['sym'],direction=d)
    T('impact','up depth1',target=a['sym'],direction='up',depth=1); T('impact','file',target=a['file'],direction='up'); T('impact','file down',target=a['file'],direction='down')
    T('impact','via dependencies',target=a['file'],via='dependencies'); T('impact','type',target=a['cls'],direction='up')
    T('affected','paths',paths=[a['file']]); T('affected','since',changed_since='HEAD~1')
    T('changes','json',base='HEAD~1',format='json'); T('changes','md',base='HEAD~1')
    T('trace','calls',**{'from':a['frm'],'to':a['to']}); T('trace','deps',**{'from':a['frm'],'to':a['to'],'via':'dependencies'}); T('trace','all',**{'from':a['frm'],'to':a['to'],'via':'all'})
    T('explore','fn',names=[a['sym']]); T('explore','comp',names=[a['comp']]); T('explore','class',names=[a['cls']])
    T('context','full'); T('context','compact',compact=True); T('context','intent',intent='refactor '+a['sym']); T('context','snip',include_snippets=True)
    T('gate','head'); T('gate','base',base='HEAD~1')
    T('decision_surface','cycles',recipe='circular-imports'); T('decision_surface','sql',sql='SELECT name, file_path, line_start FROM symbols ORDER BY file_path, line_start LIMIT 20')
    T('query','symbols',sql="SELECT name, file_path FROM symbols ORDER BY id LIMIT 50"); T('query','deps',sql="SELECT * FROM dependencies ORDER BY 1,2 LIMIT 500"); T('query_batch','x',statements=['SELECT count(*) n FROM symbols','SELECT count(*) n FROM exports'])
    T('save_baseline','s',name='p',recipe='circular-imports'); T('query_recipe','baseline',recipe='circular-imports',baseline='p'); T('list_baselines','l'); T('drop_baseline','d',name='p')
    T('apply','rename dry',recipe='rename-preview',params=dict(old=a['sym'],new=a['sym']+'X'),dry_run=True)
    T('apply','import source dry',recipe='migrate-import-source',params=dict(old_source='clsx' if which=='ex' else '~/api/client',new_source='zz'),dry_run=True)
    if which=='fix': T('ingest_coverage','c',path='coverage/coverage-final.json')
    J.append(('verify:cycles','verify','',{}))
    for u in ('files','files/'+a['file'],'schema','recipes'): J.append(('resource:'+u,'res','codemap://'+u,{}))
    C=lambda i,*c: J.append(('cli:'+i,'cli','',list(c)))
    C('file','file',a['file'],'--compact'); C('schema','schema','--compact'); C('rename','rename',a['sym'],a['sym']+'X','--dry-run','--json'); C('gate init','gate','--init','--json'); C('gate','gate','--json'); C('changes','changes','--base','HEAD~1','--json')
    C('context','context','--compact'); C('no-callers','no-callers','--json'); C('deprecated','deprecated','--json'); C('boundaries','boundaries','--json'); C('most-imported','most-imported','--json'); C('least-covered','least-covered','--json'); C('query summary','query','--summary','--json','--recipe','fan-in'); C('recipes','recipes'); C('skill','skill')
    return J
def norm(s,root):
    s=s.replace(os.path.realpath(root),'<R>').replace(root,'<R>')
    s=re.sub(r'"(indexed_at|last_modified|last_indexed_commit|created_at|elapsed_ms|elapsedMs|computed_at|last_run_at|run_count|started_at|generated_at|sha|head)"\s*:\s*("[^"]*"|[\d.]+)',r'"\1":0',s)
    s=re.sub(r'\d{4}-\d\d-\d\dT[\d:.]+Z','<T>',s); s=re.sub(r'([0-9a-f]{64}:)+[0-9a-f]{64}','<fp>',s); s=re.sub(r'\b[0-9a-f]{40}\b','<sha>',s); s=re.sub(r'(\d+(\.\d+)?) ?(ms|seconds?|s ago|minutes? ago)','<t>',s)
    return s
def variant(which,name,drop,port,extra={}):
    src=prep(which); root=f'{W}/m/{which}-{name}'; sh(f'rm -rf {root}; cp -Rc {src} {root}',W)
    env=dict(os.environ,CODEMAP_PROBE_DROP=drop,**extra,**({'CODEMAP_PROBE_FLAG':'1'} if name.startswith('flag') else {}))
    r=subprocess.run(['nice','-n','15','node',D,'--full'],cwd=root,env=env,capture_output=True,text=True)
    if r.returncode: print(name,'INDEX FAIL',r.stderr[-500:]); return
    if name.endswith('notables'):
        import sqlite3; db=sqlite3.connect(root+'/.codemap/index.db'); db.execute('PRAGMA foreign_keys=OFF')
        for t in ['bindings','references','scopes','call_sources','calls','jsx_attributes','jsx_elements','async_calls','try_catch','decorators','runtime_markers','components','type_members','type_heritage','function_params','markers','css_variables','css_classes','css_keyframes']: db.execute(f'DROP TABLE "{t}"')
        db.commit(); db.close()
    if which=='fix': subprocess.run(['node',D,'ingest-coverage','coverage/coverage-final.json'],cwd=root,env=env,capture_output=True)
    sv=subprocess.Popen(['nice','-n','15','node',D,'serve','--no-watch','--port',str(port)],cwd=root,env=env,stdout=subprocess.DEVNULL,stderr=open(f'{W}/out/serve-{which}-{name}.log','w'))
    B=f'http://127.0.0.1:{port}'
    for _ in range(100):
        try: urllib.request.urlopen(B+'/health',timeout=2); break
        except Exception: time.sleep(.1)
    def http(path,body=None):
        rq=urllib.request.Request(B+path,data=None if body is None else json.dumps(body).encode(),headers={'Content-Type':'application/json'})
        try: return urllib.request.urlopen(rq,timeout=110).read().decode()
        except urllib.error.HTTPError as e: return f'HTTP {e.code} '+e.read().decode()
        except Exception as e: return 'EXC '+str(e)
    out={}
    try:
        for i,k,n,a in jobs(which):
            t=time.time()
            if k=='tool': o=http('/tool/'+n,a)
            elif k=='res': o=http('/resources/'+urllib.parse.quote(n,safe=''))
            elif k=='verify':
                s=json.loads(http('/tool/decision_surface',dict(sql='SELECT name, file_path, line_start FROM symbols ORDER BY file_path, line_start LIMIT 5'))); o=http('/tool/verify',dict(surface=s,cite=re.findall(r'sig_\w+',json.dumps(s))[:2]))
            else:
                p=subprocess.run(['nice','-n','15','node',D,*a],cwd=root,env=env,capture_output=True,text=True,timeout=110); o=f'{p.returncode}\n'+p.stdout
            out[i]=dict(o=norm(o,root),t=round(time.time()-t,3))
    finally: sv.terminate(); sv.wait()
    json.dump(out,open(f'{W}/out/m-{which}-{name}.json','w')); print(which,name,len(out),flush=True)
if __name__=='__main__':
    which=sys.argv[1]; names=sys.argv[2:] or ['all','all2']+KINDS+['small']
    for j,n in enumerate(names):
        drop='' if n in('all','all2','flagall') else SMALL if n in('flagsmall','notables') else 'uses,calls' if n=='flagmedium' else SMALL if n=='small' else n.replace('+',',')
        variant(which,n,drop,7950+j)
        if n not in ('all','small'): shutil.rmtree(f'{W}/m/{which}-{n}',ignore_errors=True)
