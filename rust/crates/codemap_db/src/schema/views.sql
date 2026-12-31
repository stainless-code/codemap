-- `calls` and "references" with the path of the file, for each connection. They
-- hide the tables with the same names. In the file, they would be in the way of
-- 0.18.1, which deletes these tables before it makes its own index.
-- Each row has a file. Still a LEFT JOIN, or SQLite may start with all files where
-- a query names no path. Where it names one, SQLite makes a plain JOIN of it.
CREATE TEMP VIEW IF NOT EXISTS calls AS
  SELECT calls.id, path AS file_path, caller_name, caller_scope, callee_name,
    line_start, column_start, column_end, args_count, is_method_call,
    is_constructor_call, is_optional_chain, is_optional_member, callee_symbol_id,
    callee_resolution_kind, provenance, caller_symbol_id, this_class_scope_id,
    this_is_static, scope_local_id, receiver_type, receiver_symbol_id
  FROM main.calls LEFT JOIN main.file_numbers ON file_numbers.id = file;
CREATE TEMP VIEW IF NOT EXISTS "references" AS
  SELECT "references".id, path AS file_path, name, line_start, column_start, column_end,
    kind, scope_local_id, is_write, is_optional_member, is_shorthand,
    unindexed_scope_local_id, is_qualifier, taken_members, receiver_type
  FROM main."references" LEFT JOIN main.file_numbers ON file_numbers.id = file;
