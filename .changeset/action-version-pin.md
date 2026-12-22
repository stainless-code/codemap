---
"@stainless-code/codemap": patch
---

The GitHub Action now honours the project version pin: `version` input wins, then `<state-dir>/version` (respecting `working-directory` and `state-dir`), then installed/declared/latest. The step log says which source won and why, invalid pins fail with the file name and value, and the Action sets `CODEMAP_PIN_RESOLVED=1` so the started codemap does not download the pinned archive again or switch back after a different `version` input. Pinned-version cache entries are now separated by OS and CPU (`~/.cache/codemap/versions/<os>-<arch>/<version>`); the launcher documents the cache location without pruning old versions. Download failures show `err.cause`, and proxy download failures name the proxy setting, explain `NODE_USE_ENV_PROXY=1` on Node 22.21+/standalone Node 24, and point to npm or extracting the release archive into the cache directory.
