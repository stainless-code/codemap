-- Moves what the TypeScript version has in plain tables to where Rust reads and
-- writes it, after `codemap_db::create_tables` has made that place.
INSERT INTO file_numbers (path) SELECT path FROM files;
INSERT INTO main."references"
SELECT r.id, n.id, name, line_start, column_start, column_end, kind, scope_local_id, is_write,
  is_optional_member, is_shorthand, unindexed_scope_local_id, is_qualifier, taken_members
FROM plain_references r JOIN file_numbers n ON n.path = r.file_path;
INSERT INTO main.calls
SELECT c.id, n.id, caller_name, caller_scope, callee_name, line_start, column_start, column_end,
  args_count, is_method_call, is_constructor_call, is_optional_chain, is_optional_member,
  callee_symbol_id, callee_resolution_kind, provenance, caller_symbol_id, this_class_scope_id,
  this_is_static, scope_local_id, receiver_type, receiver_symbol_id
FROM plain_calls c JOIN file_numbers n ON n.path = c.file_path;
