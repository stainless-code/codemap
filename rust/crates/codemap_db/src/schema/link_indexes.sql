CREATE INDEX IF NOT EXISTS idx_bindings_resolved ON bindings(resolved_symbol_id);
    CREATE INDEX IF NOT EXISTS idx_bindings_kind ON bindings(resolution_kind);
    CREATE INDEX IF NOT EXISTS idx_calls_callee_symbol ON calls(callee_symbol_id)
      WHERE callee_symbol_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_calls_resolution ON calls(callee_resolution_kind, file_path)
      WHERE callee_resolution_kind IS NOT NULL;
