s.kind IN ('param', 'const', 'let', 'var')
AND (s.kind = 'param'
  OR NOT {is_from_object}
  OR (SELECT COUNT(*) FROM symbols o WHERE o.name = s.name
        AND o.kind IN ('function', 'method', 'class')
        -- An abstract method has no body to go on from.
        AND NOT (o.kind = 'method' AND o.body_line_count IS NULL)) != 1)
AND (s.kind = 'param' OR NOT EXISTS (
  SELECT 1 FROM symbols here
  WHERE here.file_path = s.file_path AND here.name = s.name
    AND here.kind IN ('function', 'class')))
AND NOT EXISTS (
  SELECT 1 FROM dynamic_imports d
  WHERE d.file_path = s.file_path
    AND (d.line_start BETWEEN s.line_start AND s.line_end
      OR (s.kind != 'param'
            OR d.line_start BETWEEN s.line_start - 2 AND s.line_start)
        AND {offers_name_of_load}))
AND (s.kind = 'param' OR NOT EXISTS (
  SELECT 1 FROM imports i
  WHERE i.file_path = s.file_path
    AND (i.kind = 'require' AND i.line_number BETWEEN s.line_start AND s.line_end
      -- A require can end lines below the name, and has no import_specifiers.
      OR (i.kind = 'require' AND s.signature NOT LIKE s.kind || ' %'
        OR EXISTS (
          SELECT 1 FROM import_specifiers p
          WHERE p.import_id = i.id AND p.is_type_only = 0
            AND (p.kind = 'namespace'
              -- A destructured name may be a member of what an import returns.
              OR s.signature NOT LIKE s.kind || ' %'
              OR s.name IN (p.imported_name, p.local_name))))
        AND {offers_name_of_import})))
