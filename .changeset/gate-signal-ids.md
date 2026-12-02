---
"@stainless-code/codemap": patch
---

Gate rows now carry `signal_id` and `evidence_hash`, the same values `codemap query --surface` gives for the same recipe or SQL, params, and row. Copy an id from `codemap gate --json` (or from SARIF `partialFingerprints`, annotations, or the markdown comment) and check it with `codemap verify` against a surface for that query. Make that surface before any file changes, or compare `evidence_hash` too. SARIF keeps its rule ids, levels, locations, and messages; annotations and markdown list each finding's id.
