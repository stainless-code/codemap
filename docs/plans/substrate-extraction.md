# Substrate extraction — what the index doesn't have yet

> **Status:** open: tiers **7**, **8** and **13**, and the rest of tiers 4, 9, 10 and 12. Everything else shipped; the live tables are in [`architecture.md § Schema`](../architecture.md#schema).
>
> **Motivator:** [Moat B](../roadmap.md#moats-load-bearing) — recipes can only ask what the index holds. The parsers see more than codemap stores.
>
> **Size:** each tier is one vertical slice of its own: parser, table, recipe, tests, docs ([`tracer-bullets`](../../.agents/rules/tracer-bullets.md)).

---

## Decisions

Source comments and docs cite these numbers. Don't renumber.

| #    | Decision                                                                                                                                                                                                                                                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R.1  | **One AST walk per file.** All extractors share it. Clone tokens, which are opt-in, are the exception.                                                                                                                                                                                                              |
| R.2  | **Additive schema.** New columns or new tables; existing recipes keep working.                                                                                                                                                                                                                                      |
| R.3  | **Tiers can be switched off** in the config (`extraction.<tier>: false`). Not built. [#553](https://github.com/stainless-code/codemap/issues/553) goes further: collect only what a question needs.                                                                                                                 |
| R.4  | **Bindings follow a file change.** An update also refreshes the files that import a changed name, through re-export barrels too ([Incremental updates](../architecture.md#incremental-updates)).                                                                                                                    |
| R.5  | **Lines start at 1, columns at 0.**                                                                                                                                                                                                                                                                                 |
| R.6  | **A position is the position of the name**, not of the expression around it: for `foo()`, the columns cover `foo`. That is what a rename needs.                                                                                                                                                                     |
| R.7  | **Recipes decide what is a finding.** Extraction stores facts, no verdicts ([Moat A](../roadmap.md#moats-load-bearing)).                                                                                                                                                                                            |
| R.8  | **No JS execution while extracting** ([Floors](../roadmap.md#floors-v1-product-shape)).                                                                                                                                                                                                                             |
| R.9  | **No fixed limit for the index size**, but every new table is measured before it ships ([`bun run measure`](../benchmark.md#full-index-of-six-repositories)).                                                                                                                                                       |
| R.10 | **Speed counts per operation:** full index and update must not get noticeably slower ([perf baseline](../benchmark.md#perf-baseline-regression-guardrail)).                                                                                                                                                         |
| R.11 | **Own scope walker** in the shared walk, because `oxc-parser` builds no scopes. What it can't resolve is `unresolved`, never a guess.                                                                                                                                                                               |
| R.12 | **`bindings` are resolved while indexing**, after all files are parsed: own scope, imports, exports, re-export chain. A recipe needs one join instead of a recursive query.                                                                                                                                         |
| R.13 | **`references.is_write` tells writes from reads.** In `a.b.c = 1` only `c` is written. `x += 1` gives two rows at one position, a read and a write.                                                                                                                                                                 |
| R.14 | **FTS5 holds file content only.** Names get normal indexes, which cover exact and prefix search. A tier may add FTS5 when a recipe needs it.                                                                                                                                                                        |
| R.15 | **Names for R.3 say what they collect** (`css`, `projectMeta`, `orm`, …), not tier numbers or table names. `orm` is off by default, the others are on.                                                                                                                                                              |
| R.16 | **No in-place migrations.** A change that needs new rows bumps `SCHEMA_VERSION` and rebuilds ([Schema versioning](../architecture.md#schema-versioning)). This holds before 1.0: the index is a cache, and a rebuild is fine. [#282](https://github.com/stainless-code/codemap/issues/282) may reopen it after 1.0. |
| R.17 | **One module per kind of data** in `src/extractors/`: a `TierExtractor` with a `tierId` and `register(visitor, ctx)`, merged by `buildMultiplexedVisitor` in [`parser.ts`](../../src/parser.ts). Only the config filter of R.3 is missing.                                                                          |
| R.18 | **Every tier ships with at least one recipe and its golden result** (`fixtures/golden/minimal/<id>.json`). Without a recipe, nobody has shown that the table answers a question.                                                                                                                                    |

---

## Rest of the partly shipped tiers

| Tier              | Open                                                                                                                                                               | Build it when                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| 4 — Types         | `generic_params`, `type_predicates` as tables. Open question: store type text as written, or normalised?                                                           | a recipe needs them                                               |
| 9 — Test suites   | The assertions of a test                                                                                                                                           | a recipe needs it                                                 |
| 10 — Suppressions | Suppressions of other tools (`eslint-disable`, `@ts-expect-error`) with rule and reason, `suppressions` only has codemap's own; code that only runs in development | a recipe needs it                                                 |
| 12 — Module graph | `module_graph_facts`, and what the entry points reach                                                                                                              | with [#633](https://github.com/stainless-code/codemap/issues/633) |

---

## Tier 7 — CSS rules, at-rules, declarations

**Goal:** every rule, at-rule and declaration with its position. Today the index has `css_variables`, `css_classes` and `css_keyframes`.

```sql
CREATE TABLE css_at_rules (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path         TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  kind              TEXT NOT NULL,
  condition_text    TEXT,
  line_start        INTEGER NOT NULL,
  line_end          INTEGER NOT NULL,
  parent_at_rule_id INTEGER REFERENCES css_at_rules(id)
) STRICT;

CREATE TABLE css_rules (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path          TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  selector           TEXT NOT NULL,
  specificity        INTEGER NOT NULL,
  line_start         INTEGER NOT NULL,
  line_end           INTEGER NOT NULL,
  has_important      INTEGER NOT NULL DEFAULT 0,
  declarations_count INTEGER NOT NULL,
  parent_at_rule_id  INTEGER REFERENCES css_at_rules(id)
) STRICT;

CREATE TABLE css_declarations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id      INTEGER NOT NULL REFERENCES css_rules(id) ON DELETE CASCADE,
  property     TEXT NOT NULL,
  value        TEXT NOT NULL,
  is_important INTEGER NOT NULL DEFAULT 0,
  line         INTEGER NOT NULL,
  column_start INTEGER NOT NULL
) STRICT;
```

**How:** extend the [Lightning CSS](https://lightningcss.dev/) visitor in [`css-parser.ts`](../../src/css-parser.ts). Lightning reports where a rule starts, not where it ends, so `line_end` has to come from the braces in the source, as in `enclosureDepths`.

**Recipes:** `dead-css-rules`, `important-overrides-audit`, `responsive-breakpoint-audit`.

**Open:** `css_declarations` has a row per line of CSS. Measure it on a design system first. Sass, Less and SCSS are a separate [roadmap](../roadmap.md#performance-and-structure-trigger-gated) entry.

---

## Tier 8 — Project settings (tsconfig and package.json)

**Goal:** the settings that apply to a file, in SQL.

**Shipped since this plan was written:** [`package_entries`](../architecture.md#package_entries--what-each-packagejson-names-derived-strict) has the name of each package and the files that `exports`, `main`, `module` and `types` lead to.

**Open:** the package that a file belongs to, with `version`, `type` and `sideEffects`; and the options of the tsconfig that applies to a file:

```sql
CREATE TABLE tsconfig_options (
  file_path               TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE,
  strict                  INTEGER NOT NULL DEFAULT 0,
  no_implicit_any         INTEGER NOT NULL DEFAULT 0,
  strict_null_checks      INTEGER NOT NULL DEFAULT 0,
  target                  TEXT,
  module                  TEXT,
  module_resolution       TEXT,
  jsx                     TEXT,
  lib                     TEXT,
  resolved_paths          TEXT,
  base_url                TEXT,
  experimental_decorators INTEGER NOT NULL DEFAULT 0
) STRICT;
```

**How:** `createTsconfigReader` ([`tsconfig.ts`](../../src/tsconfig.ts)) already finds the nearest tsconfig of a file for the import aliases. Store the final options, with `extends` applied.

**Recipes:** `strict-mode-audit`, `missing-types-fields`, `monorepo-package-boundaries`.

---

## Tier 13 — ORM models, SQL strings, migrations

**Goal:** find model definitions, SQL in template literals and migration files. Off by default (R.15).

```sql
CREATE TABLE orm_models (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path   TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  model_name  TEXT NOT NULL,
  framework   TEXT NOT NULL,
  table_name  TEXT,
  line_start  INTEGER NOT NULL,
  line_end    INTEGER NOT NULL,
  fields_json TEXT NOT NULL
) STRICT;

CREATE TABLE sql_strings (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path        TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  line_start       INTEGER NOT NULL,
  column_start     INTEGER NOT NULL,
  query_text       TEXT NOT NULL,
  framework        TEXT,
  uses_template    INTEGER NOT NULL DEFAULT 0,
  has_concat       INTEGER NOT NULL DEFAULT 0,
  is_parameterised INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE db_migrations (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path      TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  migration_name TEXT NOT NULL,
  framework      TEXT,
  up_sql         TEXT,
  down_sql       TEXT
) STRICT;
```

**How:**

- **Models:** start with [Drizzle](https://orm.drizzle.team/) (`pgTable(…)`, `sqliteTable(…)`), [Prisma](https://www.prisma.io/docs/orm/reference/prisma-schema-reference) and [TypeORM](https://typeorm.io/) (`@Entity`, from the shipped `decorators` table). `schema.prisma` is a language of its own and needs a `LanguageAdapter`.
- **SQL strings:** tagged templates such as `` sql`…` `` and strings that start like a SQL statement. A pattern is enough for v1.
- **Migrations:** by file name (`migrations/<n>-<name>.{sql,ts}`) and by the folders of Knex, Drizzle Kit and Prisma Migrate.

**Recipes:** `sql-injection-audit`, `orm-model-coverage`, `unused-db-columns`.

---

## Not in scope

- **What only exists at run time:** `obj[name]`, `eval`, computed import paths, generated code. Recipes that touch these stay careful.
- **Resolved types.** The index stores type text as written. What a type evaluates to is a question for `tsserver` or `ts-morph`.
