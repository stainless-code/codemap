WITH RECURSIVE
params(holders, steps, passed_on, calls, found_calls) AS MATERIALIZED (SELECT ?, ?, ?, ?, ?),
holders(id, name, file_path, is_class, is_in_objects) AS MATERIALIZED (
  SELECT key, value ->> 'name', value ->> 'file_path', value ->> 'is_class',
         value ->> 'is_in_objects'
  FROM params CROSS JOIN json_each(params.holders)
),
steps(id, name, holder, is_in_objects, has_few_uses, is_listed, may_replace_others) AS MATERIALIZED (
  SELECT key, value ->> 'name', value ->> 'holder', h.is_in_objects,
         value ->> 'has_few_uses', value ->> 'is_listed', value ->> 'may_replace_others'
  FROM params CROSS JOIN json_each(params.steps) CROSS JOIN holders h ON h.id = value ->> 'holder'
),
owners(holder, name, file_path) AS (
  SELECT id, name, file_path FROM holders
  UNION
  SELECT o.holder, h.child_name, h.child_file_path
  FROM owners o
  CROSS JOIN holders own ON own.id = o.holder AND own.is_class
  CROSS JOIN type_heritage h
    ON h.base_simple_name = o.name AND h.base_file_path = o.file_path
),
modules(holder, file_path) AS MATERIALIZED (
  SELECT holder, file_path FROM owners
  UNION
  SELECT o.holder, r.from_file
  FROM owners o
  CROSS JOIN re_export_chains r ON r.to_file = o.file_path AND r.to_name = o.name
),
candidates(step, call_id, file_path, object) AS MATERIALIZED (
  SELECT s.id, c.id, c.file_path,
         rtrim(substr(c.callee_name, 1, instr(c.callee_name, '.') - 1), '()')
  FROM params CROSS JOIN json_each(params.calls) named
  CROSS JOIN steps s ON s.name = named.key
  CROSS JOIN json_each(named.value) call
  CROSS JOIN calls c ON c.id = call.value
    AND (c.callee_resolution_kind IS NOT 'library' OR c.file_path NOT GLOB '*.go' AND c.file_path NOT GLOB '*.rs')
    AND (c.callee_symbol_id IS NULL OR s.may_replace_others
      OR instr(c.callee_name, '.') = 0)
),
asked(holder, file_path) AS MATERIALIZED (
  SELECT s.holder, a.file_path
  FROM candidates a CROSS JOIN steps s ON s.id = a.step AND s.is_in_objects
  UNION
  SELECT s.holder, i.resolved_path
  FROM candidates a CROSS JOIN steps s ON s.id = a.step AND s.is_in_objects
  CROSS JOIN import_specifiers p ON p.local_name = a.object
    AND p.file_path = a.file_path AND p.is_type_only = 0
  CROSS JOIN imports i ON i.id = p.import_id
),
knows(holder, file_path) AS MATERIALIZED (
  SELECT m.holder, d.file_path
  FROM modules m CROSS JOIN dynamic_imports d ON d.resolved_path = m.file_path
  UNION
  SELECT m.holder, i.file_path
  FROM modules m
  CROSS JOIN holders h ON h.id = m.holder
  CROSS JOIN imports i ON i.resolved_path = m.file_path
  WHERE h.is_in_objects OR i.kind = 'require' OR EXISTS (
    SELECT 1 FROM import_specifiers p
    WHERE p.import_id = i.id AND p.kind = 'namespace')
  UNION
  SELECT m.holder, p.file_path
  FROM modules m
  CROSS JOIN dependencies d ON d.to_path = m.file_path
  CROSS JOIN exports e ON e.file_path = d.from_path AND e.is_re_export = 1
    AND e.re_export_resolved_path = m.file_path
    AND e.re_export_imported_name IS NULL AND e.name != '*'
  CROSS JOIN import_specifiers p ON p.imported_name = e.name
  UNION
  SELECT o.holder, p.file_path
  FROM owners o
  CROSS JOIN holders h ON h.id = o.holder AND h.is_in_objects
  CROSS JOIN import_specifiers p ON p.imported_name = o.name
  WHERE o.holder IN (SELECT holder FROM steps WHERE NOT is_listed)
  UNION
  SELECT a.holder, a.file_path
  FROM asked a
  CROSS JOIN owners o ON o.holder = a.holder
  CROSS JOIN import_specifiers p ON p.imported_name = o.name AND p.file_path = a.file_path
  UNION
  SELECT o.holder, o.file_path
  FROM owners o CROSS JOIN holders h ON h.id = o.holder AND h.is_in_objects
  UNION
  SELECT h.id, d.file_path
  FROM holders h CROSS JOIN (
    SELECT DISTINCT file_path FROM dynamic_imports WHERE source_kind IN ('template', 'expression')) d
  WHERE NOT h.is_class AND EXISTS (
    SELECT 1 FROM exports e WHERE e.file_path = h.file_path AND e.name = h.name)
  UNION
  SELECT value ->> 'holder', value ->> 'file_path' FROM params CROSS JOIN json_each(params.passed_on)
  UNION
  SELECT value ->> 'holder', i.file_path
  FROM params CROSS JOIN json_each(params.passed_on) CROSS JOIN imports i ON i.resolved_path = value ->> 'file_path'
),
possible(step, call_id) AS (
  SELECT value ->> 'step', value ->> 'call_id'
  FROM params CROSS JOIN json_each(params.found_calls)
  UNION
  SELECT a.step, a.call_id
  FROM candidates a CROSS JOIN steps s ON s.id = a.step AND s.has_few_uses
  UNION
  SELECT a.step, a.call_id
  FROM candidates a
  CROSS JOIN steps s ON s.id = a.step
  CROSS JOIN knows k ON k.holder = s.holder AND k.file_path = a.file_path
  UNION
  SELECT a.step, a.call_id
  FROM candidates a
  CROSS JOIN steps s ON s.id = a.step AND s.is_in_objects
  CROSS JOIN import_specifiers p ON p.local_name = a.object
    AND p.file_path = a.file_path AND p.is_type_only = 0
  CROSS JOIN imports i ON i.id = p.import_id
  CROSS JOIN knows k ON k.holder = s.holder AND k.file_path = i.resolved_path
  UNION
  SELECT s.id, c.id
  FROM steps s
  CROSS JOIN knows k ON k.holder = s.holder
  CROSS JOIN "references" r
    ON r.name = s.name AND r.file_path = k.file_path AND r.kind = 'member'
  CROSS JOIN calls c ON c.file_path = r.file_path
    AND c.line_start = r.line_start AND c.column_start = r.column_start
    AND c.callee_symbol_id IS NULL
    AND (c.callee_resolution_kind IS NOT 'library' OR c.file_path NOT GLOB '*.go' AND c.file_path NOT GLOB '*.rs')
  WHERE NOT s.is_listed
  UNION
  -- `import { save as store }` from a package that can't be followed.
  SELECT s.id, c.id
  FROM steps s
  CROSS JOIN holders h ON h.id = s.holder AND NOT h.is_class
  CROSS JOIN import_specifiers p
    ON p.imported_name = s.name AND p.local_name != s.name
  CROSS JOIN calls c ON c.callee_name = p.local_name AND c.file_path = p.file_path
    AND c.callee_symbol_id IS NULL
    AND c.callee_resolution_kind IN ('imported', 're-exported')
)
SELECT p.step, c.file_path, c.caller_name, c.caller_symbol_id, c.callee_name,
       COUNT(*) AS calls,
       -- Another call of the same function may be in the list already.
       COUNT(*) FILTER (WHERE c.id NOT IN (SELECT value FROM json_each(?))) AS open_calls,
       json_group_array(DISTINCT c.line_start)
         FILTER (WHERE c.id NOT IN (SELECT value FROM json_each(?))) AS open_lines,
       EXISTS (SELECT 1 FROM test_suites t WHERE t.file_path = c.file_path) AS is_test
FROM possible p CROSS JOIN calls c ON c.id = p.call_id
GROUP BY p.step, c.file_path, c.caller_name, c.caller_symbol_id, c.callee_name
