---
"@stainless-code/codemap": patch
---

`codemap agents init` changes only its own section in `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` and the Copilot instructions. Before, a second run moved your text above the section and removed blank lines, and a file that already described codemap was replaced as a whole. Files that are not UTF-8 are left alone. With `--force`, copied rule files without codemap's marker, written by very old versions, are no longer replaced: delete them and run init again.
