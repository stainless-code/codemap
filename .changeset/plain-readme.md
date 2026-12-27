---
"@stainless-code/codemap": patch
---

**The README no longer says that Codemap saves tokens or tool calls,** because our own trials with agents didn't show it. For the same reason, the skill, the rule and the website say what Codemap answers, and not that agents do better with it. `codemap agents status` calls the skill in your project out of date after the update: run `codemap agents install` again. Its example for gates now has `--base origin/main`, which the gates of `codemap gate --init --write` need.
