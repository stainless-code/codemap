---
topic: citations
when: Read before you write a review, PR comment, or report from codemap results, so that readers can check each claim with one command.
---

## Citing findings

Cite a codemap finding when your review, PR comment, or proposal relies on it — an exported function without found callers, a deprecated caller, a boundary violation, a gate failure. Put the token next to the claim and copy the id whole from the surface. Do not cite routine lookups (where a symbol is defined, what imports a file) or facts visible in the diff, and never invent, shorten, uppercase, or hand-edit an id. Cite only rows you rely on.

Save the surface when you make the finding, then cite from that same surface file:

```bash
# 1. Save the surface with the query that found the rows.
codemap query --json --recipe unimported-exports --surface .codemap/surfaces/review.json

# 2. Write the row's signal_id next to the claim it supports.
id=$(jq -r '.rows[0].signal_id' .codemap/surfaces/review.json)
name=$(jq -r '.rows[0].row.name' .codemap/surfaces/review.json)
printf '`%s` is an unimported export [codemap:%s].\n' "$name" "$id" > review.md

# 3. Verify the document against that surface.
codemap verify --surface .codemap/surfaces/review.json --doc review.md
# One id directly: codemap verify --surface .codemap/surfaces/review.json --cite "$id"
```

A token is `[codemap:sig_…]` (the bare `sig_…` id scans too). `verify` reports each citation as `valid`, `stale`, or `unknown`:

- **`valid`** — the row is still returned and its evidence is unchanged. Ship the claim.
- **`stale`** — the code changed after the surface was saved. Make a new surface with the same query, read the changed row, then fix the claim and verify against the new surface, or drop it.
- **`unknown`** — the id is malformed, not in this surface, or the row is gone. Copy the whole id from a fresh surface, or drop the claim if the row no longer exists.

Exit codes: `0` every citation valid, `1` at least one `stale` or `unknown`, `2` usage or config error (bad flags, unreadable surface, params or index schema mismatch) — a `2` is not a pass. Add `--json` for the report.

**Over MCP:** call `decision_surface` with `{recipe, params?}` or `{sql}` when you make the finding — it returns the surface inline, so keep that response. Read each row's `signal_id`, cite it in your answer, then call `verify` with `{surface, cite: ["sig_…"]}` or `{surface, text: "<answer text>"}`. `verify` returns the same `valid` / `stale` / `unknown` statuses as results; make a new surface and verify that one for `stale` / `unknown`.

**Why the same surface file:** `signal_id` leaves out line and column positions, `row_limit` and `group_limit`, so editing or moving code keeps the id while `evidence_hash` changes. A surface built after an edit records the new hash and reports the old finding `valid`. Save the surface with the finding and verify against that same file. For a gate row, make the surface with the gate run, with `row_limit=-1` or `group_limit=-1` when the recipe has one and the gate doesn't set it, and check that the gate row's `evidence_hash` is in it.
