SELECT file_path, line_start, column_start, source_kind, source_text, resolved_path, in_async_fn
FROM dynamic_imports
WHERE source_kind != 'type'
ORDER BY file_path, line_start, column_start;
