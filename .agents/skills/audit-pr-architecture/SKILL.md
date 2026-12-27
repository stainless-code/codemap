---
name: audit-pr-architecture
description: Audit a PR's structural choices against architecture-priming, the repo's own architecture.md, and any nested boundary configs. Use when the user says "audit this PR's architecture", "check the boundaries", "is this PR clean structurally", "post-merge review of #N", "do a structural review", "what's the boundary impact of this PR", or asks to fact-check the lift / extract / share decisions on a refactor PR. Output is an audit doc at `docs/audits/<YYYY-MM-DD>-<topic>.md` (or — until the first audit lands — a `docs/audits/.gitkeep` + the new file). NEVER edit source while running this — produce a findings doc + a per-finding plan first.
---

# Audit a PR's architecture

Mid-flight or post-merge structural review of a PR against the repo's own architecture and boundary conventions. Sister skill to [`pr-comment-fact-check`](../pr-comment-fact-check/SKILL.md) (reviewer-comment-driven triage).

This skill exists because:

- Lightweight STOP signals (new top-level src/ folder, new shared util with 3+ consumers, folder past ~15 files without `index.ts`, files moved across module boundaries) miss **content-driven** smells (twin wrappers, incomplete lifts, dead leftovers from a move) that show up only after the PR has been opened.
- The audit recipe (codemap reindex → boundary queries → dead-code / complexity recipes → cross-check rules → write findings) is reusable but lived nowhere before this skill — every audit was rebuilding it from scratch.

## When to fire

User intent (any of these phrases is enough):

- "audit this PR's architecture" / "structural review of #N"
- "check the boundaries on this branch"
- "is this PR clean / does this respect the boundaries"
- "post-merge architecture audit"
- "what did the lift miss"
- "fact-check the structural choices on this refactor"

Also fire **proactively** when:

- A PR moves ≥5 files between top-level `src/` modules (e.g. `src/cli/` → `src/application/`, or any sibling-folder migration).
- A PR introduces a new `src/<X>/` subfolder.
- A PR closes a structural STOP signal (so the closure is recorded with evidence).

## The 6-step recipe

### 1. Reindex codemap and identify the diff scope

```bash
bun src/index.ts   # or: codemap (from outside the repo)
git diff --name-status origin/main...HEAD
```

