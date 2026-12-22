---
"@stainless-code/codemap": patch
---

Try Codemap on any project without installing it or writing a file: `npx @stainless-code/codemap query --ephemeral --recipe find-symbol-definitions --params name=foo`. With `--ephemeral`, the common name lookups (`find-symbol-definitions`, `find-references`, `find-call-sites`, and others), `affected-tests`, and `stale-imports` with `in_file` now index only the files they need, in memory, and say how many. Other queries say that they need the full index, and build it in memory.
