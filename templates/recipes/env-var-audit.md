---
anchor: global
category: Symbol & reference lookup
identity:
  - env_var
actions:
  - type: review-env-var
    description: "The code reads this variable through `process.env` in `uses` places over `files` files."
---

Which environment variables the code reads, how often, and in how many files.

```bash
codemap query --recipe env-var-audit
```

It finds `process.env.X`, and in Python `os.environ` and `os.getenv`. It doesn't find `import.meta.env.X` (Vite), `Bun.env` or `Deno.env.get("X")`. So an empty list doesn't mean that the project reads no variables.
