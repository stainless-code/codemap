---
"@stainless-code/codemap": patch
---

The background git hook now puts the project's own `node_modules/.bin` first on `PATH`, so it also finds codemap when codemap is only a dev dependency; a missing codemap still never blocks a commit. Re-running `agents init --git-hooks` refreshes blocks installed by older versions, and removal recognises both forms.
