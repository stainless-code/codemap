-- What an index holds, without times. `is_barrel` and `has_side_effects` are
-- left out for scripts until the Rust version reads them.
SELECT 'files' AS "table", json_array(path, content_hash, size, line_count, language) AS row FROM files
UNION ALL SELECT 'parse_errors', json_array(file_path, line, column, message) FROM parse_errors
UNION ALL SELECT 'markers', json_array(file_path, line_number, kind, content, column_start, column_end) FROM markers
UNION ALL SELECT 'suppressions', json_array(file_path, line_number, recipe_id) FROM suppressions
UNION ALL SELECT 'css_variables', json_array(file_path, name, value, scope, line_number) FROM css_variables
UNION ALL SELECT 'css_classes', json_array(file_path, name, is_module, line_number) FROM css_classes
UNION ALL SELECT 'css_keyframes', json_array(file_path, name, line_number) FROM css_keyframes
UNION ALL SELECT 'file_churn', json_array(file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, source, commit_days) FROM file_churn
UNION ALL SELECT 'boundary_rules', json_array(name, from_glob, to_glob, action) FROM boundary_rules
UNION ALL SELECT 'banned_import_rules', json_array(name, from_glob, source_glob, message) FROM banned_import_rules
UNION ALL SELECT 'banned_call_rules', json_array(name, from_glob, callee_glob, message) FROM banned_call_rules
UNION ALL SELECT 'entry_file_globs', json_array(glob) FROM entry_file_globs
UNION ALL SELECT 'meta', json_array(key, value) FROM meta
  WHERE key IN ('schema_version', 'clones_enabled', 'clones_settings', 'last_indexed_commit', 'file_count', 'index_coverage', 'churn_indexed_commit', 'churn_indexed_day', 'churn_config_fingerprint')
ORDER BY 1, 2
