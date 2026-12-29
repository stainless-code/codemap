---
"@stainless-code/codemap": minor
---

**`importers-of-file` answers without reading the whole project first.** When there is no index yet, or with `--ephemeral`, Codemap now looks for the files that import your file and reads only those. In excalidraw that took 0.4 seconds instead of 2.8, in n8n 12 instead of 92. The rows are the same. A later question that needs the whole project still reads all of it.

**`affected` no longer misses some tests when there is no index yet.** These are tests that load the changed file only through `vi.importActual`, `jest.requireActual`, or the original that Vitest hands to a mock. With a full index they were always listed.
