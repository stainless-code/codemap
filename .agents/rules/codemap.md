---
alwaysApply: true
---

# Codemap

This project is indexed by **Codemap** — a local SQLite index of structure (symbols, imports, exports, components, dependencies, markers, scopes, references, bindings, call graphs, CSS variables, coverage).

**Before** answering structural questions (where is X defined, who imports Y, what does Z export, list components / hooks / deprecated symbols, trace dependency or call graphs), query the index — don't grep:

```bash
codemap query --json "<SQL>"     # or `codemap query --recipe <id>` for prebuilt patterns
```

Full rule (served by the installed `codemap`, or from this checkout with `bun src/index.ts rule`):

- **CLI:** `codemap rule`
- **MCP:** read resource `codemap://rule`
- **HTTP:** `GET /resources/{encoded-uri}` against `codemap serve`
