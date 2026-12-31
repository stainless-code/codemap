-- The best reason for each name. Lower numbers say more. The name '*' is the file
-- itself.
INSERT OR IGNORE INTO temp.uncertain_uses
WITH
module AS MATERIALIZED (
  SELECT path, '/' || path AS place FROM other_language_files WHERE language = 'python'
),
loaded AS MATERIALIZED (
  -- `import_module(f"plugins.{name}")`
  SELECT m.path, 'unknown' AS used, 'loaded_by_computed_name' AS why,
    MIN(c.file_path || ':' || c.line_start) AS seen_at
  FROM temp.computed_names c
  CROSS JOIN module m ON replace(replace(m.place, '/__init__.py', ''), '.py', '') GLOB c.pattern
  GROUP BY m.path
  UNION ALL
  -- A name with `_` says that others shouldn't use it, and some do.
  SELECT path,
    iif(replace('/' || path, '/__', '') GLOB '*/_*', 'possibly', 'unknown'),
    'called_from_outside', NULL
  FROM temp.installed_modules
),
found(rank, file_path, name, used, why, seen_at) AS (
  SELECT 1, path, '*', used, why, seen_at FROM loaded
  UNION ALL
  -- Nothing in the project loads the module, so its names are for somebody else.
  SELECT 5, l.path, e.name, l.used, l.why, l.seen_at
  FROM loaded l CROSS JOIN exports e ON e.file_path = l.path
  WHERE e.kind <> 'internal' AND e.name <> '*'
    AND (l.seen_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM dependencies d WHERE d.to_path = l.path))
  UNION ALL
  -- `run = "app.main:run"`
  SELECT 1, path, name, 'unknown', 'called_from_outside', named_in || ':' || line_start
  FROM temp.name_mentions
  WHERE is_note = 0 AND name IS NOT NULL
    AND replace(named_in, rtrim(named_in, replace(named_in, '/', '')), '')
      IN ('pyproject.toml', 'setup.cfg', 'setup.py', 'entry_points.txt')
  UNION ALL
  -- Classes and names that Django, a server or a build asks for.
  SELECT 1, s.file_path, s.name, 'unknown', 'called_from_outside', NULL
  FROM module m CROSS JOIN symbols s ON s.file_path = m.path AND s.scope_local_id = 0
  WHERE (m.place GLOB '*/management/commands/*' AND s.name = 'Command')
    OR (m.place GLOB '*/migrations/*' AND s.name = 'Migration')
    OR s.name = 'urlpatterns'
    OR (m.place GLOB '*/[aw]sgi.py' AND s.name = 'application')
    OR m.place GLOB '*/gunicorn.conf.py' OR m.place GLOB '*/docs/conf.py'
    OR m.place GLOB '*/docs/source/conf.py'
    OR (
      (m.place GLOB '*/models.py' OR m.place GLOB '*/apps.py') AND s.kind = 'class'
      AND m.path IN (SELECT path FROM framework_entry_files)
    )
  UNION ALL
  -- A package passes it on, or `__all__` names it.
  SELECT 1, e.file_path, e.name, 'unknown', 'called_from_outside', NULL
  FROM module m CROSS JOIN exports e ON e.file_path = m.path
  WHERE e.is_re_export = 1 AND e.kind = 're-export'
  UNION ALL
  SELECT 1, s.file_path, s.name, 'unknown', 'called_by_test_tool', NULL
  FROM module m CROSS JOIN symbols s ON s.file_path = m.path AND s.scope_local_id = 0
  WHERE s.kind = 'function' AND s.name GLOB 'pytest_*'
    OR EXISTS (
      SELECT 1 FROM test_suites t
      WHERE t.file_path = s.file_path AND t.name = s.name AND t.line_start = s.line_start
    )
  UNION ALL
  SELECT 1, s.file_path, s.name, 'unknown', 'called_by_test_tool', NULL
  FROM module m
  CROSS JOIN decorators d ON d.file_path = m.path
    AND (d.name = 'fixture' OR d.name GLOB '*.fixture')
    AND replace(d.args_text, ' ', '') GLOB '*autouse=*'
    AND replace(d.args_text, ' ', '') NOT GLOB '*autouse=False*'
  CROSS JOIN symbols s ON s.id = d.target_symbol_id AND s.scope_local_id = 0
  UNION ALL
  -- These give back what they get, and keep nothing.
  SELECT 2, s.file_path, s.name, 'unknown', 'has_decorator', d.file_path || ':' || d.line
  FROM module m
  CROSS JOIN decorators d ON d.file_path = m.path AND replace(d.name, rtrim(d.name, replace(d.name, '.', '')), '') NOT IN (
    'abstractmethod', 'asynccontextmanager', 'cache', 'cached', 'cached_property', 'classmethod',
    'contextmanager', 'coroutine', 'dataclass', 'define', 'deprecated', 'final', 'fixture',
    'frozen', 'lru_cache', 'no_type_check', 'overload', 'override', 'property',
    'runtime_checkable', 'singledispatch', 'staticmethod', 'total_ordering', 'unique', 'wraps'
  )
  CROSS JOIN symbols s ON s.id = d.target_symbol_id AND s.scope_local_id = 0
  WHERE d.name NOT GLOB '*dataclass*'
  UNION ALL
  SELECT 3, path, name, 'possibly', 'named_in_text', named_in || ':' || line_start
  FROM temp.name_mentions
  WHERE is_note = 0 AND name IS NOT NULL
  UNION ALL
  -- `ROOT_URLCONF = "app.urls"`: whoever loads the module reads these.
  SELECT 3, e.file_path, e.name, 'possibly', 'named_in_text', n.named_in || ':' || n.line_start
  FROM temp.name_mentions n
  CROSS JOIN exports e ON e.file_path = n.path AND e.is_re_export = 0
    AND (e.name = upper(e.name) OR e.name IN ('urlpatterns', 'app_name', 'app', 'application', 'handler400', 'handler403', 'handler404', 'handler500'))
  WHERE n.is_note = 0 AND n.name IS NULL
  UNION ALL
  -- An `__init__.py` offers it, and nobody in the project takes it from there.
  SELECT 4, x.file_path, x.name, 'possibly', 'passed_on', e.file_path || ':' || e.line_start
  FROM module m
  CROSS JOIN exports e ON e.file_path = m.path AND e.is_re_export = 1 AND e.kind = 're-export'
  CROSS JOIN exports x ON x.file_path = e.re_export_resolved_path
    AND x.name IN (e.re_export_imported_name, iif(e.name = '*', x.name, NULL))
  WHERE m.place GLOB '*/__init__.py' OR e.name <> '*'
  UNION ALL
  -- `from old.place.tools import save`, and there is another `tools.py`.
  SELECT 4, e.file_path, e.name, 'possibly', 'import_leads_nowhere',
    i.file_path || ':' || i.line_number
  FROM module importer
  CROSS JOIN imports i ON i.file_path = importer.path AND i.resolved_path IS NULL
  CROSS JOIN import_specifiers p ON p.import_id = i.id AND p.kind = 'named'
  CROSS JOIN exports e ON e.name = p.imported_name AND e.is_re_export = 0
  CROSS JOIN module m ON m.path = e.file_path AND (
    m.place GLOB '*/' || replace(i.source, rtrim(i.source, replace(i.source, '.', '')), '') || '.py'
    OR m.place GLOB '*/' || replace(i.source, rtrim(i.source, replace(i.source, '.', '')), '') || '/__init__.py'
  )
)
SELECT file_path, name, used, why, seen_at
FROM (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY file_path, name ORDER BY rank, why DESC, seen_at) AS position
  FROM found
)
WHERE position = 1
