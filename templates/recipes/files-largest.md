---
anchor: global
category: Code shape
measure:
  column: line_count
  things: code files
  path: file_path
params:
  - name: row_limit
    type: number
    required: false
    default: 20
    no_limit: -1
    description: Maximum rows to return (default 20; -1 for all)
actions:
  - type: review-file-size
    description: "The file has `line_count` lines. The recipe `large-functions` lists its long functions (`path_prefix`)."
---

Code files by line count, longest first; top 20 by default.

Code means TypeScript, JavaScript, Vue, Python, Go, CSS and shell files. `size` is in bytes. Docs, JSON, YAML, text files and Yarn's `.yarn/` folder are left out.

`--position` adds where `line_count` stands among all code files in the project, tests apart from other code; `--base <ref>` adds what it was before your change. `codemap skill recipes` defines the columns.

```bash
codemap query --recipe files-largest --position --base main
```
