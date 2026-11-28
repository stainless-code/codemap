-- Advisory: members of exported types with no resolved importer.
-- Field-level cousin of `unimported-exports`. See the recipe notes for
-- indexed access, keyof, mapped types, and destructuring.
WITH resolved_specifiers AS (
  SELECT DISTINCT i.resolved_path, s.imported_name, s.kind
  FROM imports i
  JOIN import_specifiers s ON s.import_id = i.id
  WHERE i.resolved_path IS NOT NULL
    AND s.kind != 'side-effect'
),
used_exports AS (
  SELECT e.id
  FROM resolved_specifiers s
  JOIN exports e ON e.file_path = s.resolved_path
   AND (s.kind = 'namespace' OR e.name = s.imported_name)
  UNION
  SELECT e.id
  FROM resolved_specifiers s
  JOIN re_export_chains r ON r.from_file = s.resolved_path
   AND (s.kind = 'namespace' OR r.from_name = s.imported_name)
   AND r.truncated = 0
  JOIN exports e ON e.file_path = r.to_file
   AND COALESCE(e.re_export_imported_name, e.name) = r.to_name
   AND e.is_re_export = 0
),
unimported_exported_types AS (
  SELECT DISTINCT e.name, e.file_path
  FROM exports e
  WHERE e.is_default = 0
    AND e.kind != 're-export'
    AND e.id NOT IN (SELECT id FROM used_exports)
)
SELECT
  tm.symbol_name AS owner_type,
  tm.name AS member,
  tm.type AS member_type,
  tm.is_optional,
  tm.is_readonly,
  tm.file_path
FROM type_members tm
JOIN unimported_exported_types u
  ON u.name = tm.symbol_name AND u.file_path = tm.file_path
ORDER BY tm.file_path, tm.symbol_name, tm.name
LIMIT 50;
