---
"@stainless-code/codemap": patch
---

**A gate with a broken query no longer stops the other gates.** The same goes for an unknown recipe or a missing parameter. Before, the whole answer was `Gate "Old names" sql: no such column: nope`. Now that gate fails and says why, and the others are counted:

```text
Gates: fail
pass  Import cycles (error)  0 found, your limit is 0
fail  Old names (warning)  can't run: sql: no such column: nope. Use `codemap schema` to list columns.
```

- The exit code is 1, whatever the level of the broken gate.
- In JSON, over MCP and HTTP and in the library, such a gate is `{name, level, status, error}`, without `count`, `max` and `rows`. HTTP now answers with status 200.
- SARIF, annotations, Markdown and the comment of the GitHub Action name it too.