Note: the affected source modules (re-derive the live set from `docs/architecture.md` § Layering — today's layers include `src/cli/`, `src/application/`, `src/adapters/`, `src/db.ts`, plus runtime / config / parser modules), the PR's intent commit (the lift / extract / share), and the surrounding subtrees.

### 2. Derive the boundary-leak SQL kit from the repo's own architecture

Don't ship a fixed kit — **derive the queries from `docs/architecture.md`** (the canonical source of layering and module boundaries) and any prior audits in `docs/audits/`. Codemap's own architecture defines its layering; any new audit reads that layering and writes queries to verify it.

For each one-directional edge the architecture declares, the query template is the same:

```bash
bunx codemap query --json "
SELECT DISTINCT from_path, to_path
FROM dependencies
WHERE from_path LIKE '<from-glob>'
  AND to_path LIKE '<to-glob>'
"
```

For each pair of sibling subtrees the architecture declares mutually-isolated, the template is symmetric:

```bash
bunx codemap query --json "
SELECT DISTINCT from_path, to_path
FROM dependencies
WHERE
  (from_path LIKE '<a-glob>' AND to_path LIKE '<b-glob>')
  OR (from_path LIKE '<b-glob>' AND to_path LIKE '<a-glob>')
"
```

For each per-folder public-surface (a folder whose internals must be reached only via its barrel / `index.ts`), the template is:

```bash
bunx codemap query --json "
SELECT DISTINCT i.source FROM imports i
WHERE i.file_path LIKE 'src/%'
  AND i.source LIKE '<surface>/<internal>/%'
  AND i.file_path NOT LIKE '<surface>/%'
"
```

Each query should return `[]`. Non-empty = **boundary regression**, primary finding for the audit doc.

**Pin the kit in the audit doc verbatim.** Once derived for codemap, paste the queries (with concrete globs, not placeholders) into the audit doc's § Boundary verification so the next reviewer can re-run them as a kit. Each subsequent audit can cite the prior audit's § Boundary verification instead of re-deriving.

#### Shape examples (don't depend on specific audit filenames)

Read [`docs/architecture.md` § Layering](../../../docs/architecture.md#layering) and derive forbidden-edge queries from the layers it actually declares (today: `cli/`, `api.ts`, `application/`, `adapters/`, plus runtime / config / db modules — re-check before deriving since the table evolves). Each one-directional layering relationship maps to one forbidden-edge query; each pair of mutually-isolated subtrees maps to one symmetric query. **Hypothetical illustrations** (not constraints declared by `architecture.md`): `adapters/ ↛ cli/`, `db.ts ↛ application/`. Re-derive from the live layering table — don't paste these examples in.

For a re-runnable kit, find the most recent open or recently-closed audit under `docs/audits/` and copy its § Boundary verification block. **Don't cite a specific audit file by name from this skill** — audits are mortal under [`docs-lifecycle-sweep`](../docs-lifecycle-sweep/SKILL.md), and naming one couples this skill's durability to its lifecycle.

### 3. Run codemap's structural-smell recipes

Use codemap's own queries — same substrate for boundary checks, dead code, complexity, and unimported-export bloat:

```bash
bun src/index.ts changes --base origin/main --json   # what this branch changes
bun src/index.ts query --json --recipe exported-functions-without-callers
bun src/index.ts query --json --recipe unimported-exports
bun src/index.ts query --json --recipe duplicates
# complex + undertested: without ingested coverage the values are estimates
bun src/index.ts query --json --recipe symbols-by-crap-score --params min_crap=0,min_complexity=10,max_coverage=50
```

Apply these verdicts to results:

| Signal                                                                                   | Verdict                                                  |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Function size ≥60 LoC (`line_end - line_start` on `symbols`) in a wrapper / orchestrator | **Wrapper doing orchestration**, not adapter wiring.     |
| `unimported-exports` row added by the PR                                                 | **Public-surface bloat** — drop the `export`.            |
| `exported-functions-without-callers` row co-located with files moved during the PR       | **Dead leftover from the move** — delete.                |
| `symbols-by-crap-score` row (params above) added by the PR                               | **Untested orchestration** — split or test before merge. |
| Unused dependency in `package.json`                                                      | Out of scope for this audit unless the PR added it.      |

Duplication / structural-clone detection ships via `symbols.body_hash` and the `duplicates` recipe — see [glossary § body_hash](../../../docs/glossary.md#symbolsbody_hash--structural-duplicate-bodies). For diff review, eyeball clones or use ad-hoc text grep.

### 4. Cross-check structural STOP signals

Walk a STOP-signal table appropriate to codemap. The default set:

| Signal                                                                                              | Verdict                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Adding a new top-level `src/<X>/` folder**                                                        | Did the PR confirm the folder has a planned public surface (an `index.ts` barrel re-exporting only the consumed bits) and isn't a horizontal `services/` + `utils/` + `types/` split? If not, propose a fix.                            |
| **Cross-module import that crosses a layer** (e.g. `src/adapters/` importing from `src/cli/`)       | Per `docs/architecture.md` § Layering — usually a regression. Query is the §-2 forbidden-edge SQL.                                                                                                                                      |
| **New shared utility under `src/utils/`** projected to have **3+ consumers**                        | Shared modules are the most expensive-to-move once adopted. Propose 2–3 alternative interfaces in the findings doc; don't just accept the one shipped.                                                                                  |
| **A folder grows past ~15 files** without an `index.ts` public surface                              | Either splitting or a barrel. Document which the PR took, or flag if it took neither.                                                                                                                                                   |
| **Moving files across module boundaries** (e.g. into or out of `src/adapters/`, `src/application/`) | The "frame the problem space" step exists for this — what's the new owner, what's the contract, who else needs to know. If the PR moved files without that framing, propose a one-paragraph rationale lift into `docs/architecture.md`. |

For each signal: did this PR trigger it? If yes, did the PR address it correctly? If a signal was triggered and missed, that's a finding.

### 5. Cross-check `docs/architecture.md`

- Does the PR introduce a pattern not described there? (e.g. a new adapter shape, a new query convention, a new schema column) → **Documentation lag finding** — propose the lift into `architecture.md` per [`docs/README.md` Rule 2](../../../docs/README.md) ("when something ships, lift the description into its canonical home").
- Does the PR contradict an existing pattern? → **Pattern-drift finding** — propose a fix or an explicit `architecture.md` update saying "this pattern is being phased out."
- Does the PR change something `glossary.md` already names? → **Glossary update** finding ([`docs/README.md` Rule 9](../../../docs/README.md)).

### 6. Write the audit doc

Per [`docs-governance` § Closing an audit substrate variant](../docs-governance/LIFECYCLE.md#closing-an-audit):

- **Tier B (codemap's only active tier)** — `docs/audits/<YYYY-MM-DD>-<topic>.md` for dated targeted audits OR `docs/audits/<topic>.md` for ongoing topic audits. Topic is short kebab-case. See [`docs-governance` § 3 Naming conventions](../docs-governance/LIFECYCLE.md#3-naming-conventions).

If `docs/audits/` doesn't exist yet (codemap hasn't shipped its first audit at the time of writing), create it with a `.gitkeep` alongside the new audit file.

Doc shape — mirror the most recent audit under `docs/audits/` (or — if this is the first — use the canonical form below). Don't hardcode a specific audit filename here for the same durability reason as § 2: those files are mortal under [`docs-lifecycle-sweep`](../docs-lifecycle-sweep/SKILL.md).

```md
# <Title> — <YYYY-MM-DD>

**Status:** Open — pending PR #N follow-ups (or: Closed, all N findings shipped on the same branch).
**Scope:** <one paragraph: what diff, what HEAD, what subtree(s)>.
**Method:** <`codemap changes` + structural-smell recipes + cross-check; cite which queries>.

This audit follows [docs/README.md Rule 6](../../../docs/README.md) (no inventory counts in evergreen prose) and [docs/README.md Rule 7](../../../docs/README.md) (no line-number references). All numbers below are flagged "at audit time."

---

## TL;DR

<2–4 sentences: verdict + headline finding count>.

## Architecture STOP signals — <none triggered | N triggered>

| Signal | This PR |
| ------ | ------- |
| ...    | ...     |

## Boundary verification (re-run of <prior audit / template>)

<Inline the SQL block + paste the result. Re-runnable.>

## Findings

### 1. <Title> — <category: dead code / incomplete lift / pattern drift / boundary regression / doc lag>

**What:** <evidence + which file + which query surfaced it>.

**Why it matters:** <one paragraph linking back to the rule / pattern violated>.

**Recommendation:** <preferred + alternative (e.g. "defer with roadmap entry")>.

### 2. ...

---

## Plan

1. <action> — <commit message hint>
2. ...

---

## Verification recipe

<re-runnable bash block: codemap reindex + boundary queries + structural-smell recipes + typecheck/lint/test>.
```

## Closing this audit

Once findings are shipped (or deferred to `roadmap.md`):

1. **Update Status header** (only if the file stays): `Status: Closed (YYYY-MM-DD) — N findings shipped; M deferred to roadmap.md § <section>.` Prefer the closure PR as the durable anchor — not a growing commit-hash list in the doc body.
2. **If the audit file is deleted**, cite the shipping PR in the closure PR description — do not add tombstone rows or deleted-path recovery instructions in living docs (see [`docs/README.md` § Closing audits](../../../docs/README.md#closing-audits)).
3. **Apply [`docs-governance`](../docs-governance/SKILL.md) § Closing an audit re-derivable test.** If the audit has no source-cites, no unique policy, no rejected-alternatives rationale → digest deferred items into `roadmap.md`, then **delete the audit file** (no tombstones). Otherwise slim to cited sections only — not full findings prose.
4. **Run [`docs-lifecycle-sweep`](../docs-lifecycle-sweep/SKILL.md)** only when closure leaves other files in `docs/audits/` or `docs/research/` that fail the existence test — not as a mandatory post-step on every closure.

## Anti-patterns

- ❌ **Editing source files during the audit.** Audit produces a findings doc + plan; execution is a separate decision. Mixing the two means findings can't be reviewed before shipping fixes.
- ❌ **Hardcoding inventory counts in the audit prose.** Per [`docs-governance`](../docs-governance/SKILL.md), counts go stale on the next material PR. Reference qualitatively ("the wrappers were 80% identical at audit time") + cite the re-runnable command.
- ❌ **Duplicating boundary queries across audits.** The forbidden-edge classes are templated above — link to this skill's § 2 instead of re-pasting the same SQL block.
- ❌ **Skipping the structural STOP-signal cross-check** because "the PR didn't trigger STOP signals at author time." It might have triggered them and the author moved past them; the audit's job is to verify, not assume.
- ❌ **Closing an audit without re-running the verification recipe** on the post-fix HEAD. Findings stay "Open" until the recipe shows them resolved.

## Reference

- [`docs-governance`](../docs-governance/SKILL.md) — audit substrate (Tier B), closing prescriptions.
- [`docs-lifecycle-sweep`](../docs-lifecycle-sweep/SKILL.md) — operationalises docs-governance lifecycle on demand.
- [`codemap`](../codemap/SKILL.md) — query patterns; the boundary-leak kit lives in § 2 here.
- [`docs/architecture.md`](../../../docs/architecture.md) — the canonical source of codemap's layering; every audit derives its boundary kit from this file.
