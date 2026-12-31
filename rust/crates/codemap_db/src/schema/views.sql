-- A path is long, and an index names it a million times. So these tables have
-- the number of the file instead, and the views show them with its path.
CREATE TABLE IF NOT EXISTS file_numbers (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE REFERENCES files(path) ON DELETE CASCADE
) STRICT;
-- A file keeps its number until it is deleted.
CREATE TRIGGER IF NOT EXISTS number_file AFTER INSERT ON files
BEGIN
  INSERT INTO file_numbers (path) VALUES (new.path);
END;
-- Each row has a file. Still a LEFT JOIN, or SQLite may start with all files where
-- a query names no path. Where it names one, SQLite makes a plain JOIN of it.
CREATE VIEW IF NOT EXISTS calls AS
  SELECT call_rows.id, path AS file_path, caller_name, caller_scope, callee_name,
    line_start, column_start, column_end, args_count, is_method_call,
    is_constructor_call, is_optional_chain, is_optional_member, callee_symbol_id,
    callee_resolution_kind, provenance, caller_symbol_id, this_class_scope_id,
    this_is_static, scope_local_id, receiver_type, receiver_symbol_id
  FROM call_rows LEFT JOIN file_numbers ON file_numbers.id = file;
CREATE VIEW IF NOT EXISTS "references" AS
  SELECT reference_rows.id, path AS file_path, name, line_start, column_start, column_end,
    kind, scope_local_id, is_write, is_optional_member, is_shorthand,
    unindexed_scope_local_id, is_qualifier, taken_members
  FROM reference_rows LEFT JOIN file_numbers ON file_numbers.id = file;
