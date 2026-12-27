---
"@stainless-code/codemap": minor
---

**The recipes for call sites and uses take `path_prefix` and `row_limit`.** `find-call-sites` and `find-symbol-references` show the first 200 rows, and a message says how many there are. `callee=get` returned 9.2 million characters in n8n.

```bash
codemap query --recipe find-call-sites --params callee=get,path_prefix=src/api/
codemap query --recipe find-call-sites --params callee=get,row_limit=-1
```

- `find-call-sites` is faster, because it compares each called name once instead of every call.
- **`rename-preview` says why it lists nothing**, or why `codemap rename` would refuse, for example because the name is a class member. Before, the answer was only `[]`.
- The text that the MCP server sends at the start names `find-symbol-references` for all uses of a symbol. All recipes that it names take `row_limit`.
- A decision surface saved from one of the two recipes has to be made again.
