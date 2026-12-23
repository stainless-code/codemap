---
"@stainless-code/codemap": patch
---

Bundled tool files and minified code are no longer indexed: `.yarn/releases/`, `.pnp.*`, `*.min.js`, `*.min.css`, and JS or CSS files with very long lines. In a repository that commits Yarn, they filled most of the complexity and copied-code lists. An existing index loses them with the next run. To index them again, set `skipBundledFiles: false` in the config.
