---
anchor: global
category: Duplication, size & code shape
params:
  - name: row_limit
    type: number
    required: false
    default: 20
    description: Maximum rows to return (default 20; -1 for all)
actions:
  - type: inspect-file-size
    description: "Code files by line count, highest first."
---

Code files ranked by line count, highest first, up to `row_limit` (default 20).

Code means TypeScript, JavaScript, CSS and shell files. Docs, JSON, YAML, text files and Yarn's `.yarn/` folder are left out.

```bash
codemap query --recipe files-largest
codemap query --recipe files-largest --params row_limit=100
```
