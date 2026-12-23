---
"@stainless-code/codemap": patch
---

`codemap agents init` no longer installs Git hooks, and `--git-hooks` and `--no-git-hooks` are gone: queries update an outdated index themselves (unless `autoIndex` is `false`). To remove installed hooks, delete the lines from `# CODEMAP_HOOK_BEGIN` to `# CODEMAP_HOOK_END` in `post-commit`, `post-merge` and `post-checkout` (in the folder `git rev-parse --git-path hooks` prints, or in `.husky/` with Husky).
