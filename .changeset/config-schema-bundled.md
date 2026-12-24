---
"@stainless-code/codemap": patch
---

A project with a Codemap config file now starts faster. Checking the config used to load zod from many small files in `node_modules`; the schema's zod is now bundled into the build, so there is one file to read instead. On a 300-file project with the built package, `show` with an empty `config.json` drops from 91 ms to 75 ms under Node and from 49 ms to 42 ms under Bun (median of alternating runs); a `.ts` config drops by about the same amount. Without a config file nothing changes. The package grows by about 60 KB compressed. Config checking, error messages and the public types are unchanged. Zod's MIT licence now ships in the package (`dist/third-party-licenses/zod.txt`, written by the build).
