-- `const env = process.env`, and `loadEnv()` of Vite
WITH holders AS MATERIALIZED (
  SELECT s.id, m.kind
  FROM runtime_markers m
  CROSS JOIN symbols s ON s.file_path = m.file_path AND s.kind = 'const'
    AND s.name_line = m.line_start AND s.name_column_end + length(' = ') = m.column_start
  WHERE m.kind IN ('process-env', 'import-meta-env') AND m.detail IS NULL
  UNION
  SELECT s.id, 'process-env'
  FROM import_specifiers i
  CROSS JOIN calls c ON c.file_path = i.file_path AND c.callee_name = i.local_name
  CROSS JOIN symbols s ON s.file_path = c.file_path AND s.kind = 'const'
    AND s.name_line = c.line_start AND s.name_column_end + length(' = ') = c.column_start
  WHERE i.source = 'vite' AND i.imported_name = 'loadEnv'
),
reads AS MATERIALIZED (
  SELECT detail AS name, kind, file_path, line_start
  FROM runtime_markers
  WHERE kind IN ('process-env', 'import-meta-env') AND detail IS NOT NULL
  UNION ALL
  -- `env.PORT`
  SELECT m.name, h.kind, r.file_path, r.line_start
  FROM holders h
  CROSS JOIN bindings b ON b.resolved_symbol_id = h.id
  CROSS JOIN "references" r ON r.id = b.reference_id
  CROSS JOIN "references" m ON m.file_path = r.file_path AND m.kind = 'member'
    AND m.line_start = r.line_start
    AND m.column_start - r.column_end IN (length('.'), length('?.'))
),
-- What Vite takes from a `.env` file is declared for both.
declared AS MATERIALIZED (
  SELECT name, '' AS kind, file_path, line_start FROM env_file_variables
  UNION ALL
  SELECT name, iif(symbol_name = 'ProcessEnv', 'process-env', 'import-meta-env'), file_path, line_start
  FROM type_members
  WHERE symbol_name IN ('ImportMetaEnv', 'ProcessEnv')
),
variables AS (
  SELECT
    name,
    COUNT(*) AS uses,
    COUNT(DISTINCT file_path) AS files,
    MIN(kind) AS kind,
    MAX(kind) AS other_kind,
    MAX(iif(at = 1, file_path || ':' || line_start, NULL)) AS first_use
  FROM (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY name ORDER BY file_path, line_start) AS at FROM reads
    -- Vite sets these itself. https://vite.dev/guide/env-and-mode#built-in-constants
    WHERE NOT (kind = 'import-meta-env' AND name IN ('BASE_URL', 'DEV', 'MODE', 'PROD', 'SSR'))
  )
  GROUP BY name
)
SELECT
  v.name AS env_var,
  v.uses,
  v.files,
  CASE
    WHEN v.kind != v.other_kind THEN 'both'
    WHEN v.kind = 'import-meta-env' THEN 'import.meta.env'
    ELSE 'process'
  END AS read_from,
  v.first_use,
  (
    SELECT d.file_path || ':' || d.line_start FROM declared d
    WHERE d.name = v.name AND d.kind IN ('', v.kind, v.other_kind)
    ORDER BY d.kind != '', d.file_path, d.line_start
    LIMIT 1
  ) AS declared_at
FROM variables v
ORDER BY v.uses DESC, env_var;
