(EXISTS (SELECT 1 FROM symbols m
        WHERE m.file_path = {module} AND m.name = s.name
          AND (m.kind IN ('function', 'class')
            OR m.kind = 'property' AND EXISTS (
              SELECT 1 FROM calls body
              WHERE body.file_path = m.file_path AND body.caller_name = m.name)))
OR EXISTS (SELECT 1 FROM exports x
           WHERE x.file_path = {module} AND x.name = s.name)
OR EXISTS (SELECT 1 FROM re_export_chains r
           WHERE r.from_file = {module} AND r.from_name = s.name))
