---
"@stainless-code/codemap": patch
---

GitHub Action: pass every input through `env:` and build the codemap argv as a bash array. `params`, `baseline`, `state-dir`, and the other inputs now reach the CLI verbatim — spaces and shell metacharacters included — instead of being word-split or glob-expanded. The `command` escape hatch keeps its whitespace splitting and is never shell-evaluated.
