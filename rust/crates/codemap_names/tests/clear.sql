-- Takes away what `codemap_names::rebuild` fills, so that the index of the
-- TypeScript version becomes its input.
DELETE FROM bindings;
DELETE FROM call_sources;
DELETE FROM meta WHERE key = 'declared_test_globals';
UPDATE call_rows SET
  callee_symbol_id = NULL,
  callee_resolution_kind = NULL,
  receiver_symbol_id = NULL;
-- `resolution_kind` as the parser writes it.
UPDATE type_heritage SET
  base_file_path = NULL,
  base_symbol_id = NULL,
  resolution_kind = CASE
    WHEN base_qualified_name IS NULL OR base_qualified_name = '(expression)' THEN 'unresolved'
    ELSE 'qualified-unresolved'
  END;
