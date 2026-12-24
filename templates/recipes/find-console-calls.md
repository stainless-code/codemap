---
anchor: global
category: Duplication, size & code shape
actions:
  - type: inspect-console-calls
    auto_fixable: false
    description: "Every direct `console.<method>(…)` call site with its position; `method` is the column the marker stored. Scope the list with your own SQL on `file_path` or `method`."
---

Direct `console.*` call sites with positions, by file and line.

Every direct `console.*` call in the indexed codebase:

```bash
codemap query --recipe find-console-calls

codemap query --json "SELECT * FROM runtime_markers WHERE kind = 'console' AND file_path LIKE 'src/%' AND file_path NOT LIKE '%.test.%'"
```

Methods (in `detail`, returned as `method`): `log` / `warn` / `error` / `info` / `debug` / `trace` / `dir` / `table` / `group` / `groupEnd` / `time` / etc.

Counts only direct calls (`console.log(...)`). Aliased calls (`const log = console.log; log(...)`) appear as plain `log` references — not detected.
