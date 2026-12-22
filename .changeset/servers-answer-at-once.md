---
"@stainless-code/codemap": patch
---

`codemap mcp` and `codemap serve` now answer at once, also while the first index is being built. The tool list, `/health` and other requests that need no index no longer wait for it. A call that needs the index waits up to 20 seconds, then says that the index is being built and how far it is (HTTP: status 503 with `Retry-After`). Both servers also exit at once when the client leaves or you stop them, instead of up to 40 seconds later on large projects. `codemap serve` keeps its file watcher open between requests: closing it after 5 idle seconds could block every request, also for up to 40 seconds.

A full rebuild no longer exposes a half-built index. Until the new one is complete, commands and servers read the previous index or wait, and an interrupted rebuild leaves the previous index as it was. A rebuild now needs free disk space of about the size of `.codemap/index.db`.

`show`, `snippet`, `node`, `trace`, `explore`, `impact`, `affected`, `context`, `validate`, `gate`, `file`, `symbols` and `schema` no longer answer from an index that another codemap version wrote or that was never finished. They build the index first, as `query` does. With automatic indexing off, they ask you to run `codemap --full`, and a server no longer builds the index by itself.
