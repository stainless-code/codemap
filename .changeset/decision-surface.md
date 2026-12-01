---
"@stainless-code/codemap": patch
---

Add `codemap query --surface <file>`, which writes a decision surface: a versioned JSON artifact listing each result row with a stable `signal_id`, an `evidence_hash`, its `row_key`, the recipe, the normalised params, the parameter order the SQL's placeholders bound in, the cited files and the index revision. Ids and hashes are reproducible — re-running on an unchanged index rewrites identical bytes, and line shifts keep ids stable while editing cited content changes the evidence hash. Stdout is unchanged.
