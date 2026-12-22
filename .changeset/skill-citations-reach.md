---
"@stainless-code/codemap": patch
---

Reports written from codemap results now steer to citable surfaces where they start: the skill overview, the recipes topic, the audit topic and the `unimported-exports` recipe all name `codemap query --surface` and putting each finding's `[codemap:sig_...]` token in the report itself. The plain `codemap://symbols/{name}` address now answers over MCP as documented, beside the existing `?in=` form. Several documentation examples were corrected, including the `codemap audit` CI idiom, which now passes the `--base` it always needed and fails when the audit itself fails.
