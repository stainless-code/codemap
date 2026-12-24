# C.9 Framework plugin layer — plan

> **Status:** open. The built-in part shipped another way, see [What exists](#what-exists). Open: rules that a project or a package can add, and reachability.
>
> **Trigger:** an open idea without a date, until a real framework turns up that the built-in rules can't cover.
>
> **Motivator:** the **closed dead subgraph** — a group of files that import each other, so every file has a non-zero fan-in, but that no real entry point reaches. `fan-in` / `fan-out` rank hotspots, they do not find unreachable files. That needs to know the entry points.
>
> **Roadmap:** [§ Core substrate & platform](../roadmap.md#core-substrate--platform)

---

## What exists

- The view `framework_entry_files` ([`src/db.ts`](../../src/db.ts)) lists the files that a framework finds by their place: Next.js, SvelteKit, Astro, Nuxt, React Router, Remix and Docusaurus. The rules are fixed in its SQL.
- The table [`package_entries`](../architecture.md#package_entries--what-each-packagejson-names-derived-strict) lists the files that each `package.json` names.
- `untested-and-dead` and `unimported-exports` mark entry files in the column `is_entry_file`. They don't follow what those files reach.
- A recipe for files that nothing uses was built and taken out again, because too many rows were wrong. [#633](https://github.com/stainless-code/codemap/issues/633) says why and what it needs to come back.

## Pre-locked decisions

| #   | Decision                                                                                         | Source                                                           |
| --- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| L.1 | **Entry-point hints only** (glob → entry file). Plugins add no edges to `dependencies`.          | [Motivator](#c9-framework-plugin-layer--plan)                    |
| L.2 | **Static config only** — plugins describe rules as globs and mappings. No JS runs at index time. | [Floor "No JS execution"](../roadmap.md#floors-v1-product-shape) |
| L.3 | **Recipes read the hints via SQL**; no CLI verb that returns a verdict.                          | [Moat A](../roadmap.md#moats-load-bearing)                       |
| L.4 | **The hints are part of the index**, as rows that any recipe can join.                           | [Moat B](../roadmap.md#moats-load-bearing)                       |
| L.5 | **Without plugins nothing changes** for existing recipes.                                        | Additive change                                                  |

## Open decisions

- **Q1 — Contract.** Declarative JSON, or a typed module checked with Zod? Which fields besides `entry_globs`? What is the smallest contract that lets someone publish a plugin without forking core?
- **Q2 — Discovery.** A `plugins: [...]` list in the config, files in `<state-dir>/plugins/`, or npm packages as in [`roadmap.md § Strategy`](../roadmap.md#strategy)?
- **Q3 — Storage.** Shipped as a view for the built-in rules. Plugin rules need a table, with the plugin's name per row, that the view reads too.
- **Q4 — Reachability.** A recursive query from the entry files over `dependencies` on demand, or a stored column?
- **Q5 — Which tools next.** The view has no rules for Vite, Vitest, Storybook or TanStack Router. Built in, or as the first plugins? Separate npm packages would be a trigger for [converting this repository to a monorepo](./lsp-diagnostic-push.md#when-to-revisit-triggers-not-preferences).
- **Q6 — Two rules for one file.** Probably the union: a file is an entry point if any rule says so.

## Slices

1. **Reachability recipe** (`dead-files-by-reachability`): walks `dependencies` from the entry files that are known today. Do it together with [#633](https://github.com/stainless-code/codemap/issues/633), whose limits apply here too.
2. **Contract and discovery** (Q1–Q3): one real plugin file from the config to the recipe.
3. **First plugins** (Q5).
4. **Docs and the served agent content**, per [`docs/README.md` Rule 10](../README.md).

Fixture: one `app/page.tsx`, plus a group of files that only import each other. All files of the group are listed, the page is not. Add it to `fixtures/golden/scenarios.json` ([golden queries](../golden-queries.md)).

## What it does not change

Only recipes that ask "is this used?" gain from it: `untested-and-dead`, `unimported-exports` and the new one. Boundaries, hotspots, complexity, calls, markers and CSS don't ask that. [LSP diagnostics](./lsp-diagnostic-push.md) show the same rows, so they get better with these recipes. They don't have to wait.

## Risks

| Risk                               | Answer                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------- |
| The contract gets too big          | Slice 2 ships the smallest one that works; it grows with what plugin authors ask for. |
| Upkeep of bundled rules            | Few built-in frameworks; the rest is for plugins.                                     |
| A wrong entry rule hides dead code | Plugins are opt-in, and the recipe's rows are evidence, not a verdict.                |
