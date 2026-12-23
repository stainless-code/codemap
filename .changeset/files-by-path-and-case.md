---
"@stainless-code/codemap": patch
---

- `codemap --files` takes absolute paths of files in the project. Before, it indexed nothing and said nothing. A path outside the project or a folder is now an error, and nothing is indexed.
- `codemap --files a.ts a.ts` indexes the file once instead of stopping with a database error.
- Files with an upper-case extension, such as `B.TS`, are in every index. Before, a full index left them out and an update added them. If your own `include` patterns are set, they are matched as written.
