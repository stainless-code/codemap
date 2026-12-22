---
"@stainless-code/codemap": patch
---

`codemap agents init --mcp` and the GitHub Action now use the local copy only when `@stainless-code/codemap` is installed, even if `package.json` does not list it. If it is listed but not installed, they run that version when it is a full `x.y.z` or pre-release, optionally with `^` or `~`, and `@latest` otherwise. A package named just `codemap` no longer counts.
