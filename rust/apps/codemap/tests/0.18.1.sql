-- What 0.18.1 runs on an index of another version: it deletes the tables that it
-- knows by name, and makes its own. Recorded, so it never changes.
PRAGMA foreign_keys = OFF;
BEGIN;
DROP TABLE IF EXISTS evented_calls;
DROP TABLE IF EXISTS file_churn_ingest;
DROP TABLE IF EXISTS jsdoc_tags;
DROP TABLE IF EXISTS source_fts;
DROP TABLE IF EXISTS unresolved_calls;
DROP VIEW IF EXISTS unlinked_files;
DROP VIEW IF EXISTS framework_entry_files;
DROP VIEW IF EXISTS test_files;
DROP VIEW IF EXISTS package_imports;
DROP TABLE IF EXISTS entry_file_globs;
DROP TABLE IF EXISTS package_mentions;
DROP TABLE IF EXISTS declared_packages;
DROP TABLE IF EXISTS package_entries;
DROP TABLE IF EXISTS parse_errors;
DROP TABLE IF EXISTS decorators;
DROP TABLE IF EXISTS try_catch;
DROP TABLE IF EXISTS async_calls;
DROP TABLE IF EXISTS jsx_attributes;
DROP TABLE IF EXISTS jsx_elements;
DROP TABLE IF EXISTS module_cycles;
DROP TABLE IF EXISTS dynamic_imports;
DROP TABLE IF EXISTS re_export_chains;
DROP TABLE IF EXISTS function_params;
DROP TABLE IF EXISTS runtime_markers;
DROP TABLE IF EXISTS test_suites;
DROP TABLE IF EXISTS file_metrics;
DROP TABLE IF EXISTS file_churn;
DROP TABLE IF EXISTS call_sources;
DROP TABLE IF EXISTS bindings;
DROP TABLE IF EXISTS "references";
DROP TABLE IF EXISTS calls;
DROP TABLE IF EXISTS suppressions;
DROP TABLE IF EXISTS scopes;
DROP TABLE IF EXISTS import_specifiers;
DROP TABLE IF EXISTS type_members;
DROP TABLE IF EXISTS type_heritage;
DROP TABLE IF EXISTS dependencies;
DROP TABLE IF EXISTS markers;
DROP TABLE IF EXISTS components;
DROP TABLE IF EXISTS imports;
DROP TABLE IF EXISTS exports;
DROP TABLE IF EXISTS symbols;
DROP TABLE IF EXISTS css_variables;
DROP TABLE IF EXISTS css_classes;
DROP TABLE IF EXISTS css_keyframes;
DROP TABLE IF EXISTS clone_instances;
DROP TABLE IF EXISTS clone_groups;
DROP TABLE IF EXISTS clone_token_streams;
DROP TABLE IF EXISTS boundary_rules;
DROP TABLE IF EXISTS banned_import_rules;
DROP TABLE IF EXISTS banned_call_rules;
DROP TABLE IF EXISTS files;
DROP TABLE IF EXISTS meta;
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  language TEXT NOT NULL,
  last_modified INTEGER NOT NULL,
  indexed_at INTEGER NOT NULL,
  is_barrel INTEGER NOT NULL DEFAULT 0,
  has_side_effects INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS parse_errors (
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  line INTEGER NOT NULL,
  column INTEGER NOT NULL,
  message TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_parse_errors_file ON parse_errors(file_path);
CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,
  signature TEXT NOT NULL,
  is_exported INTEGER NOT NULL DEFAULT 0,
  is_default_export INTEGER NOT NULL DEFAULT 0,
  members TEXT,
  doc_comment TEXT,
  value TEXT,
  parent_name TEXT,
  visibility TEXT,
  complexity REAL,
  cognitive_complexity INTEGER,
  name_line INTEGER NOT NULL DEFAULT 0,
  name_column_start INTEGER NOT NULL DEFAULT 0,
  name_column_end INTEGER NOT NULL DEFAULT 0,
  scope_local_id INTEGER NOT NULL DEFAULT 0,
  body_line_count INTEGER,
  param_count INTEGER,
  nesting_depth INTEGER,
  return_type TEXT,
  is_async INTEGER NOT NULL DEFAULT 0,
  is_generator INTEGER NOT NULL DEFAULT 0,
  body_hash TEXT,
  class_scope_id INTEGER,
  value_type TEXT,
  object_path TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS file_metrics (
  file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE,
  total_lines INTEGER NOT NULL,
  code_lines INTEGER NOT NULL,
  blank_lines INTEGER NOT NULL,
  comment_lines INTEGER NOT NULL,
  let_count INTEGER NOT NULL DEFAULT 0,
  const_count INTEGER NOT NULL DEFAULT 0,
  var_count INTEGER NOT NULL DEFAULT 0,
  function_count INTEGER NOT NULL DEFAULT 0,
  arrow_count INTEGER NOT NULL DEFAULT 0,
  class_count INTEGER NOT NULL DEFAULT 0,
  interface_count INTEGER NOT NULL DEFAULT 0,
  export_count INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS file_churn (
  file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE,
  commit_count INTEGER NOT NULL,
  weighted_commits REAL NOT NULL,
  lines_added INTEGER,
  lines_removed INTEGER,
  last_commit_at TEXT,
  churn_trend TEXT,
  computed_at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('git', 'config')),
  commit_days TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  source TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'import' CHECK (kind IN ('import', 'require')),
  resolved_path TEXT,
  specifiers TEXT NOT NULL,
  is_type_only INTEGER NOT NULL DEFAULT 0,
  line_number INTEGER NOT NULL,
  line_end INTEGER
) STRICT;
-- External: SQLite stores comments inside CREATE TABLE, and some versions' DROP COLUMN then fails.
CREATE TABLE IF NOT EXISTS exports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  re_export_source TEXT,
  re_export_resolved_path TEXT,
  re_export_imported_name TEXT,
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,
  column_start INTEGER NOT NULL,
  column_end INTEGER NOT NULL,
  local_line INTEGER,
  local_column INTEGER,
  is_re_export INTEGER NOT NULL DEFAULT 0,
  statement_line_start INTEGER,
  is_type_only INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS components (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  name TEXT NOT NULL,
  props_type TEXT,
  hooks_used TEXT NOT NULL,
  is_default_export INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS dependencies (
  from_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  to_path TEXT NOT NULL,
  -- Edge provenance: 'static' for import / re-export, 'dynamic' for a
  -- resolved literal import(). Composite PK keeps one row per pair and
  -- static edges insert first, so they win collisions (INSERT OR IGNORE).
  kind TEXT NOT NULL DEFAULT 'static' CHECK (kind IN ('static', 'dynamic')),
  PRIMARY KEY (from_path, to_path)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS markers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  line_number INTEGER NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  column_start INTEGER NOT NULL DEFAULT 0,
  column_end INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS css_variables (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  name TEXT NOT NULL,
  value TEXT,
  scope TEXT NOT NULL,
  line_number INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS css_classes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_module INTEGER NOT NULL DEFAULT 0,
  line_number INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS css_keyframes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  name TEXT NOT NULL,
  line_number INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  caller_name TEXT NOT NULL,
  caller_scope TEXT NOT NULL,
  callee_name TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  column_start INTEGER NOT NULL,
  column_end INTEGER NOT NULL,
  args_count INTEGER,
  is_method_call INTEGER NOT NULL DEFAULT 0,
  is_constructor_call INTEGER NOT NULL DEFAULT 0,
  is_optional_chain INTEGER NOT NULL DEFAULT 0,
  is_optional_member INTEGER NOT NULL DEFAULT 0,
  callee_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  callee_resolution_kind TEXT CHECK (
    callee_resolution_kind IS NULL OR callee_resolution_kind IN (
      'same-file', 'imported', 're-exported', 'library', 'global',
      'unresolved', 'key'
    )
  ),
  provenance TEXT CHECK (
    provenance IS NULL OR provenance IN ('ast', 'creates')
  ),
  -- Same file as the call, so both are always replaced together. A foreign
  -- key would need an index.
  caller_symbol_id INTEGER,
  this_class_scope_id INTEGER,
  this_is_static INTEGER NOT NULL DEFAULT 0,
  scope_local_id INTEGER,
  receiver_type TEXT,
  receiver_symbol_id INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS call_sources (
  source_path TEXT NOT NULL,
  file_path TEXT NOT NULL,
  PRIMARY KEY (source_path, file_path)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS type_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  symbol_name TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT,
  is_optional INTEGER NOT NULL DEFAULT 0,
  is_readonly INTEGER NOT NULL DEFAULT 0,
  doc_comment TEXT,
  line_start INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS type_heritage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  child_file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  child_name TEXT NOT NULL,
  child_kind TEXT NOT NULL,
  child_line_start INTEGER NOT NULL,
  child_scope_local_id INTEGER NOT NULL DEFAULT 0,
  child_class_scope_id INTEGER NOT NULL DEFAULT 0,
  relation TEXT NOT NULL CHECK (relation IN ('extends', 'implements')),
  base_simple_name TEXT NOT NULL,
  base_qualified_name TEXT,
  base_file_path TEXT,
  base_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  resolution_kind TEXT NOT NULL CHECK (
    resolution_kind IN ('same-file', 'imported', 'qualified-unresolved', 'unresolved')
  ),
  type_args TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS scopes (
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  local_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('module','function','arrow','class','method','interface','type-alias','for','catch','namespace')),
  parent_local_id INTEGER,
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,
  owner_symbol_name TEXT,
  PRIMARY KEY (file_path, local_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS "references" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  name TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  column_start INTEGER NOT NULL,
  column_end INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('value','type','jsx','member')),
  scope_local_id INTEGER NOT NULL DEFAULT 0,
  is_write INTEGER NOT NULL DEFAULT 0,
  is_optional_member INTEGER NOT NULL DEFAULT 0,
  is_shorthand INTEGER NOT NULL DEFAULT 0,
  unindexed_scope_local_id INTEGER,
  is_qualifier INTEGER NOT NULL DEFAULT 0,
  taken_members TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS bindings (
  reference_id INTEGER PRIMARY KEY REFERENCES "references"(id) ON DELETE CASCADE,
  resolved_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  resolution_kind TEXT NOT NULL CHECK (resolution_kind IN (
    'same-file','imported','re-exported','global','unresolved'
  )),
  is_external INTEGER NOT NULL DEFAULT 0
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS test_suites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('describe','it','test','suite','context')),
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,
  parent_suite_id INTEGER REFERENCES test_suites(id) ON DELETE CASCADE,
  is_skipped INTEGER NOT NULL DEFAULT 0,
  is_only INTEGER NOT NULL DEFAULT 0,
  is_todo INTEGER NOT NULL DEFAULT 0,
  is_conditional INTEGER NOT NULL DEFAULT 0,
  framework TEXT NOT NULL CHECK (framework IN ('vitest','jest','bun-test','node-test','mocha','unknown'))
) STRICT;
CREATE TABLE IF NOT EXISTS runtime_markers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('console','debugger','throw','process-env')),
  line_start INTEGER NOT NULL,
  column_start INTEGER NOT NULL,
  column_end INTEGER NOT NULL,
  detail TEXT,
  scope_local_id INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS function_params (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  owner_name TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  type_text TEXT,
  default_text TEXT,
  is_rest INTEGER NOT NULL DEFAULT 0,
  is_optional INTEGER NOT NULL DEFAULT 0,
  line_start INTEGER NOT NULL,
  column_start INTEGER NOT NULL,
  column_end INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS re_export_chains (
  from_file TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  from_name TEXT NOT NULL,
  to_file TEXT NOT NULL,
  to_name TEXT NOT NULL,
  hops INTEGER NOT NULL,
  truncated INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (from_file, from_name)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS module_cycles (
  file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE,
  cycle_id INTEGER NOT NULL,
  cycle_size INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('static', 'lazy', 'type')),
  path TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS dynamic_imports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  line_start INTEGER NOT NULL,
  column_start INTEGER NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('literal','template','expression','type')),
  source_text TEXT,
  resolved_path TEXT,
  in_async_fn INTEGER NOT NULL DEFAULT 0,
  scope_local_id INTEGER NOT NULL DEFAULT 0,
  returned_to TEXT,
  type_taken TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS jsx_elements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  component_name TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,
  column_start INTEGER NOT NULL,
  column_end INTEGER NOT NULL,
  is_self_closing INTEGER NOT NULL DEFAULT 0,
  is_fragment INTEGER NOT NULL DEFAULT 0,
  namespace_prefix TEXT,
  -- Same file as the element, so both are always replaced together. A foreign
  -- key would need an index.
  parent_element_id INTEGER,
  children_count INTEGER NOT NULL DEFAULT 0,
  is_lowercase INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS jsx_attributes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  element_id INTEGER NOT NULL REFERENCES jsx_elements(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  line INTEGER NOT NULL,
  column_start INTEGER NOT NULL,
  column_end INTEGER NOT NULL,
  value_kind TEXT NOT NULL CHECK (value_kind IN ('string','expression','boolean','spread','element')),
  value_text TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS async_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  caller_scope TEXT NOT NULL,
  awaited_expression TEXT,
  awaited_callee_name TEXT,
  line_start INTEGER NOT NULL,
  column_start INTEGER NOT NULL,
  in_loop INTEGER NOT NULL DEFAULT 0,
  in_try INTEGER NOT NULL DEFAULT 0,
  scope_local_id INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS try_catch (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  containing_scope_local_id INTEGER NOT NULL DEFAULT 0,
  try_line_start INTEGER NOT NULL,
  try_line_end INTEGER NOT NULL,
  has_catch INTEGER NOT NULL DEFAULT 0,
  catch_param TEXT,
  catch_rethrows INTEGER NOT NULL DEFAULT 0,
  catch_logs_only INTEGER NOT NULL DEFAULT 0,
  catch_is_empty INTEGER NOT NULL DEFAULT 0,
  has_finally INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS decorators (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  target_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('class','method','property','parameter','accessor')),
  name TEXT NOT NULL,
  line INTEGER NOT NULL,
  column_start INTEGER NOT NULL,
  args_text TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS import_specifiers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  import_id INTEGER REFERENCES imports(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  line INTEGER NOT NULL,
  column_start INTEGER NOT NULL,
  column_end INTEGER NOT NULL,
  imported_name TEXT NOT NULL,
  imported_line INTEGER,
  imported_column INTEGER,
  local_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('named','default','namespace','side-effect')),
  is_type_only INTEGER NOT NULL DEFAULT 0,
  specifier_column_start INTEGER,
  specifier_column_end INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS suppressions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  line_number INTEGER NOT NULL,
  recipe_id TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS query_baselines (
  name TEXT PRIMARY KEY,
  recipe_id TEXT,
  sql TEXT NOT NULL,
  rows_json TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  git_ref TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS coverage (
  file_path        TEXT    NOT NULL,
  name             TEXT    NOT NULL,
  line_start       INTEGER NOT NULL,
  coverage_pct     REAL,
  hit_statements   INTEGER NOT NULL,
  total_statements INTEGER NOT NULL,
  PRIMARY KEY (file_path, name, line_start)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS recipe_recency (
  recipe_id   TEXT PRIMARY KEY,
  last_run_at INTEGER NOT NULL,
  run_count   INTEGER NOT NULL DEFAULT 1
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS boundary_rules (
  name      TEXT PRIMARY KEY,
  from_glob TEXT NOT NULL,
  to_glob   TEXT NOT NULL,
  action    TEXT NOT NULL CHECK (action IN ('deny', 'allow'))
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS banned_import_rules (
  name        TEXT PRIMARY KEY,
  from_glob   TEXT NOT NULL,
  source_glob TEXT NOT NULL,
  message     TEXT
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS banned_call_rules (
  name        TEXT PRIMARY KEY,
  from_glob   TEXT NOT NULL,
  callee_glob TEXT NOT NULL,
  message     TEXT
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS clone_token_streams (
  content_hash TEXT NOT NULL,
  mode         TEXT NOT NULL CHECK (mode IN ('strict','renamed','loose')),
  token_count  INTEGER NOT NULL,
  tokens       TEXT NOT NULL,
  lines        TEXT NOT NULL,
  PRIMARY KEY (content_hash, mode)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS clone_groups (
  id             INTEGER PRIMARY KEY,
  mode           TEXT NOT NULL CHECK (mode IN ('strict','renamed','loose')),
  token_length   INTEGER NOT NULL,
  instance_count INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS clone_instances (
  id           INTEGER PRIMARY KEY,
  group_id     INTEGER NOT NULL REFERENCES clone_groups(id) ON DELETE CASCADE,
  file_path    TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  line_start   INTEGER NOT NULL,
  line_end     INTEGER NOT NULL,
  token_start  INTEGER NOT NULL,
  token_length INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_clone_instances_file ON clone_instances(file_path);
CREATE INDEX IF NOT EXISTS idx_clone_instances_group ON clone_instances(group_id);
CREATE TABLE IF NOT EXISTS package_entries (
  declared_in TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  package_name  TEXT,
  is_private    INTEGER NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('package','export')),
  subpath       TEXT,
  file_path     TEXT REFERENCES files(path) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS declared_packages (
  declared_in TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  package     TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('dependencies','devDependencies','peerDependencies','optionalDependencies')),
  version     TEXT NOT NULL,
  imported_as TEXT NOT NULL,
  short_name  TEXT,
  commands    TEXT,
  required_peers TEXT,
  PRIMARY KEY (declared_in, package, kind)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS package_mentions (
  file_path   TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  package     TEXT NOT NULL,
  line_number INTEGER,
  word        TEXT NOT NULL,
  is_possible INTEGER NOT NULL,
  PRIMARY KEY (file_path, package)
) STRICT, WITHOUT ROWID;
CREATE VIEW IF NOT EXISTS package_imports AS
WITH sources(file_path, line_number, source, is_type_only, is_resolved) AS (
  SELECT file_path, line_number, source, is_type_only, resolved_path IS NOT NULL
  FROM imports
  WHERE resolved_path IS NULL OR instr(resolved_path, 'node_modules/') > 0
  UNION ALL
  SELECT file_path, line_start, re_export_source, 0, NULL
  FROM exports
  WHERE is_re_export = 1 AND re_export_resolved_path IS NULL
  UNION ALL
  SELECT file_path, line_start, source_text, 0, resolved_path IS NOT NULL
  FROM dynamic_imports
  WHERE source_kind = 'literal'
    AND (resolved_path IS NULL OR instr(resolved_path, 'node_modules/') > 0)
),
named AS (
  SELECT *, substr(source, 1, instr(source || '/', '/') - 1) AS first_part
  FROM sources
  WHERE source NOT GLOB '[./#~]*' AND source NOT GLOB '@/*' AND source <> ''
    AND (source NOT GLOB '*:*' OR source GLOB 'node:*')
)
SELECT file_path, line_number,
  CASE
    WHEN source GLOB 'node:*' OR first_part IN (
      'assert','async_hooks','buffer','child_process','cluster','console','constants','crypto','dgram','diagnostics_channel','dns','domain','events','fs','http','http2','https','inspector','module','net','os','path','perf_hooks','process','punycode','querystring','readline','repl','stream','string_decoder','sys','timers','tls','trace_events','tty','url','util','v8','vm','wasi','worker_threads','zlib'
    ) THEN 'node'
    WHEN source GLOB '@*' THEN first_part || '/' ||
      substr(source, length(first_part) + 2, instr(substr(source, length(first_part) + 2) || '/', '/') - 1)
    ELSE first_part
  END AS package,
  is_type_only, is_resolved
FROM named;
CREATE TABLE IF NOT EXISTS entry_file_globs (
  glob TEXT PRIMARY KEY
) STRICT, WITHOUT ROWID;
CREATE VIEW IF NOT EXISTS framework_entry_files AS
WITH
framework_folders(config, folder, stems) AS (
  VALUES
('docusaurus.config.*', 'src/pages/', NULL),
('docusaurus.config.*', 'src/theme/', NULL),
('next.config.*', 'pages/', NULL),
('next.config.*', 'src/pages/', NULL),
('next.config.*', 'app/', ' template default loading error global-error not-found forbidden unauthorized sitemap robots manifest icon apple-icon opengraph-image twitter-image '),
('next.config.*', 'src/app/', ' template default loading error global-error not-found forbidden unauthorized sitemap robots manifest icon apple-icon opengraph-image twitter-image '),
('astro.config.*', 'src/pages/', NULL),
('nuxt.config.*', 'server/api/', NULL),
('nuxt.config.*', 'server/routes/', NULL),
('nuxt.config.*', 'server/middleware/', NULL),
('nuxt.config.*', 'server/plugins/', NULL),
('nuxt.config.*', 'server/tasks/', NULL),
('nuxt.config.*', 'server/modules/', NULL),
('nuxt.config.*', 'server/utils/', NULL),
('react-router.config.*', 'app/routes/', NULL),
('remix.config.*', 'app/routes/', NULL)
),
code_files AS MATERIALIZED (
  SELECT
path,
dir,
substr(path, length(dir) + 1) AS name
  FROM (
SELECT path, rtrim(path, replace(path, '/', '')) AS dir
FROM files
WHERE language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
  )
),
package_folders AS MATERIALIZED (
  SELECT substr(path, 1, length(path) - length('package.json')) AS dir
  FROM files
  WHERE path = 'package.json' OR path GLOB '*/package.json'
),
next_apps AS MATERIALIZED (
  SELECT DISTINCT COALESCE(
(
  SELECT m.dir
  FROM package_folders m
  WHERE substr(i.file_path, 1, length(m.dir)) = m.dir
  ORDER BY length(m.dir) DESC
  LIMIT 1
),
''
  ) AS dir
  FROM (
SELECT file_path FROM imports WHERE source = 'next'
UNION
SELECT file_path FROM imports WHERE source GLOB 'next/*'
  ) i
),
-- SvelteKit 3 has no config file of its own.
kit_apps AS MATERIALIZED (
  SELECT DISTINCT substr(declared_in, 1, length(declared_in) - length('package.json')) AS dir
  FROM declared_packages
  WHERE package = '@sveltejs/kit'
),
nitro_apps AS MATERIALIZED (
  SELECT dir FROM code_files WHERE name GLOB 'nitro.config.*'
  UNION
  SELECT substr(declared_in, 1, length(declared_in) - length('package.json'))
  FROM declared_packages
  WHERE package IN ('nitro', 'nitropack')
),
framework_roots AS MATERIALIZED (
  SELECT c.dir || ff.folder AS folder, ff.stems
  FROM code_files c
  JOIN framework_folders ff ON c.name GLOB ff.config
  UNION
  SELECT a.dir || ff.folder, ff.stems
  FROM next_apps a
  JOIN framework_folders ff ON ff.config = 'next.config.*'
  UNION
  -- Nuxt hands its server/ folder to Nitro.
  SELECT a.dir || ff.folder, ff.stems
  FROM nitro_apps a
  JOIN framework_folders ff ON ff.config = 'nuxt.config.*'
  UNION
  SELECT dir || 'src/params/', NULL FROM kit_apps
),
built_in(path) AS (
  SELECT path
  FROM code_files
  WHERE name IN (
  '+page.ts', '+page.js', '+page.server.ts', '+page.server.js',
  '+layout.ts', '+layout.js', '+layout.server.ts', '+layout.server.js',
  '+server.ts', '+server.js', '+error.ts', '+error.js'
)
OR (
  (dir GLOB 'app/*' OR dir GLOB '*/app/*')
  AND name IN (
    'page.tsx', 'page.ts', 'page.jsx', 'page.js',
    'layout.tsx', 'layout.ts', 'layout.jsx', 'layout.js',
    'route.tsx', 'route.ts', 'route.jsx', 'route.js'
  )
)
  UNION ALL
  SELECT f.path
  FROM framework_roots fr
  -- The paths in a folder sort between "folder/" and "folder0".
  CROSS JOIN files p
ON p.path > fr.folder AND p.path < rtrim(fr.folder, '/') || '0'
  CROSS JOIN code_files f ON f.path = p.path
  WHERE fr.stems IS NULL
OR instr(fr.stems, ' ' || substr(f.name, 1, instr(f.name, '.') - 1) || ' ') > 0
  UNION ALL
  -- Next.js runs these from the root of an app, or from its src folder.
  SELECT path FROM code_files
  WHERE (
  substr(name, 1, instr(name, '.') - 1) IN ('instrumentation', 'instrumentation-client', 'mdx-components')
  OR name IN ('middleware.ts', 'middleware.js', 'proxy.ts', 'proxy.js')
)
AND CASE
    WHEN dir = 'src/' OR dir GLOB '*/src/' THEN substr(dir, 1, length(dir) - 4)
    ELSE dir
  END IN (
    SELECT dir FROM code_files WHERE name GLOB 'next.config.*'
    UNION
    SELECT dir FROM next_apps
  )
  UNION ALL
  SELECT c.path
  FROM kit_apps k
  JOIN code_files c ON c.dir = k.dir || 'src/'
  WHERE c.name IN (
'hooks.ts', 'hooks.js', 'hooks.server.ts', 'hooks.server.js',
'hooks.client.ts', 'hooks.client.js', 'params.ts', 'params.js'
  )
  UNION ALL
  -- Storybook reads every export of these.
  SELECT path FROM code_files WHERE name GLOB '*.stories.*' AND name NOT GLOB '*.stories.*.*'
  UNION ALL
  -- Tools look for their config where they start: beside a package.json.
  SELECT path FROM code_files
  WHERE name GLOB '*.config.*'
AND (
  dir = '' OR dir IN (SELECT dir FROM package_folders)
  OR NOT EXISTS (SELECT 1 FROM package_folders)
)
  UNION ALL
  SELECT c.path
  FROM code_files a
  JOIN code_files c ON c.dir = a.dir || 'src/'
  WHERE a.name GLOB 'astro.config.*' AND c.name GLOB 'content.config.*'
  UNION ALL
  -- Tools find these by their names.
  SELECT path FROM code_files
  WHERE name GLOB '.*' OR '/' || dir GLOB '*/.storybook/'
OR name GLOB '[gG]ulpfile.*' OR name GLOB '[gG]runtfile.*'
OR name GLOB 'vitest.workspace.*' OR name GLOB '*.bench.*'
-- These tools look for the config nearest to each file that they check.
OR name GLOB 'eslint.config.*' OR name GLOB 'oxlint.config.*' OR name GLOB 'prettier.config.*'
OR name GLOB 'stylelint.config.*' OR name GLOB 'lint-staged.config.*'
OR ('/' || dir GLOB '*/__checks__/*' AND name GLOB '*.check.*')
  UNION ALL
  SELECT c.path
  FROM declared_packages n
  JOIN code_files c
ON substr(c.dir, 1, length(n.declared_in) - length('package.json')) = substr(n.declared_in, 1, length(n.declared_in) - length('package.json'))
  WHERE n.package = 'nextra' AND c.name GLOB '_meta.*'
)
SELECT path, MIN(rule) AS rule
FROM (
  SELECT path, 'built-in' AS rule FROM built_in
  UNION ALL
  SELECT f.path, 'setting'
  FROM entry_file_globs g
  JOIN files f ON f.path GLOB g.glob
)
GROUP BY path;
CREATE VIEW IF NOT EXISTS test_files AS
SELECT f.path
FROM files f
WHERE '/' || f.path GLOB '*/__tests__/*'
  OR '/' || f.path GLOB '*/__mocks__/*'
  OR '/' || f.path GLOB '*/test/*'
  OR '/' || f.path GLOB '*/tests/*'
  OR '/' || f.path GLOB '*.test.*'
  OR '/' || f.path GLOB '*.test-d.*'
  OR '/' || f.path GLOB '*.spec.*'
  OR '/' || f.path GLOB '*.e2e.*'
  OR EXISTS (SELECT 1 FROM test_suites ts WHERE ts.file_path = f.path);
CREATE VIEW IF NOT EXISTS import_only_files AS
SELECT path FROM files WHERE language IN ('astro','mdx','svelte','vue');
CREATE VIEW IF NOT EXISTS unlinked_files AS
WITH RECURSIVE linked(path) AS (
  SELECT path FROM framework_entry_files
  UNION
  SELECT path FROM test_files
  UNION
  SELECT file_path FROM package_entries WHERE kind = 'export'
  UNION
  SELECT path FROM import_only_files
  UNION
  -- TypeScript reads declarations, and pages load public files by URL.
  SELECT path FROM files WHERE path GLOB '*.d.*ts' OR '/' || path GLOB '*/public/*'
  UNION
  SELECT d.to_path FROM linked l CROSS JOIN dependencies d ON d.from_path = l.path
)
SELECT path
FROM files
WHERE language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
  AND path NOT IN (SELECT path FROM linked WHERE path IS NOT NULL);
CREATE VIEW IF NOT EXISTS import_only_uses AS
SELECT s.id AS symbol_id, i.file_path,
  COALESCE(p.imported_line, p.line) AS line_start,
  COALESCE(p.imported_column, p.column_start) AS column_start,
  p.kind = 'namespace' AS is_whole_module
FROM symbols s
CROSS JOIN exports e ON e.file_path = s.file_path AND e.is_re_export = 0
  AND COALESCE(e.re_export_imported_name, e.name) = s.name
CROSS JOIN imports i ON i.resolved_path = e.file_path
CROSS JOIN import_only_files f ON f.path = i.file_path
CROSS JOIN import_specifiers p ON p.import_id = i.id
  AND (p.imported_name = e.name OR p.kind = 'namespace')
WHERE s.is_exported = 1 AND s.scope_local_id = 0
UNION ALL
SELECT s.id, i.file_path,
  COALESCE(p.imported_line, p.line),
  COALESCE(p.imported_column, p.column_start),
  p.kind = 'namespace'
FROM symbols s
CROSS JOIN re_export_chains r ON r.to_file = s.file_path
  AND (r.to_name = s.name OR s.is_default_export = 1 AND r.to_name = 'default')
CROSS JOIN imports i ON i.resolved_path = r.from_file
CROSS JOIN import_only_files f ON f.path = i.file_path
CROSS JOIN import_specifiers p ON p.import_id = i.id
  AND (p.imported_name = r.from_name OR p.kind = 'namespace')
WHERE s.is_exported = 1 AND s.scope_local_id = 0;
CREATE INDEX IF NOT EXISTS idx_symbols_name_covering ON symbols(name, kind, file_path, line_start, line_end, signature, is_exported, parent_name, visibility);
CREATE INDEX IF NOT EXISTS idx_symbols_kind ON symbols(kind, is_exported, name, file_path);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_path);
CREATE INDEX IF NOT EXISTS idx_symbols_exported ON symbols(name, kind, file_path, signature)
  WHERE is_exported = 1;
CREATE INDEX IF NOT EXISTS idx_symbols_visibility ON symbols(visibility, file_path, name, line_start)
  WHERE visibility IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_symbols_async ON symbols(file_path, name, return_type)
  WHERE is_async = 1;
CREATE INDEX IF NOT EXISTS idx_symbols_body_hash ON symbols(body_hash)
  WHERE body_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_imports_source ON imports(source, file_path);
CREATE INDEX IF NOT EXISTS idx_imports_resolved ON imports(resolved_path, file_path);
CREATE INDEX IF NOT EXISTS idx_imports_file ON imports(file_path);
CREATE INDEX IF NOT EXISTS idx_exports_name ON exports(name, file_path, kind, is_default);
CREATE INDEX IF NOT EXISTS idx_exports_position ON exports(file_path, line_start);
CREATE INDEX IF NOT EXISTS idx_exports_re_export ON exports(is_re_export, file_path);
CREATE INDEX IF NOT EXISTS idx_components_name ON components(name, file_path, props_type, hooks_used);
CREATE INDEX IF NOT EXISTS idx_components_file ON components(file_path, name);
CREATE INDEX IF NOT EXISTS idx_dependencies_to ON dependencies(to_path, from_path);
CREATE INDEX IF NOT EXISTS idx_markers_kind ON markers(kind, file_path, line_number, content);
CREATE INDEX IF NOT EXISTS idx_markers_file ON markers(file_path);
CREATE INDEX IF NOT EXISTS idx_suppressions_lookup ON suppressions(recipe_id, file_path, line_number);
CREATE INDEX IF NOT EXISTS idx_suppressions_file ON suppressions(file_path);
CREATE INDEX IF NOT EXISTS idx_css_variables_name ON css_variables(name, value, scope, file_path);
CREATE INDEX IF NOT EXISTS idx_css_variables_file ON css_variables(file_path);
CREATE INDEX IF NOT EXISTS idx_css_classes_name ON css_classes(name, file_path, is_module);
CREATE INDEX IF NOT EXISTS idx_css_classes_file ON css_classes(file_path);
CREATE INDEX IF NOT EXISTS idx_css_keyframes_name ON css_keyframes(name, file_path);
CREATE INDEX IF NOT EXISTS idx_type_members_symbol ON type_members(symbol_name, file_path, name, type, is_optional, is_readonly);
CREATE INDEX IF NOT EXISTS idx_type_members_file ON type_members(file_path);
CREATE INDEX IF NOT EXISTS idx_type_heritage_child ON type_heritage(child_file_path, child_name, relation);
CREATE INDEX IF NOT EXISTS idx_type_heritage_base ON type_heritage(base_simple_name, base_file_path);
CREATE INDEX IF NOT EXISTS idx_type_heritage_base_symbol ON type_heritage(base_symbol_id);
CREATE INDEX IF NOT EXISTS idx_scopes_kind ON scopes(kind, file_path);
CREATE INDEX IF NOT EXISTS idx_references_name ON "references"(name, file_path);
CREATE INDEX IF NOT EXISTS idx_references_file ON "references"(file_path, line_start);
CREATE INDEX IF NOT EXISTS idx_references_writes ON "references"(name, is_write) WHERE is_write = 1;
CREATE INDEX IF NOT EXISTS idx_module_cycles_cid ON module_cycles(cycle_id);
CREATE INDEX IF NOT EXISTS idx_module_cycles_size ON module_cycles(cycle_size);
CREATE INDEX IF NOT EXISTS idx_dynamic_imports_file ON dynamic_imports(file_path, line_start);
CREATE INDEX IF NOT EXISTS idx_dynamic_imports_resolved ON dynamic_imports(resolved_path, file_path)
  WHERE resolved_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_jsx_elements_name ON jsx_elements(component_name, file_path);
CREATE INDEX IF NOT EXISTS idx_jsx_elements_file ON jsx_elements(file_path, line_start);
CREATE INDEX IF NOT EXISTS idx_jsx_attrs_name ON jsx_attributes(name);
CREATE INDEX IF NOT EXISTS idx_jsx_attrs_element ON jsx_attributes(element_id);
CREATE INDEX IF NOT EXISTS idx_async_calls_file ON async_calls(file_path, line_start);
CREATE INDEX IF NOT EXISTS idx_async_calls_loop ON async_calls(in_loop) WHERE in_loop = 1;
CREATE INDEX IF NOT EXISTS idx_try_catch_file ON try_catch(file_path, try_line_start);
CREATE INDEX IF NOT EXISTS idx_try_catch_logs ON try_catch(catch_logs_only) WHERE catch_logs_only = 1;
CREATE INDEX IF NOT EXISTS idx_decorators_name ON decorators(name, file_path);
CREATE INDEX IF NOT EXISTS idx_decorators_target ON decorators(target_symbol_id);
CREATE INDEX IF NOT EXISTS idx_re_export_chains_to ON re_export_chains(to_file, to_name);
CREATE INDEX IF NOT EXISTS idx_re_export_chains_truncated ON re_export_chains(truncated) WHERE truncated = 1;
CREATE INDEX IF NOT EXISTS idx_function_params_owner ON function_params(file_path, owner_name);
CREATE INDEX IF NOT EXISTS idx_function_params_type ON function_params(type_text) WHERE type_text IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_runtime_markers_kind ON runtime_markers(kind);
CREATE INDEX IF NOT EXISTS idx_runtime_markers_file ON runtime_markers(file_path);
CREATE INDEX IF NOT EXISTS idx_test_suites_file ON test_suites(file_path);
CREATE INDEX IF NOT EXISTS idx_test_suites_parent ON test_suites(parent_suite_id);
CREATE INDEX IF NOT EXISTS idx_test_suites_skipped ON test_suites(is_skipped) WHERE is_skipped = 1;
CREATE INDEX IF NOT EXISTS idx_import_specifiers_imported ON import_specifiers(imported_name, file_path);
CREATE INDEX IF NOT EXISTS idx_import_specifiers_local ON import_specifiers(local_name, file_path);
CREATE INDEX IF NOT EXISTS idx_import_specifiers_file ON import_specifiers(file_path, line);
CREATE INDEX IF NOT EXISTS idx_import_specifiers_import ON import_specifiers(import_id) WHERE import_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_import_specifiers_kind ON import_specifiers(kind, file_path);
CREATE INDEX IF NOT EXISTS idx_calls_caller ON calls(caller_name, file_path);
CREATE INDEX IF NOT EXISTS idx_calls_callee ON calls(callee_name, file_path);
CREATE INDEX IF NOT EXISTS idx_calls_position ON calls(file_path, line_start);
CREATE INDEX IF NOT EXISTS idx_recipe_recency_last_run ON recipe_recency(last_run_at);
CREATE INDEX IF NOT EXISTS idx_bindings_resolved ON bindings(resolved_symbol_id);
CREATE INDEX IF NOT EXISTS idx_bindings_kind ON bindings(resolution_kind);
CREATE INDEX IF NOT EXISTS idx_calls_callee_symbol ON calls(callee_symbol_id)
  WHERE callee_symbol_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_calls_resolution ON calls(callee_resolution_kind, file_path)
  WHERE callee_resolution_kind IS NOT NULL;
INSERT INTO meta (key, value) VALUES ('schema_version', '54');
COMMIT;
