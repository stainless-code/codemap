---
"@stainless-code/codemap": minor
---

**`importers-of-file` answers without indexing the whole project first.** When there is no index yet, or with `--ephemeral`, Codemap looks through the import paths of your files and indexes only the files that import yours. On excalidraw that took 0.4 seconds instead of 2.8, on n8n 16 instead of 134. The rows are the same as with a full index. A later question that needs the whole project still indexes all of it.

**`affected` finds more tests when there is no index yet:** those that load the changed file only through `vi.importActual`, `jest.requireActual` or the original that Vitest hands to a mock, and those behind a stylesheet with `@import url(./x.css)` without quotes. With a full index they were always listed.
