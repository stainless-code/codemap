---
anchor: global
category: Symbol & reference lookup
identity:
  - env_var
actions:
  - type: review-env-var
    description: "The code reads this variable through `process.env` in `uses` places over `files` files."
---

Environment variable accesses with use and file counts when auditing deployment configuration.

Every distinct `process.env.X` access in the codebase, with use count and file fan-out.

```bash
codemap query --recipe env-var-audit
```

Only direct `process.env.X` patterns are detected; `Bun.env`, `Deno.env.get('X')`, `import.meta.env.X` (Vite) are not yet covered.
