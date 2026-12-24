# Framework route extraction — plan

> **Status:** open · **Priority:** P2 · **Effort:** L (~3–4 weeks) · **Trigger-gated**
>
> **Motivator:** Agents ask "what handles `/api/users`?", and the index has no answer. The view `framework_entry_files` knows files that hold a route by their place, but not the path, the method or the handler.
>
> **Roadmap:** [§ Backlog](../roadmap.md#backlog) · doesn't wait for [C.9](./c9-plugin-layer.md): [#624](https://github.com/stainless-code/codemap/issues/624) shows that it works without plugins

---

## Pre-locked decisions

| #   | Decision                                                                                                                                                  | Source                                                           |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| L.1 | **Built in, without plugins.** If C.9 ever ships, its plugins may add route rows to the same table.                                                       | [#624](https://github.com/stainless-code/codemap/issues/624)     |
| L.2 | **Moat-B substrate** — new table `routes` (or `http_routes`): `method`, `path_pattern`, `handler_symbol`, `file_path`, `line_start`, `framework`.         | [Moat B](../roadmap.md#moats-load-bearing)                       |
| L.3 | **Moat-A exposure** — bundled recipe `http-routes` + parametrised `find-route-by-path`.                                                                   | Moat A                                                           |
| L.4 | **Static extraction only** — regex/AST patterns on oxc-parsed files; no runtime route registration.                                                       | [Floor — No JS execution](../roadmap.md#floors-v1-product-shape) |
| L.5 | **v1 frameworks:** Express, React Router v6, NestJS decorators. Next.js App Router files stay in `framework_entry_files` until route patterns are proven. | TS/JS depth first                                                |

---

## Schema sketch

```sql
CREATE TABLE http_routes (
  id INTEGER PRIMARY KEY,
  file_path TEXT NOT NULL,
  framework TEXT NOT NULL,
  method TEXT,           -- GET|POST|*|USE
  path_pattern TEXT NOT NULL,
  handler_name TEXT,
  handler_symbol_id INTEGER,
  line_start INTEGER NOT NULL
);
```

---

## Built-in extractors (v1)

| Framework      | Detect                                | Extract patterns                      |
| -------------- | ------------------------------------- | ------------------------------------- |
| `express`      | `express` import / `app.get/post/...` | CallExpression on `app`/`router`      |
| `react-router` | `createBrowserRouter`, `<Route path=` | JSX `Route` elements + config objects |
| `nestjs`       | `@Controller`, `@Get/@Post`           | The `decorators` table (shipped)      |

---

## Implementation steps

1. Add `http_routes` table + SCHEMA_VERSION bump
2. Start with NestJS, from the `decorators` table; then Express and React Router as modules in `src/extractors/`
3. Recipes: `http-routes`, `find-route-by-path` (param `path_pattern`)
4. Golden fixtures: minimal Express + React Router apps

---

## Acceptance

- [ ] Express app fixture indexes `GET /users` → handler symbol
- [ ] Recipe returns routes filterable by path prefix
- [ ] No new verdict-shaped CLI verb

---

## Dependencies

- [#624](https://github.com/stainless-code/codemap/issues/624) — NestJS routes. A draft query already found nearly all of them from the shipped tables; decide it together with this plan.
- Synergy with JSX callback-synthesis heuristic `calls` (shipped [#164](https://github.com/stainless-code/codemap/pull/164); [architecture § `calls`](../architecture.md#calls--function-scoped-call-edges-one-row-per-call-strict)) for handler resolution

---

## Revisit trigger

Ship when ≥2 consumers request concrete framework targets.
