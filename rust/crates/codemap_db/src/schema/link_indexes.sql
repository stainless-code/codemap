CREATE INDEX IF NOT EXISTS idx_bindings_resolved ON bindings(resolved_symbol_id);
    CREATE INDEX IF NOT EXISTS main.idx_calls_callee_symbol ON calls(callee_symbol_id)
      WHERE callee_symbol_id IS NOT NULL;
    -- One of several overloads in Java: this is the type that declares them.
    CREATE INDEX IF NOT EXISTS main.idx_calls_overloaded ON calls(receiver_symbol_id)
      WHERE callee_symbol_id IS NULL AND receiver_symbol_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS main.idx_calls_resolution ON calls(callee_resolution_kind, file)
      WHERE callee_resolution_kind IS NOT NULL;
