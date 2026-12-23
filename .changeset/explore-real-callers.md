---
"@stainless-code/codemap": patch
---

`codemap explore` and `codemap node` (also over MCP and HTTP) now list the same callers and callees as `codemap impact`. Before, they matched by name only: for `isUndefined` in nest, 74 callers are left of 735 rows.

- The answer has a real size limit, and `budget_chars` (`--budget-chars`) now sets it for the whole answer, not just for the source. Without it the limit is 45,000, 30,000 or 18,000 characters, depending on the size of the project. `node handler` in cal.com goes from 1.3 MB to 18 KB.
- When something is cut, `truncation.message` says how much, for example "80 of 598 callers and callees". `node` can now be cut without source too.
- Rows use the names of `impact`: `edge` is `called_by`, `calls`, `created_by` or `creates`, no longer `caller`, `callee` or `indirect`. The column `via` is gone. In `explore`, `symbol` says which name a row belongs to.
- Neighbouring files are listed as files (`depends_on`, `depended_on_by`), at most 20 per direction, no longer as every name that they export.
- `explore --depth 0` walks without a limit, as in `impact`.
- The recipe `symbol-neighborhood` is gone. Use `impact` for callers and callees, or `node` to get them with definitions and source.
