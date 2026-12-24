---
anchor: global
category: Code shape
actions:
  - type: review-console-call
    auto_fixable: false
    description: "A direct `console.<method>(…)` call. The list has every indexed file, also tests and scripts; `file_path` and `method` tell them apart."
---

Every direct call of `console.*`, by file and line.

Tests and scripts are listed too. Filter by path for the rest:

```bash
codemap query --recipe find-console-calls

codemap query --json "SELECT * FROM runtime_markers WHERE kind = 'console' AND file_path LIKE 'src/%' AND file_path NOT LIKE '%.test.%'"
```

Methods (in `detail`, returned as `method`): `log` / `warn` / `error` / `info` / `debug` / `trace` / `dir` / `table` / `group` / `groupEnd` / `time` / etc.

Counts only direct calls (`console.log(...)`). Aliased calls (`const log = console.log; log(...)`) appear as plain `log` references — not detected.
