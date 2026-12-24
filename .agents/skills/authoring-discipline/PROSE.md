# Authoring discipline — prose depth

Companion to always-on [`.agents/rules/authoring-discipline.md`](../../rules/authoring-discipline.md). Doc lifecycle: [`docs-governance`](../docs-governance/SKILL.md), [`docs-lifecycle-sweep`](../docs-lifecycle-sweep/SKILL.md).

## § The check on added comments

The [rule](../../rules/authoring-discipline.md) lists the comments that may exist. `bun run comments:check` ([`scripts/check-added-comments.mjs`](../../../scripts/check-added-comments.mjs)) compares the tracked `.ts`, `.mts`, `.mjs` and `.js` files under `src/` and `scripts/` with the merge base of `origin/main` (`--base <ref>` for another one). It runs on pull requests and in the pre-commit hook.

`//` lines right below each other are one comment. Only sentences whose words are in no comment of the base count as new, so moving, re-wrapping and splitting a comment is free. So is a sentence that only lost words compared with an old sentence of the same file; a changed or added word makes it new. A comment with a new sentence passes when it

- has a URL or an issue number such as `#123`;
- says `copyright`, `licensed under` or `SPDX-License-Identifier`;
- starts with `External: <what forces it>`;
- is a tool directive: `@ts-check`, `/// <reference`, `@__PURE__`, `prettier-ignore`, `oxfmt-ignore` and `eslint-enable` alone; `eslint-disable`, `@ts-expect-error`, `@ts-ignore` and `@ts-nocheck` with a reason (`oxlint-` works like `eslint-`);
- is a `/** */` comment on something that `src/index.ts` exports, or on a member of it that isn't private;
- is a `/** */` comment with a type tag in `.mjs` or `.js`.

`TODO:` and `FIXME:` pass only with a link.

The check only sees that a link, an issue number or a type tag is there. Whether it explains a constraint is for the reviewer.

## § Concise prose (public JSDoc, docs)

**Decision test:** Could a teammate re-derive this from the code in under 30 seconds? Yes → cut it.

**Keep:** why (not what), non-obvious constraints, cross-cutting context, pointers when a relationship isn't obvious, sentinels/magic values, the rejected alternative, SQLite/parser quirks (`SCHEMA_VERSION` bumps, `oxc-resolver` returning null on unresolved paths, batch insert caps).

**Cut:** file inventories, pasted signatures, restating the next line, generic library practice, duplicate facts across README/architecture/glossary, tallied counts of re-derivable items ("42 recipes", "158 tests") — the number goes stale the moment it changes and turns into errored info; the items (a table, a folder) carry the story, the number doesn't.

**Allowed comments and JSDoc:** 1 line default; 2–3 only for irreducible gotchas; `>3 lines` → lift to `docs/` with one-line pointer. The shipped `.d.mts` should read well in hovers — `@param` / `@returns` / `@default` / `@example` (with real, resolving imports) carry the meaning when usage isn't obvious; types stay, narrating them does not.

**Exception — JSDoc as types (`.mjs`, `@ts-check`):** Untyped JS has no `.ts` surface — **`@typedef`, `@param`, `@returns`, and inline `@type` are the type system; keep them.** Apply the decision test only to **prose** in those blocks (keep non-obvious _why_; cut restatements of param names or return shapes).

**Historical traces** in committed prose — "indexed on …", "following up on …", changelog-edit residue, stale rosters — earn no ROI once the moment passes; write as if fresh, cut the trace.

**Doc slimming:** full checklists in [`docs-governance`](../docs-governance/SKILL.md) (anchor preservation, existence test, anti-bloat).

## End-of-turn sweep

**When to sweep:**

- **Always before the final report** — make it the last thing you do.
- **After every comment-touching edit during a long session** — don't accumulate noise across turns.
- **If you find yourself writing 3+ lines of prose for one decision** — stop, ask whether a one-liner with a code reference would do.

Before completing a turn that touched code or docs: cut duplicated tables and narration. After a doc slim, confirm runtime invariants (schema version, recipe catalog contract, index freshness semantics) and public-API surface still have a home ([`docs-governance`](../docs-governance/SKILL.md) slimming audit).
