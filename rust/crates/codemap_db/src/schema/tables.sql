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
      message TEXT NOT NULL,
      -- Where the part ends that can't be read, if the rest of the file is known.
      line_end INTEGER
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
      kind TEXT NOT NULL DEFAULT 'import' CHECK (kind IN ('import', 'require', 'lazy', 'mod')),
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
      -- 'package' for two files that need no import: of one package in Go, or in Rust
      -- a type and an impl of it in another file.
      kind TEXT NOT NULL DEFAULT 'static' CHECK (kind IN ('static', 'dynamic', 'package')),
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
      file INTEGER NOT NULL REFERENCES file_numbers(id) ON DELETE CASCADE,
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
        provenance IS NULL OR provenance IN ('ast', 'creates', 'fixture')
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
      kind TEXT NOT NULL CHECK (kind IN ('module','function','arrow','class','method','interface','type-alias','for','catch','namespace','block')),
      parent_local_id INTEGER,
      line_start INTEGER NOT NULL,
      line_end INTEGER NOT NULL,
      owner_symbol_name TEXT,
      PRIMARY KEY (file_path, local_id)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS "references" (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file INTEGER NOT NULL REFERENCES file_numbers(id) ON DELETE CASCADE,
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
      taken_members TEXT,
      receiver_type TEXT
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
      framework TEXT NOT NULL CHECK (framework IN ('vitest','jest','bun-test','deno','node-test','mocha','pytest','unittest','go-test','cargo-test','unknown'))
    ) STRICT;

    CREATE TABLE IF NOT EXISTS runtime_markers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('console','debugger','throw','process-env','import-meta-env','main','sys-path','own-names','kept-import')),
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
      source_kind TEXT NOT NULL CHECK (source_kind IN ('literal','template','expression','type','pattern')),
      source_text TEXT,
      resolved_path TEXT,
      in_async_fn INTEGER NOT NULL DEFAULT 0,
      scope_local_id INTEGER NOT NULL DEFAULT 0,
      returned_to TEXT,
      type_taken TEXT
    ) STRICT;

    -- What a file loads without an import, as its own text says it. Which file a
    -- target means is asked anew each time. Only the version in Rust fills it.
    CREATE TABLE IF NOT EXISTS file_loads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN (
        'path','program-path','word','mock','setup','alias','condition','unknown'
      )),
      name TEXT,
      target TEXT NOT NULL,
      condition TEXT,
      line_start INTEGER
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
      target_kind TEXT NOT NULL CHECK (target_kind IN ('class','method','property','parameter','accessor','function','struct','enum','union','variant','trait','type','const','static','module','macro')),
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
      instance_count INTEGER NOT NULL,
      is_imports     INTEGER NOT NULL DEFAULT 0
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
      WHERE (resolved_path IS NULL OR instr(resolved_path, 'node_modules/') > 0)
        AND file_path NOT IN (SELECT path FROM other_language_files)
      UNION ALL
      SELECT file_path, line_start, re_export_source, 0, NULL
      FROM exports
      WHERE is_re_export = 1 AND re_export_resolved_path IS NULL
        AND file_path NOT IN (SELECT path FROM other_language_files)
      UNION ALL
      SELECT file_path, line_start, source_text, 0, resolved_path IS NOT NULL
      FROM dynamic_imports
      WHERE source_kind = 'literal'
        AND (resolved_path IS NULL OR instr(resolved_path, 'node_modules/') > 0)
        AND file_path NOT IN (SELECT path FROM other_language_files)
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
-- What shows that a package uses one: a config of its own, or a dependency.
framework_signs(framework, config, package) AS (
  VALUES
    ('astro', 'astro.config.*', 'astro'),
    ('cypress', 'cypress.config.*', 'cypress'),
    ('docusaurus', 'docusaurus.config.*', '@docusaurus/core'),
    ('expo', NULL, 'expo'),
    ('expo', NULL, 'react-native'),
    ('expo-router', NULL, 'expo-router'),
    ('fresh', 'fresh.config.*', 'fresh'),
    ('fresh', NULL, '@fresh/core'),
    ('gatsby', 'gatsby-config.*', 'gatsby'),
    ('kit', NULL, '@sveltejs/kit'),
    ('next', 'next.config.*', NULL),
    ('nitro', 'nitro.config.*', 'nitro'),
    ('nitro', NULL, 'nitropack'),
    ('nitro', 'nuxt.config.*', 'nuxt'),
    ('nitro-app', 'nitro.config.*', 'nitro'),
    ('nuxt', 'nuxt.config.*', 'nuxt'),
    ('qwik', NULL, '@builder.io/qwik-city'),
    ('qwik', NULL, '@qwik.dev/router'),
    ('remix', 'react-router.config.*', '@react-router/dev'),
    ('remix', 'remix.config.*', '@remix-run/dev'),
    ('solid-start', NULL, '@solidjs/start'),
    ('tanstack-router', NULL, '@tanstack/router-plugin'),
    ('tanstack-router', NULL, '@tanstack/router-cli'),
    ('tanstack-router', NULL, '@tanstack/router-vite-plugin'),
    ('tanstack-start', NULL, '@tanstack/react-start'),
    ('tanstack-start', NULL, '@tanstack/solid-start'),
    ('tanstack-start', NULL, '@tanstack/vue-start')
),
-- Names up to the first dot, or all of them. 'top' leaves out folders below, and
-- 'index' has only their index file.
framework_folders(framework, folder, stems, below) AS (
  VALUES
    ('astro', 'src/', ' middleware content live ', 'top'),
    ('astro', 'src/actions/', ' index ', 'top'),
    ('astro', 'src/content/', ' config ', 'top'),
    ('astro', 'src/middleware/', ' index ', 'top'),
    ('astro', 'src/pages/', NULL, 'all'),
    ('cypress', 'cypress/e2e/', NULL, 'all'),
    ('cypress', 'cypress/integration/', NULL, 'all'),
    ('cypress', 'cypress/plugins/', ' index ', 'top'),
    ('cypress', 'cypress/support/', ' component e2e index ', 'top'),
    ('docusaurus', 'src/pages/', NULL, 'all'),
    ('docusaurus', 'src/theme/', NULL, 'all'),
    ('expo', '', ' App index ', 'top'),
    ('expo-router', 'app/', NULL, 'all'),
    ('expo-router', 'src/app/', NULL, 'all'),
    ('fresh', '', ' client dev main ', 'top'),
    ('fresh', 'islands/', NULL, 'all'),
    ('fresh', 'routes/', NULL, 'all'),
    ('gatsby', '', ' gatsby-browser gatsby-config gatsby-node gatsby-ssr ', 'top'),
    ('gatsby', 'src/api/', NULL, 'all'),
    ('gatsby', 'src/pages/', NULL, 'all'),
    ('kit', 'src/', ' env hooks instrumentation params service-worker ', 'top'),
    ('kit', 'src/params/', NULL, 'all'),
    ('kit', 'src/service-worker/', ' index ', 'top'),
    ('next', 'app/', ' template default loading error global-error not-found forbidden unauthorized sitemap robots manifest icon apple-icon opengraph-image twitter-image ', 'all'),
    ('next', 'pages/', NULL, 'all'),
    ('next', 'src/app/', ' template default loading error global-error not-found forbidden unauthorized sitemap robots manifest icon apple-icon opengraph-image twitter-image ', 'all'),
    ('next', 'src/pages/', NULL, 'all'),
    ('nitro', 'server/api/', NULL, 'all'),
    ('nitro', 'server/middleware/', NULL, 'all'),
    ('nitro', 'server/modules/', NULL, 'all'),
    ('nitro', 'server/plugins/', NULL, 'all'),
    ('nitro', 'server/routes/', NULL, 'all'),
    ('nitro', 'server/tasks/', NULL, 'all'),
    ('nitro', 'server/utils/', NULL, 'all'),
    ('nitro-app', 'api/', NULL, 'all'),
    ('nitro-app', 'middleware/', NULL, 'all'),
    ('nitro-app', 'plugins/', NULL, 'all'),
    ('nitro-app', 'routes/', NULL, 'all'),
    ('nitro-app', 'tasks/', NULL, 'all'),
    ('nuxt', '', ' app error ', 'top'),
    ('nuxt', 'app/', ' app error router ', 'top'),
    ('nuxt', 'app/layouts/', NULL, 'all'),
    ('nuxt', 'app/middleware/', NULL, 'index'),
    ('nuxt', 'app/pages/', NULL, 'all'),
    ('nuxt', 'app/plugins/', NULL, 'index'),
    ('nuxt', 'layouts/', NULL, 'all'),
    ('nuxt', 'middleware/', NULL, 'index'),
    ('nuxt', 'modules/', NULL, 'index'),
    ('nuxt', 'pages/', NULL, 'all'),
    ('nuxt', 'plugins/', NULL, 'index'),
    ('qwik', 'src/', ' entry root ', 'top'),
    ('qwik', 'src/routes/', NULL, 'all'),
    ('remix', 'app/', ' entry root routes ', 'top'),
    ('remix', 'app/routes/', NULL, 'all'),
    ('solid-start', 'src/', ' app entry-client entry-server ', 'top'),
    ('solid-start', 'src/routes/', NULL, 'all'),
    ('tanstack-router', 'src/routes/', NULL, 'all'),
    ('tanstack-start', 'app/', ' client router server ssr start ', 'top'),
    ('tanstack-start', 'app/routes/', NULL, 'all'),
    ('tanstack-start', 'src/', ' client router server ssr start ', 'top'),
    ('tanstack-start', 'src/routes/', NULL, 'all')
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
  SELECT rtrim(path, replace(path, '/', '')) AS dir
  FROM files
  WHERE '/' || path GLOB '*/package.json' OR '/' || path GLOB '*/deno.json'
    OR '/' || path GLOB '*/deno.jsonc'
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
framework_roots AS MATERIALIZED (
  SELECT a.dir || ff.folder AS folder, ff.stems, ff.below
  FROM (
    SELECT s.framework, c.dir
    FROM code_files c
    JOIN framework_signs s ON c.name GLOB s.config
    WHERE c.name GLOB '*[.-]config.*'
    UNION
    SELECT s.framework, rtrim(d.declared_in, replace(d.declared_in, '/', ''))
    FROM framework_signs s
    JOIN declared_packages d ON d.package = s.package
    UNION
    SELECT 'next', dir FROM next_apps
  ) a
  JOIN framework_folders ff ON ff.framework = a.framework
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
  WHERE fr.below = 'all'
    AND (fr.stems IS NULL OR instr(fr.stems, ' ' || substr(f.name, 1, instr(f.name, '.') - 1) || ' ') > 0)
  UNION ALL
  SELECT f.path
  FROM framework_roots fr
  CROSS JOIN code_files f ON f.dir = fr.folder
  WHERE fr.below <> 'all'
    AND (fr.stems IS NULL OR instr(fr.stems, ' ' || substr(f.name, 1, instr(f.name, '.') - 1) || ' ') > 0)
  UNION ALL
  SELECT f.path
  FROM framework_roots fr
  CROSS JOIN files p
    ON p.path > fr.folder AND p.path < rtrim(fr.folder, '/') || '0'
  CROSS JOIN code_files f ON f.path = p.path
  WHERE fr.below = 'index' AND f.name GLOB 'index.*'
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
  -- Storybook reads every export of these.
  SELECT path FROM code_files WHERE name GLOB '*.stories.*' AND name NOT GLOB '*.stories.*.*'
  UNION ALL
  -- Tools look for their config where they start: beside a manifest.
  SELECT path FROM code_files
  WHERE name GLOB '*.config.*'
    AND (
      dir = '' OR dir IN (SELECT dir FROM package_folders)
      OR NOT EXISTS (SELECT 1 FROM package_folders)
    )
  UNION ALL
  -- Tools find these by their names.
  SELECT path FROM code_files
  WHERE name GLOB '.*' OR '/' || dir GLOB '*/.storybook/'
    OR name GLOB '[gG]ulpfile.*' OR name GLOB '[gG]runtfile.*'
    OR name GLOB 'vitest.workspace.*' OR name GLOB '*.bench.*'
    -- A test tool with several projects reads the config of each.
    OR name GLOB 'vitest.config.*' OR name GLOB 'jest.config.*' OR name GLOB 'playwright.config.*'
    OR name GLOB '*.cy.*' OR '/' || dir GLOB '*/.vitepress/*'
    OR '/' || dir GLOB '*/netlify/functions/*' OR '/' || dir GLOB '*/netlify/edge-functions/*'
    OR '/' || dir GLOB '*/supabase/functions/*'
    -- These tools look for the config nearest to each file that they check.
    OR name GLOB 'eslint.config.*' OR name GLOB 'oxlint.config.*' OR name GLOB 'prettier.config.*'
    OR name GLOB 'stylelint.config.*' OR name GLOB 'lint-staged.config.*'
    OR ('/' || dir GLOB '*/__checks__/*' AND name GLOB '*.check.*')
    -- Jest and Vitest load these in place of a module.
    OR '/' || dir GLOB '*/__mocks__/*'
  UNION ALL
  SELECT c.path
  FROM (
    SELECT rtrim(path, replace(path, '/', '')) || 'api/' AS folder FROM files WHERE '/' || path GLOB '*/vercel.json'
    UNION
    SELECT rtrim(path, replace(path, '/', '')) || 'functions/' FROM files WHERE '/' || path GLOB '*/wrangler.*'
  ) h
  CROSS JOIN code_files c ON substr(c.path, 1, length(h.folder)) = h.folder
  UNION ALL
  SELECT c.path
  FROM declared_packages n
  JOIN code_files c
    ON substr(c.dir, 1, length(rtrim(n.declared_in, replace(n.declared_in, '/', '')))) = rtrim(n.declared_in, replace(n.declared_in, '/', ''))
  WHERE n.package = 'nextra' AND c.name GLOB '_meta.*'
  UNION ALL
  -- What a person, a build, a server, pytest or Django starts in Python.
  SELECT path
  FROM (
    SELECT path, rtrim(path, replace(path, '/', '')) AS dir
    FROM other_language_files WHERE language = 'python'
  ) p
  WHERE substr(path, length(dir) + 1) IN (
      'manage.py', 'setup.py', 'conftest.py', '__main__.py', 'wsgi.py', 'asgi.py',
      'noxfile.py', 'fabfile.py', 'gunicorn.conf.py'
    )
    OR substr(path, length(dir) + 1) NOT GLOB '*.py*'
    OR '/' || path GLOB '*/management/commands/*' OR '/' || path GLOB '*/migrations/*'
    OR '/' || path GLOB '*/templatetags/*' OR '/' || path GLOB '*/docs/conf.py'
    OR '/' || path GLOB '*/docs/source/conf.py' OR '/' || path GLOB '*/alembic/*'
    OR (
      substr(path, length(dir) + 1) IN ('models.py', 'admin.py', 'apps.py')
      AND EXISTS (SELECT 1 FROM files f WHERE f.path IN (dir || 'apps.py', dir || 'migrations/__init__.py'))
    )
  UNION ALL
  SELECT file_path FROM runtime_markers WHERE kind = 'main'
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
      OR '/' || f.path GLOB '*_test.[jt]s'
      OR '/' || f.path GLOB '*_test.[jt]sx'
      OR '/' || f.path GLOB '*_test.m[jt]s'
      OR EXISTS (SELECT 1 FROM test_suites ts WHERE ts.file_path = f.path);

    -- What a test reads as a file. In Python that is also each file in a folder of tests
    -- that no test gets to by an import.
    CREATE VIEW IF NOT EXISTS test_data_files AS
    WITH RECURSIVE data(path) AS (
      SELECT path FROM files
      WHERE '/' || path GLOB '*/fixtures/*' OR '/' || path GLOB '*/__fixtures__/*'
        OR '/' || path GLOB '*/__testfixtures__/*' OR '/' || path GLOB '*/test[-_]fixtures/*'
        OR '/' || path GLOB '*/testdata/*' OR '/' || path GLOB '*/test[-_]data/*'
        OR '/' || path GLOB '*/__testdata__/*' OR '/' || path GLOB '*/__mock__/*'
        OR '/' || path GLOB '*/tests/*data/*' OR '/' || path GLOB '*/test/*data/*'
    ),
    in_tests(path) AS (
      SELECT path FROM files
      WHERE language = 'python' AND language IN ('python','go','rust')
        AND ('/' || path GLOB '*/tests/*' OR '/' || path GLOB '*/test/*')
    ),
    in_use(path) AS (
      SELECT path FROM in_tests t
      WHERE '/' || path GLOB '*/conftest.py' OR '/' || path GLOB '*/test_*.py' OR path GLOB '*_test.py'
        -- A test tool can look for other names, but data looks like tests too.
        OR replace(path, rtrim(path, replace(path, '/', '')), '') GLOB '*test*'
          AND EXISTS (SELECT 1 FROM test_suites s WHERE s.file_path = t.path)
        OR EXISTS (
          SELECT 1 FROM dependencies d
          WHERE d.to_path = t.path AND d.from_path NOT IN (SELECT path FROM in_tests)
        )
      UNION
      SELECT d.to_path FROM in_use u CROSS JOIN dependencies d ON d.from_path = u.path
      UNION
      -- Python runs the package around a module first.
      SELECT rtrim(
          iif(path GLOB '*/__init__.py', substr(path, 1, length(path) - 12), path),
          replace(iif(path GLOB '*/__init__.py', substr(path, 1, length(path) - 12), path), '/', '')
        ) || '__init__.py'
      FROM in_use
    )
    SELECT t.path FROM data t
    WHERE NOT EXISTS (
      SELECT 1 FROM dependencies d
      WHERE d.to_path = t.path AND d.from_path NOT IN (SELECT path FROM data)
    )
    UNION
    SELECT path FROM in_tests
    WHERE path NOT IN (SELECT path FROM in_use);

    -- What they import comes from no package.json.
    CREATE VIEW IF NOT EXISTS other_language_files AS
    SELECT path, language FROM files WHERE language IN ('python','go','rust','java','csharp','php','kotlin','c','cpp','ruby','swift');
    -- Every question asks for them, and most projects have none.
    CREATE INDEX IF NOT EXISTS idx_files_other_language ON files(language, path)
    WHERE language IN ('python','go','rust','java','csharp','php','kotlin','c','cpp','ruby','swift');

    -- Nobody follows their imports and names yet, so what they use is unknown. The
    -- first condition is the one of the index.
    CREATE VIEW IF NOT EXISTS structure_only_files AS
    SELECT path FROM files
    WHERE language IN ('python','go','rust','java','csharp','php','kotlin','c','cpp','ruby','swift') AND language NOT IN ('python','go','rust');

    -- Methods of interfaces that Go itself and well-known packages call. A type fits them
    -- without a word, so nothing in the project may name such a method.
    CREATE VIEW IF NOT EXISTS go_interface_methods(method, interface) AS VALUES
      ('Error', 'error'), ('Is', 'errors.Is'), ('As', 'errors.As'), ('Unwrap', 'errors.Unwrap'),
      ('String', 'fmt.Stringer'), ('GoString', 'fmt.GoStringer'), ('Format', 'fmt.Formatter'),
      ('Scan', 'sql.Scanner'), ('Value', 'driver.Valuer'),
      ('Read', 'io.Reader'), ('Write', 'io.Writer'), ('Close', 'io.Closer'), ('Seek', 'io.Seeker'),
      ('ReadAt', 'io.ReaderAt'), ('WriteAt', 'io.WriterAt'), ('ReadFrom', 'io.ReaderFrom'),
      ('WriteTo', 'io.WriterTo'), ('ReadByte', 'io.ByteReader'), ('UnreadByte', 'io.ByteScanner'),
      ('WriteByte', 'io.ByteWriter'), ('ReadRune', 'io.RuneReader'),
      ('UnreadRune', 'io.RuneScanner'), ('WriteString', 'io.StringWriter'),
      ('Open', 'fs.FS'), ('ReadDir', 'fs.ReadDirFS'), ('ReadFile', 'fs.ReadFileFS'),
      ('Stat', 'fs.File'), ('Name', 'fs.FileInfo'), ('Size', 'fs.FileInfo'),
      ('Mode', 'fs.FileInfo'), ('ModTime', 'fs.FileInfo'), ('IsDir', 'fs.FileInfo'),
      ('Sys', 'fs.FileInfo'), ('Info', 'fs.DirEntry'), ('Type', 'fs.DirEntry'),
      ('Len', 'sort.Interface'), ('Less', 'sort.Interface'), ('Swap', 'sort.Interface'),
      ('Push', 'heap.Interface'), ('Pop', 'heap.Interface'),
      ('MarshalJSON', 'json.Marshaler'), ('UnmarshalJSON', 'json.Unmarshaler'),
      ('MarshalText', 'encoding.TextMarshaler'), ('UnmarshalText', 'encoding.TextUnmarshaler'),
      ('AppendText', 'encoding.TextAppender'), ('AppendBinary', 'encoding.BinaryAppender'),
      ('MarshalBinary', 'encoding.BinaryMarshaler'),
      ('UnmarshalBinary', 'encoding.BinaryUnmarshaler'),
      ('MarshalXML', 'xml.Marshaler'), ('UnmarshalXML', 'xml.Unmarshaler'),
      ('MarshalXMLAttr', 'xml.MarshalerAttr'), ('UnmarshalXMLAttr', 'xml.UnmarshalerAttr'),
      ('MarshalYAML', 'yaml.Marshaler'), ('UnmarshalYAML', 'yaml.Unmarshaler'),
      ('GobEncode', 'gob.GobEncoder'), ('GobDecode', 'gob.GobDecoder'),
      ('ServeHTTP', 'http.Handler'), ('RoundTrip', 'http.RoundTripper'),
      ('Header', 'http.ResponseWriter'), ('WriteHeader', 'http.ResponseWriter'),
      ('Flush', 'http.Flusher'), ('Hijack', 'http.Hijacker'), ('SetCookies', 'http.CookieJar'),
      ('Cookies', 'http.CookieJar'), ('Accept', 'net.Listener'), ('Addr', 'net.Listener'),
      ('LocalAddr', 'net.Conn'), ('RemoteAddr', 'net.Conn'), ('SetDeadline', 'net.Conn'),
      ('SetReadDeadline', 'net.Conn'), ('SetWriteDeadline', 'net.Conn'),
      ('Network', 'net.Addr'), ('Timeout', 'net.Error'), ('Temporary', 'net.Error'),
      ('Set', 'flag.Value'), ('Get', 'flag.Getter'), ('IsBoolFlag', 'flag.Value'),
      ('Lock', 'sync.Locker'), ('Unlock', 'sync.Locker'),
      ('Deadline', 'context.Context'), ('Done', 'context.Context'), ('Err', 'context.Context'),
      ('Enabled', 'slog.Handler'), ('Handle', 'slog.Handler'), ('WithAttrs', 'slog.Handler'),
      ('WithGroup', 'slog.Handler'), ('LogValue', 'slog.LogValuer');

    CREATE VIEW IF NOT EXISTS import_only_files AS
    SELECT path FROM files WHERE language IN ('astro','mdx','svelte','vue');

    CREATE VIEW IF NOT EXISTS unlinked_files AS
    WITH RECURSIVE linked(path) AS (
      SELECT path FROM framework_entry_files
      UNION
      SELECT path FROM test_files
      UNION
      -- Only code of the project itself can import "./button" of a private package.
      -- The one at the top may stand in a larger repository.
      SELECT file_path FROM package_entries
      WHERE kind = 'export' AND (is_private = 0 OR subpath = '.' OR declared_in NOT GLOB '*/*')
      UNION
      SELECT path FROM import_only_files
      UNION
      -- TypeScript reads declarations, and pages load public files by URL.
      SELECT path FROM files WHERE path GLOB '*.d.*ts' OR '/' || path GLOB '*/public/*'
      UNION
      -- It also reads files that only declare something for everybody.
      SELECT f.path FROM files f
      WHERE f.language IN ('ts', 'tsx', 'mts', 'cts') AND f.has_side_effects = 0
        AND NOT EXISTS (SELECT 1 FROM exports e WHERE e.file_path = f.path)
        AND EXISTS (
          SELECT 1 FROM symbols s
          WHERE s.file_path = f.path AND s.scope_local_id = 0
            AND (
              s.signature GLOB 'declare *' OR s.signature GLOB 'global *'
              OR NOT EXISTS (SELECT 1 FROM imports i WHERE i.file_path = f.path)
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM symbols s
          WHERE s.file_path = f.path AND s.scope_local_id = 0
            AND s.kind NOT IN ('interface', 'type')
            AND s.signature NOT GLOB 'declare *' AND s.signature NOT GLOB 'global *'
            AND NOT (s.kind = 'function' AND s.body_line_count IS NULL)
        )
      UNION
      SELECT d.to_path FROM linked l CROSS JOIN dependencies d ON d.from_path = l.path
      UNION
      -- Python runs the packages around a module first.
      SELECT f.path FROM linked l
      CROSS JOIN files f ON f.path = rtrim(
          iif(l.path GLOB '*/__init__.py', substr(l.path, 1, length(l.path) - 12), l.path),
          replace(iif(l.path GLOB '*/__init__.py', substr(l.path, 1, length(l.path) - 12), l.path), '/', '')
        ) || '__init__.py'
      WHERE l.path GLOB '*.py'
    )
    SELECT path
    FROM files
    WHERE language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs', 'python')
      AND path NOT IN (SELECT path FROM linked WHERE path IS NOT NULL);

    -- Things that no code uses, but that something else may use. Empty here: a
    -- query that reads it gets a table with this name, because filling it takes
    -- longer than most queries.
    CREATE VIEW IF NOT EXISTS uncertain_uses AS
    SELECT '' AS file_path, '' AS name, '' AS used, '' AS why, '' AS seen_at WHERE 0;

    -- Files of Python whose unused imports may stay, as the settings of a linter say
    -- it. Filled like `uncertain_uses`.
    CREATE VIEW IF NOT EXISTS kept_import_files AS
    SELECT '' AS path, '' AS said_in WHERE 0;

    -- The names in files such as .env.example. Empty here, for the same reason.
    CREATE VIEW IF NOT EXISTS env_file_variables AS
    SELECT '' AS name, '' AS file_path, 0 AS line_start WHERE 0;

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
