---
anchor: global
category: Symbol & reference lookup
actions:
  - type: inspect-env-vars
    description: "Every distinct `process.env.X` access with its use count and the number of files it appears in."
---

Environment variable accesses with use and file counts when auditing deployment configuration.

Every distinct `process.env.X` access in the codebase, with use count and file fan-out.

```bash
codemap query --recipe env-var-audit
```

Each row is one distinct variable name with `uses` (accesses) and `files` (files containing an access); filter the rows to compare against a schema or `.env.example` yourself.

Only direct `process.env.X` patterns are detected; `Bun.env`, `Deno.env.get('X')`, `import.meta.env.X` (Vite) are not yet covered.
