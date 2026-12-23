---
"@stainless-code/codemap": patch
---

`fts5` and `clones` now do what you would expect:

- A changed setting in the config takes effect with the next command. Before, a query in a Git repository did not notice a change of `clones` until a file changed.
- `--with-fts` and `--with-clones` last until that setting changes in the config. Before, the next query threw away the full-text index, and the next update the copied-code index. To turn one off again, set `fts5: false` or `clones: { enabled: false }`, or remove that line if the config says so already.
- A server that was started before the change follows the index that a later command built, instead of building it back.
