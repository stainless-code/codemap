---
"@stainless-code/codemap": patch
---

On Windows, `codemap audit --base` and `codemap gate --base` no longer fail in Git Bash and GitHub Actions, and file churn is found when the project path uses a short name such as `RUNNER~1`.
