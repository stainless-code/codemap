---
anchor: global
category: Symbol & reference lookup
identity:
  - env_var
actions:
  - type: review-env-var
    description: "The code reads this variable in `uses` places over `files` files, first at `first_use`. `declared_at` is empty when no `.env` file that Git knows and no type names it: then somebody who sets up the project can't know that they need it."
---

Which environment variables the code reads, how often, where first, and where the project declares them.

```bash
codemap query --recipe env-var-audit
```

These count, also in the scripts of `.vue`, `.svelte` and `.astro` files:

- **By name:** `process.env.PORT`, `process.env["PORT"]`, `import.meta.env.VITE_URL`, `Bun.env.PORT`, `Deno.env.get("PORT")`, and in Python `os.environ` and `os.getenv`.
- **Taken out:** `const { PORT } = process.env`.
- **Through a constant:** `env.PORT` after `const env = process.env`, `const env = import.meta.env` or `const env = loadEnv(…)` from Vite, also in files that import `env`.

`read_from` says where the value comes from:

| `read_from`       | Meaning                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| `process`         | From the process, when the code runs. A `vite.config.ts` that calls `loadEnv` counts here, because it runs in Node |
| `import.meta.env` | Vite writes the value into the code when it builds, also into the code for the browser                             |
| `both`            | Some places read it one way, some the other                                                                        |

`declared_at` is the first place that names the variable: a file such as `.env`, `.env.example` or `docker.env` that Git doesn't ignore, else the type `ImportMetaEnv` or `ProcessEnv`. Empty: nothing does. That is normal for what the system or a CI sets, such as `PATH`, `CI` or `NODE_ENV`. Codemap never shows a value from such a file.

Left out are `MODE`, `BASE_URL`, `PROD`, `DEV` and `SSR` of `import.meta.env`, because Vite sets them itself.

Not found are names that only the running program knows (`process.env[name]`), reads in the template of a component, `%VITE_URL%` in HTML, and variables that a library reads.
