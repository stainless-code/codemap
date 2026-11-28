---
"@stainless-code/codemap": minor
---

Run configured gates in GitHub Actions with `mode: gate`. The Action compares against the pull request base, uploads SARIF to Code Scanning, and fails on error-level violations. Set `fail-on: warning` to also block merges on warnings.
