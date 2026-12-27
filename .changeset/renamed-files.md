---
"@stainless-code/codemap": patch
---

**Renaming a file no longer fails a gate with `scope: "introduced"`.** Findings that were in the file before stay old, committed or not, and also when a whole folder moves. A finding that is new in the renamed file still counts. Codemap takes the renames from Git, so a copy, or a file that changed too much to be called renamed, counts as new.

- **`codemap query --base`** shows the `base_value` of a renamed file too. Before, it was `null`.
- **`codemap changes`** treats a file that you renamed without `git add` like one that Git knows about. Before, it listed everything in it as moved.
