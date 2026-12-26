---
"@stainless-code/codemap": patch
---

**A server no longer answers from before an edit.** Over MCP and HTTP, `show`, `snippet`, `impact`, `trace`, `explore`, `node`, `changes` and `audit` could answer from the old index for up to a second after a file was changed, created or deleted, and didn't say so. Now an answer counts everything that was saved before the call.

- The first answer after an edit comes as soon as the index is updated, without waiting for more changes: about 0.45 s on excalidraw.
- While many files change, a call waits only for the changes from before it.
- On macOS a call without an edit before it takes 7 to 9 ms longer, and about 50 ms in total when calls follow each other directly, because the system reports changes with a delay.

What a server guarantees, and what it can't: see "Index lifecycle" in the docs.
