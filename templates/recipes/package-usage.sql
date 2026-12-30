WITH params(package, row_limit) AS (
  SELECT ?, ?
),
uses AS (
  SELECT i.source, i.file_path,
    COALESCE(s.imported_name, CASE i.kind WHEN 'require' THEN '(require)' ELSE '(side effect)' END) AS name,
    COALESCE(s.is_type_only, i.is_type_only) AS is_type_only
  FROM imports i
  LEFT JOIN import_specifiers s ON s.import_id = i.id AND s.kind != 'side-effect'
  WHERE i.resolved_path IS NULL
    AND i.file_path NOT IN (SELECT path FROM other_language_files)
  UNION ALL
  SELECT e.re_export_source, e.file_path, COALESCE(e.re_export_imported_name, e.name), 0
  FROM exports e
  WHERE e.is_re_export = 1 AND e.re_export_resolved_path IS NULL
    AND e.file_path NOT IN (SELECT path FROM other_language_files)
  UNION ALL
  SELECT source_text, file_path, '(lazy)', 0
  FROM dynamic_imports
  WHERE source_kind = 'literal' AND resolved_path IS NULL
    AND file_path NOT IN (SELECT path FROM other_language_files)
),
bare AS (
  SELECT u.*, substr(u.source, instr(u.source, '/') + 1) AS rest
  FROM uses u
  WHERE u.source NOT GLOB '[./#~]*'
    AND u.source NOT GLOB '@/*'
    AND u.source NOT GLOB '*:*'
    AND u.source != ''
),
packaged AS (
  SELECT
    CASE
      WHEN source GLOB '@*' THEN
        substr(source, 1, instr(source, '/') + CASE WHEN instr(rest, '/') = 0 THEN length(rest) ELSE instr(rest, '/') - 1 END)
      WHEN instr(source, '/') = 0 THEN source
      ELSE substr(source, 1, instr(source, '/') - 1)
    END AS package,
    name, file_path, is_type_only
  FROM bare
),
libraries AS (
  SELECT * FROM packaged
  WHERE package NOT IN (SELECT package_name FROM package_entries WHERE package_name IS NOT NULL)
    AND package NOT IN ('assert','async_hooks','buffer','child_process','cluster','console','constants','crypto','dgram','diagnostics_channel','dns','domain','events','fs','http','http2','https','inspector','module','net','os','path','perf_hooks','process','punycode','querystring','readline','repl','stream','string_decoder','timers','tls','trace_events','tty','url','util','v8','vm','wasi','worker_threads','zlib')
)
SELECT
  l.package,
  CASE WHEN p.package = '' THEN NULL ELSE l.name END AS name,
  COUNT(DISTINCT l.file_path) AS files,
  COUNT(DISTINCT CASE WHEN l.is_type_only = 1 THEN l.file_path END) AS type_only_files
FROM libraries l
CROSS JOIN params p
WHERE p.package = '' OR l.package = p.package
GROUP BY l.package, CASE WHEN p.package = '' THEN '' ELSE l.name END
ORDER BY files DESC, l.package, name
LIMIT (SELECT row_limit FROM params);
