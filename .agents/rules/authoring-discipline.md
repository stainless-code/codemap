---
description: Authoring discipline for code comments, docs, and committed prose — code says what it does without comments, prose stays concise.
alwaysApply: true
---

# Authoring discipline (STOP)

**Prose depth:** [`authoring-discipline/PROSE.md`](../skills/authoring-discipline/PROSE.md). **Doc lifecycle:** [`docs-governance`](../skills/docs-governance/SKILL.md).

## Source comments

Write a name, a type, a smaller function or a test instead of a comment. Only these may stay or be added:

- License and legal text.
- A surprise that an external dependency, platform, vendor or protocol forces on us. Link the source; without one, start with `External: <what forces it>`.
- Doc comments of the public API: what `src/index.ts` exports and `docs:api` publishes.
- A link to an issue or RFC that explains a constraint code can't express.
- Tool directives. A suppression needs a reason: `-- <reason>` after a lint rule, plain words after `@ts-expect-error`.
- JSDoc that is the type system in `.mjs`: `@typedef`, `@param`, `@returns`, inline `@type`.

One exception: a comment that prevents a real mistake stays until a test, a type or a clearer name covers it.

Never delete a comment only to make a number smaller. TODO and FIXME need an issue link: `TODO(#123): …`.

`bun run comments:check` holds what a branch adds to this list. How it decides: [`PROSE.md`](../skills/authoring-discipline/PROSE.md).

## New prose (defaults)

- **Decision test:** could a teammate re-derive this in 30s? → cut it (details in [`PROSE.md`](../skills/authoring-discipline/PROSE.md)).
- **End-of-turn:** cut duplicate tables/narration; after doc slim → [`docs-governance`](../skills/docs-governance/SKILL.md) slimming audit.

Related: [`concise-reporting`](./concise-reporting.md) · [`docs-lifecycle-sweep`](../skills/docs-lifecycle-sweep/SKILL.md) · [`unslop`](../skills/unslop/SKILL.md).
