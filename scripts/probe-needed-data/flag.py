import subprocess,sys,os,sqlite3,shutil
W=os.path.expanduser('~/tmp/cm-016/553'); repo=sys.argv[1]
R=f'{W}/m/flag-{repo}'; shutil.rmtree(R,ignore_errors=True); os.makedirs(W+'/m',exist_ok=True); subprocess.run(f'cp -Rc {W}/repos/{repo} {R}; rm -rf {R}/.codemap',shell=True)
env=dict(os.environ,CODEMAP_PROBE_DROP='',CODEMAP_PROBE_FLAG='1')
p=subprocess.run(['nice','-n','15','node',W+'/builds/p4/dist/index.mjs','--full'],cwd=R,env=env,capture_output=True,text=True); print(p.returncode)
T='''EXISTS(SELECT 1 FROM symbols s JOIN bindings b ON b.resolved_symbol_id=s.id JOIN "references" r ON r.id=b.reference_id WHERE s.file_path=e.file_path AND s.name=COALESCE(e.re_export_imported_name,e.name) AND s.parent_name IS NULL AND r.file_path=s.file_path AND r.is_write=0 AND r.line_start NOT BETWEEN s.line_start AND s.line_end AND NOT EXISTS(SELECT 1 FROM exports x WHERE x.file_path=r.file_path AND x.is_re_export=0 AND ((x.local_line=r.line_start AND x.local_column=r.column_start) OR (x.line_start=r.line_start AND x.column_start=r.column_start))))'''
db=sqlite3.connect(R+'/.codemap/index.db')
print(repo,'truth,flag,count',db.execute(f'SELECT {T} t, used_in_file f, count(*) FROM exports e WHERE is_re_export=0 GROUP BY 1,2').fetchall())
for r in db.execute(f'SELECT e.file_path,e.name,e.line_start,{T} t, used_in_file f FROM exports e WHERE is_re_export=0 AND t IS NOT f LIMIT 12'): print(r)
shutil.rmtree(R,ignore_errors=True)
