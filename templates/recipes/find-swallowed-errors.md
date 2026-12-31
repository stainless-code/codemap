---
anchor: global
category: Code shape
identity:
  - file_path
  - catch_param
  - catch_is_empty
  - catch_logs_only
params: []
actions:
  - type: navigate-to-swallowed-errors
    description: Catch blocks that are empty, or that only log to console.* without rethrowing.
---

Empty and log-only catch blocks when investigating potentially swallowed failures.

`line_start` and `line_end` are those of the `try`.

Try/catch blocks whose catch body is empty (`catch_is_empty`, also when it holds only a comment) or only logs to `console.*` (`catch_logs_only`). A logger other than `console` doesn't count, and `promise.catch(…)` isn't listed.

```bash
codemap query --recipe find-swallowed-errors
```
