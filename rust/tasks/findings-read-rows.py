"""What speaks against each row with "no", without codemap: imports that take the name, by
any path, and configs and strings that contain it. What it prints has to be read.

usage: findings-read-rows.py <owner/repo>
Reads $WORK/fresh/<owner>_<repo>.json, which refute-lists.ts writes with --out, and the
clone in $WORK/look/<owner>_<repo>.
"""

import os

WORK = os.environ.get("WORK", "/tmp/codemap-findings")
import json,subprocess,os,sys,re,collections
p=sys.argv[1]; n=p.replace('/','_'); d=WORK+'/look/'+n
rows=json.load(open(f'{WORK}/fresh/{n}.json'))['rows']
files=subprocess.run(['git','ls-files'],cwd=d,capture_output=True,text=True,errors='replace').stdout.split('\n')
code=[f for f in files if re.search(r'\.([cm]?[jt]sx?|vue|svelte|astro|mdx)$',f)]
text={}
for f in files:
    try:
        if os.path.getsize(f'{d}/{f}')<1_500_000 and not re.search(r'(lock|\.min\.|\.map$|CHANGELOG)',f): text[f]=open(f'{d}/{f}',errors='strict').read()
    except Exception: pass
IMP=re.compile(r'''(?:import|export)\s+(?:type\s+)?(?:([\w$]+)\s*,?\s*)?(?:\{([^{}]*)\}|\*\s*(?:as\s+([\w$]+))?)?\s*from\s*['"]([^'"\n]+)['"]''')
REQ=re.compile(r'''(?:const|let|var)\s+(?:\{([^{}]*)\}|([\w$]+))\s*=\s*(?:await\s+)?(?:require|import)\(\s*(?:/\*.*?\*/\s*)?['"]([^'"\n]+)['"]''')
BARE=re.compile(r'''(?:import|require|mock|importActual|requireActual|unstable_mockModule|doMock|resolve|lazy)\w*\s*(?:<[^>]*>)?\(\s*(?:/\*.*?\*/\s*)?['"`]([^'"`\n]+)['"`]|import\s+['"]([^'"\n]+)['"]''')
by=collections.defaultdict(list); star=collections.defaultdict(list); paths=collections.defaultdict(list)
def last(s): 
    s=re.sub(r'\?.*$','',s); s=re.sub(r'\.(d\.)?[cm]?[jt]sx?$|\.vue$','',s); s=re.sub(r'/index$','',s); return s.rstrip('/').split('/')[-1]
for f in code:
    t=text.get(f,'')
    for m in IMP.finditer(t):
        dflt,names,ns,src=m.groups()
        isx=t[m.start():m.start()+6]=='export'
        if names is not None:
            for x in names.split(','):
                x=re.sub(r'^type\s+','',x.strip()).split(' as ')[0].strip()
                if x: by[x].append((f,src,'re' if isx else 'im'))
        if dflt and dflt!='type': by['default'].append((f,src,'im'))
        if '*' in m.group(0).split('from')[0]: star[last(src)].append((f,src,'re' if isx else 'ns'))
        paths[last(src)].append((f,src))
    for m in REQ.finditer(t):
        names,ns,src=m.groups()
        if names:
            for x in names.split(','):
                x=x.strip().split(':')[0].strip()
                if x: by[x].append((f,src,'im'))
        else: star[last(src)].append((f,src,'ns'))
        paths[last(src)].append((f,src))
    for m in BARE.finditer(t):
        s=m.group(1) or m.group(2); paths[last(s)].append((f,s))
def stem(f): 
    f=re.sub(r'\.(d\.)?[cm]?[jt]sx?$|\.vue$','',f); return re.sub(r'/index$','',f).split('/')[-1]
pk={}
for f in files:
    if f.endswith('package.json'):
        try: pk[os.path.dirname(f)]=json.loads(text[f]).get('name')
        except Exception: pass
def pkg(f):
    x=os.path.dirname(f)
    while True:
        if x in pk: return pk[x]
        if not x: return None
        x=os.path.dirname(x)
same=lambda f,g:os.path.dirname(f)
hard=[];clear=0
for r in rows:
    f=r['file'];nm=r.get('name'); s=stem(f); P=pkg(f); why=[]
    fits=lambda src: last(src)==s or (P and (src==P or src.startswith(P+'/')))
    if r['list']=='unreached-files':
        why=[('path',)+x for x in paths.get(s,[]) if x[0]!=f]
        for g,t in text.items():
            if g not in code and g!=f and (f in t or (s+'.' in t and re.search(r'[\w/.-]*'+re.escape(s)+r'\.[cm]?[jt]s',t) and os.path.basename(f) in t)): why.append(('text',g))
    else:
        why=[('name',)+x for x in by.get(nm,[]) if x[0]!=f and fits(x[1]) and x[2]=='im']
        if nm not in('default',) and len(nm)>3:
            for g,t in text.items():
                if g==f: continue
                if g in code:
                    if re.search(r'''['"`]'''+re.escape(nm)+r'''['"`]''',t): why.append(('string',g))
                elif not g.endswith(('.md','.mdx','.txt')) and re.search(r'(?<![\w$])'+re.escape(nm)+r'(?![\w$])',t): why.append(('config',g))
            for a in star.get(s,[]):
                if a[2]=='ns' and re.search(r'\.'+re.escape(nm)+r'\b|\b'+re.escape(nm)+r'\b.*=\s*',text.get(a[0],'')): why.append(('namespace',)+a)
    if why: hard.append((r,why))
    else: clear+=1

print('####',p,'rows',len(rows),'nothing speaks against',clear,'to read',len(hard))
for r,w in hard: print(r['list'][:4],r['file'],r.get('name',''),'|',' ; '.join(' '.join(map(str,x)) for x in list(dict.fromkeys(w))[:3]))

loose=[]
hardk={(r['list'],r['file'],r.get('name')) for r,_ in hard}
for r in rows:
    if r['list']=='unreached-files' or r.get('name')=='default': continue
    w=[x for x in by.get(r['name'],[]) if x[0]!=r['file'] and not (last(x[1])==stem(r['file'])) and (x[1].startswith(('.','@/','~','#','src/')) or x[1].split('/')[0] in {str(v).split('/')[0] for v in pk.values()})]
    # another file that defines the same name and fits the path
    defs=[g for g in code if g!=r['file'] and re.search(r'(?:const|function|class|type|interface|enum|let|var)\s+'+re.escape(r['name'])+r'\b',text.get(g,''))]
    w=[x for x in w if not any(stem(g)==last(x[1]) for g in defs)]
    if w: loose.append((r,w,defs))
print('####',p,'through another path',len(loose))
for r,w,defs in loose: print(r['list'][:4],r['file'],r['name'],'|',' ; '.join(' '.join(x) for x in w[:3]),'| defined too in',defs[:2])
