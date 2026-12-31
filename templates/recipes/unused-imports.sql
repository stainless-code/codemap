WITH params(in_file, include_type_only, include_uncertain) AS (
  SELECT ?, ?, ?
),
own_fixtures AS MATERIALIZED (
  SELECT s.file_path, s.name
  FROM files f
  CROSS JOIN decorators d ON d.file_path = f.path
    AND (d.name = 'fixture' OR d.name GLOB '*.fixture')
  CROSS JOIN symbols s ON s.id = d.target_symbol_id
  WHERE f.language = 'python'
),
fixtures AS MATERIALIZED (
  SELECT file_path, name FROM own_fixtures
  UNION
  SELECT r.from_file, r.from_name
  FROM own_fixtures x CROSS JOIN re_export_chains r ON r.to_file = x.file_path AND r.to_name = x.name
),
specifiers AS (
  SELECT
    isp.*,
    i.line_number AS statement_line,
    i.line_end AS statement_line_end,
    p.include_type_only AS include_type_only,
    f.language = 'python' AS is_python
  FROM import_specifiers isp
  JOIN imports i ON i.id = isp.import_id
  JOIN files f ON f.path = isp.file_path
  CROSS JOIN params p
  WHERE i.line_end IS NOT NULL
    AND (isp.imported_line IS NULL OR isp.imported_line = isp.line)
    AND isp.specifier_column_start IS NOT NULL
    AND isp.specifier_column_end IS NOT NULL
    AND (
      isp.kind IN ('named', 'default')
      OR isp.kind = 'namespace' AND isp.imported_name != isp.local_name AND f.language = 'python'
    )
    AND isp.file_path NOT IN (SELECT path FROM import_only_files)
    AND isp.file_path NOT IN (SELECT path FROM structure_only_files)
    -- `cargo check` knows it, and a trait is needed by methods that don't name it. In Java,
    -- a name after `import static` can be used without a row in `references`.
    AND f.language NOT IN ('rust', 'java')
    AND i.source != '__future__'
    -- pytest looks for fixtures among the names of a file, also imported ones.
    AND NOT EXISTS (
      SELECT 1 FROM fixtures x WHERE x.file_path = i.resolved_path AND x.name = isp.imported_name
    )
    -- `globals()[name]` may ask for any of them.
    AND NOT (f.language = 'python' AND EXISTS (
      SELECT 1 FROM runtime_markers m WHERE m.file_path = f.path AND m.kind = 'own-names'
    ))
    -- `try: import fast` only asks whether it is there.
    AND NOT (f.language = 'python' AND EXISTS (
      SELECT 1 FROM try_catch t
      WHERE t.file_path = isp.file_path AND t.has_catch = 1
        AND i.line_number BETWEEN t.try_line_start AND t.try_line_end
    ))
    -- `with pytest.raises(ImportError): import gone`, `# noqa: F401`, `import a as a`
    AND NOT (f.language = 'python' AND EXISTS (
      SELECT 1 FROM runtime_markers m
      WHERE m.file_path = f.path AND m.kind = 'kept-import' AND m.line_start = i.line_number
    ))
    AND NOT EXISTS (
      SELECT 1
      FROM import_specifiers other
      WHERE other.import_id = isp.import_id
        AND other.kind NOT IN ('named', 'default')
        AND f.language != 'python'
    )
    AND (COALESCE(p.in_file, '') = '' OR instr(isp.file_path || '/', rtrim(p.in_file, '/') || '/') = 1)
),
marked AS MATERIALIZED (
  SELECT
    s.*,
    CASE
      WHEN s.imported_name != ''
        AND (s.include_type_only != 0 OR s.is_type_only = 0)
        AND NOT EXISTS (
          SELECT 1
          FROM "references" r
          WHERE r.file_path = s.file_path
            -- `import a.b` also makes `a` known.
            AND r.name IN (s.local_name, substr(s.local_name, 1, instr(s.local_name || '.', '.') - 1))
            AND r.kind != 'member'
            AND r.line_start NOT BETWEEN s.statement_line AND s.statement_line_end
        )
        AND NOT EXISTS (
          SELECT 1
          FROM exports ex
          WHERE ex.file_path = s.file_path
            AND ex.name = s.local_name
            -- `__version__` in an `__init__.py` is for others too.
            AND (ex.kind <> 'internal' OR ex.name GLOB '__?*__' AND s.file_path GLOB '*__init__.py')
        )
        -- In Python, other files can take an import from here, `from .compat import json`
        -- or `compat.json`.
        AND NOT (s.is_python AND EXISTS (
          SELECT 1
          FROM imports taking
          CROSS JOIN import_specifiers taken ON taken.import_id = taking.id
          WHERE taking.resolved_path = s.file_path AND taking.file_path != s.file_path
            AND (
              taken.kind = 'named' AND taken.imported_name = s.local_name
              OR taken.imported_name = '*' AND EXISTS (
                SELECT 1 FROM "references" r
                WHERE r.name = s.local_name AND r.file_path = taking.file_path
              )
            )
        ))
      THEN 1
      ELSE 0
    END AS is_unused
  FROM specifiers s
),
ordered AS (
  SELECT * FROM marked
  ORDER BY import_id, line, specifier_column_start
),
-- A file that mostly imports what it doesn't use is there to pass that on.
passing AS MATERIALIZED (
  SELECT file_path FROM marked WHERE is_python = 1
  GROUP BY file_path
  HAVING SUM(is_unused) > 2 AND SUM(is_unused) * 2 > COUNT(*)
    OR SUM(is_unused) = COUNT(*) AND COUNT(*) > 1
      AND NOT EXISTS (SELECT 1 FROM symbols s WHERE s.file_path = marked.file_path)
),
unused AS (
  SELECT import_id, json_group_array(local_name) AS unused_names
  FROM (
    SELECT import_id, local_name
    FROM marked
    WHERE is_unused = 1
    ORDER BY import_id, local_name
  )
  GROUP BY import_id
),
grouped AS MATERIALIZED (
  SELECT
    file_path,
    statement_line,
    statement_line_end,
    import_id,
    MAX(source) AS source,
    COUNT(*) AS sib_count,
    SUM(is_unused) AS unused_count,
    MAX(is_unused = 0) AS is_still_loaded,
    json_group_array(
      json_object(
        'name', local_name,
        'kind', kind,
        'start', specifier_column_start,
        'end', specifier_column_end,
        'unused', is_unused
      )
    ) AS edit_payload
  FROM ordered
  GROUP BY import_id
),
-- Without the last import of a module, its own code doesn't run any more. `loads`
-- is what the statement still has to load: a file, or '' where only the package can
-- tell.
judged AS MATERIALIZED (
  SELECT g.*, f.language = 'python' AS is_python, (
    SELECT iif(l.path IS NULL OR l.has_side_effects = 1 OR l.language = 'css', ifnull(i.resolved_path, ''), NULL)
    FROM imports i
    LEFT JOIN files l ON l.path = i.resolved_path
    WHERE i.id = g.import_id AND i.is_type_only = 0 AND g.is_still_loaded = 0
      AND i.source NOT GLOB '*.json'
      AND NOT EXISTS (
        SELECT 1 FROM imports other
        LEFT JOIN grouped o ON o.import_id = other.id
        WHERE other.file_path = i.file_path AND other.id != i.id AND other.is_type_only = 0
          AND (other.source = i.source OR other.resolved_path = i.resolved_path)
          AND ifnull(o.is_still_loaded, 1) = 1
      )
  ) AS loads
  FROM grouped g
  CROSS JOIN files f ON f.path = g.file_path
  WHERE g.unused_count > 0
),
-- Python has no import without a name, so nobody can take only the name away. In
-- TypeScript, `edit_loads` says what the edit has to keep. TypeScript itself may
-- drop such an import, so the program that writes the edit has the last word.
sure AS (
  SELECT *,
    CASE
      WHEN NOT is_python THEN NULL
      WHEN file_path IN (SELECT file_path FROM parse_errors) THEN 'syntax_error'
      -- `{{cookiecutter.name}}/app.py` becomes a file of another project.
      WHEN file_path GLOB '*{{*' OR file_path IN (SELECT path FROM test_data_files) THEN 'test_data'
      -- Python loads these two before everything else, for what they do.
      WHEN loads != '' OR file_path GLOB '*customize.py' THEN 'runs_when_loaded'
      -- A package may offer what its `__init__.py` imports, unless `__all__` says more.
      WHEN file_path GLOB '*__init__.py' AND NOT EXISTS (
        SELECT 1 FROM symbols a
        WHERE a.file_path = judged.file_path AND a.name = '__all__' AND a.scope_local_id = 0
          AND json_valid(a.value)
      ) THEN 'passed_on'
      WHEN linted IS NOT NULL OR file_path IN (SELECT file_path FROM passing) THEN 'passed_on'
    END AS doubt,
    iif(is_python, NULL, loads) AS edit_loads
  FROM (
    SELECT judged.*, (
      SELECT MIN(k.said_in) FROM kept_import_files k WHERE is_python AND k.path = judged.file_path
    ) AS linted
    FROM judged
  ) judged
)
SELECT
  g.file_path,
  g.statement_line AS line_start,
  g.statement_line_end AS line_end,
  g.source,
  u.unused_names,
  '[]' AS link_only_names,
  CASE
    WHEN g.statement_line_end > g.statement_line THEN 'statement'
    WHEN g.unused_count = g.sib_count THEN 'line'
    ELSE 'import'
  END AS edit_kind,
  g.edit_payload,
  CASE WHEN g.unused_count = g.sib_count THEN 'import_line' ELSE 'import_specifier' END AS location_kind,
  0 AS chain_depth,
  iif(g.doubt IS NULL, 'no', 'possibly') AS used,
  ifnull(g.doubt, 'no_use_found') AS why,
  CASE g.doubt WHEN 'runs_when_loaded' THEN g.loads WHEN 'passed_on' THEN g.linted END AS seen_at,
  g.edit_loads
FROM sure g
JOIN unused u ON u.import_id = g.import_id
CROSS JOIN params p
WHERE p.include_uncertain = 1 OR g.doubt IS NULL
ORDER BY g.file_path, g.statement_line;
