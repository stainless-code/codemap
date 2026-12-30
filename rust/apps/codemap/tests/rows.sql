-- What an index holds: every column of every table, without times. A test fails
-- if one is missing. The tables of what people saved stay out, because a run
-- doesn't fill them.
SELECT 'async_calls' AS "table", json_array("id", "file_path", "caller_scope", "awaited_expression", "awaited_callee_name", "line_start", "column_start", "in_loop", "in_try", "scope_local_id") AS row FROM "async_calls"
UNION ALL SELECT 'banned_call_rules', json_array("name", "from_glob", "callee_glob", "message") FROM "banned_call_rules"
UNION ALL SELECT 'banned_import_rules', json_array("name", "from_glob", "source_glob", "message") FROM "banned_import_rules"
UNION ALL SELECT 'bindings', json_array("reference_id", "resolved_symbol_id", "resolution_kind", "is_external") FROM "bindings"
UNION ALL SELECT 'boundary_rules', json_array("name", "from_glob", "to_glob", "action") FROM "boundary_rules"
UNION ALL SELECT 'call_sources', json_array("source_path", "file_path") FROM "call_sources"
UNION ALL SELECT 'calls', json_array("id", "file_path", "caller_name", "caller_scope", "callee_name", "line_start", "column_start", "column_end", "args_count", "is_method_call", "is_constructor_call", "is_optional_chain", "is_optional_member", "callee_symbol_id", "callee_resolution_kind", "provenance", "caller_symbol_id", "this_class_scope_id", "this_is_static", "scope_local_id", "receiver_type", "receiver_symbol_id") FROM "calls"
UNION ALL SELECT 'clone_groups', json_array("id", "mode", "token_length", "instance_count") FROM "clone_groups"
UNION ALL SELECT 'clone_instances', json_array("id", "group_id", "file_path", "line_start", "line_end", "token_start", "token_length") FROM "clone_instances"
UNION ALL SELECT 'clone_token_streams', json_array("content_hash", "mode", "token_count", "tokens", "lines") FROM "clone_token_streams"
UNION ALL SELECT 'components', json_array("id", "file_path", "name", "props_type", "hooks_used", "is_default_export") FROM "components"
UNION ALL SELECT 'css_classes', json_array("id", "file_path", "name", "is_module", "line_number") FROM "css_classes"
UNION ALL SELECT 'css_keyframes', json_array("id", "file_path", "name", "line_number") FROM "css_keyframes"
UNION ALL SELECT 'css_variables', json_array("id", "file_path", "name", "value", "scope", "line_number") FROM "css_variables"
UNION ALL SELECT 'declared_packages', json_array("declared_in", "package", "kind", "version", "imported_as", "short_name", "commands", "required_peers") FROM "declared_packages"
UNION ALL SELECT 'decorators', json_array("id", "file_path", "target_symbol_id", "target_kind", "name", "line", "column_start", "args_text") FROM "decorators"
UNION ALL SELECT 'dependencies', json_array("from_path", "to_path", "kind") FROM "dependencies"
UNION ALL SELECT 'dynamic_imports', json_array("id", "file_path", "line_start", "column_start", "source_kind", "source_text", "resolved_path", "in_async_fn", "scope_local_id", "returned_to", "type_taken") FROM "dynamic_imports"
UNION ALL SELECT 'entry_file_globs', json_array("glob") FROM "entry_file_globs"
UNION ALL SELECT 'exports', json_array("id", "file_path", "name", "kind", "is_default", "re_export_source", "re_export_resolved_path", "re_export_imported_name", "line_start", "line_end", "column_start", "column_end", "local_line", "local_column", "is_re_export", "statement_line_start", "is_type_only") FROM "exports"
UNION ALL SELECT 'file_churn', json_array("file_path", "commit_count", "weighted_commits", "lines_added", "lines_removed", "last_commit_at", "churn_trend", "source", "commit_days") FROM "file_churn"
UNION ALL SELECT 'file_metrics', json_array("file_path", "total_lines", "code_lines", "blank_lines", "comment_lines", "let_count", "const_count", "var_count", "function_count", "arrow_count", "class_count", "interface_count", "export_count") FROM "file_metrics"
UNION ALL SELECT 'files', json_array("path", "content_hash", "size", "line_count", "language", "is_barrel", "has_side_effects") FROM "files"
UNION ALL SELECT 'function_params', json_array("id", "file_path", "owner_name", "owner_kind", "position", "name", "type_text", "default_text", "is_rest", "is_optional", "line_start", "column_start", "column_end") FROM "function_params"
UNION ALL SELECT 'import_specifiers', json_array("id", "file_path", "import_id", "source", "line", "column_start", "column_end", "imported_name", "imported_line", "imported_column", "local_name", "kind", "is_type_only", "specifier_column_start", "specifier_column_end") FROM "import_specifiers"
UNION ALL SELECT 'imports', json_array("id", "file_path", "source", "kind", "resolved_path", "specifiers", "is_type_only", "line_number", "line_end") FROM "imports"
UNION ALL SELECT 'jsx_attributes', json_array("id", "element_id", "name", "line", "column_start", "column_end", "value_kind", "value_text") FROM "jsx_attributes"
UNION ALL SELECT 'jsx_elements', json_array("id", "file_path", "component_name", "line_start", "line_end", "column_start", "column_end", "is_self_closing", "is_fragment", "namespace_prefix", "parent_element_id", "children_count", "is_lowercase") FROM "jsx_elements"
UNION ALL SELECT 'markers', json_array("id", "file_path", "line_number", "kind", "content", "column_start", "column_end") FROM "markers"
UNION ALL SELECT 'module_cycles', json_array("file_path", "cycle_id", "cycle_size", "kind", "path") FROM "module_cycles"
UNION ALL SELECT 'package_entries', json_array("declared_in", "package_name", "is_private", "kind", "subpath", "file_path") FROM "package_entries"
UNION ALL SELECT 'package_mentions', json_array("file_path", "package", "line_number", "word", "is_possible") FROM "package_mentions"
UNION ALL SELECT 'parse_errors', json_array("file_path", "line", "column", "message") FROM "parse_errors"
UNION ALL SELECT 're_export_chains', json_array("from_file", "from_name", "to_file", "to_name", "hops", "truncated") FROM "re_export_chains"
UNION ALL SELECT 'references', json_array("id", "file_path", "name", "line_start", "column_start", "column_end", "kind", "scope_local_id", "is_write", "is_optional_member", "is_shorthand", "unindexed_scope_local_id", "is_qualifier", "taken_members") FROM "references"
UNION ALL SELECT 'runtime_markers', json_array("id", "file_path", "kind", "line_start", "column_start", "column_end", "detail", "scope_local_id") FROM "runtime_markers"
UNION ALL SELECT 'scopes', json_array("file_path", "local_id", "kind", "parent_local_id", "line_start", "line_end", "owner_symbol_name") FROM "scopes"
UNION ALL SELECT 'suppressions', json_array("id", "file_path", "line_number", "recipe_id") FROM "suppressions"
UNION ALL SELECT 'symbols', json_array("id", "file_path", "name", "kind", "line_start", "line_end", "signature", "is_exported", "is_default_export", "members", "doc_comment", "value", "parent_name", "visibility", "complexity", "cognitive_complexity", "name_line", "name_column_start", "name_column_end", "scope_local_id", "body_line_count", "param_count", "nesting_depth", "return_type", "is_async", "is_generator", "body_hash", "class_scope_id", "value_type", "object_path") FROM "symbols"
UNION ALL SELECT 'test_suites', json_array("id", "file_path", "name", "kind", "line_start", "line_end", "parent_suite_id", "is_skipped", "is_only", "is_todo", "is_conditional", "framework") FROM "test_suites"
UNION ALL SELECT 'try_catch', json_array("id", "file_path", "containing_scope_local_id", "try_line_start", "try_line_end", "has_catch", "catch_param", "catch_rethrows", "catch_logs_only", "catch_is_empty", "has_finally") FROM "try_catch"
UNION ALL SELECT 'type_heritage', json_array("id", "child_file_path", "child_name", "child_kind", "child_line_start", "child_scope_local_id", "child_class_scope_id", "relation", "base_simple_name", "base_qualified_name", "base_file_path", "base_symbol_id", "resolution_kind", "type_args") FROM "type_heritage"
UNION ALL SELECT 'type_members', json_array("id", "file_path", "symbol_name", "name", "type", "is_optional", "is_readonly", "doc_comment", "line_start") FROM "type_members"
-- Without the times, and without what depends on the place. `codemap_modules`
-- has cases of its own for `index_fingerprint` and `import_folders`, and
-- `src/rust-schema.test.ts` looks at the version.
UNION ALL SELECT 'meta', json_array("key", "value") FROM "meta" WHERE "key" NOT IN (
  'indexed_at', 'files_listed_at', 'index_settings', 'project_root', 'index_fingerprint', 'import_folders',
  'schema_version')
UNION ALL SELECT 'meta', json_array("key", json_remove("value", '$.loadedAt')) FROM "meta" WHERE "key" = 'index_settings'
ORDER BY 1, 2
