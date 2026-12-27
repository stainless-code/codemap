---
"@stainless-code/codemap": patch
---

**Agents cite their findings in reports more often.** The `SKILL.md` that `codemap agents init` writes now says how, with the two commands (`codemap query --surface` and `codemap verify`). In a trial with a small model and a task that doesn't mention citations, 10 of 10 reports on deprecated code had valid citations, before 0 of 5. In projects that are set up already, run `codemap agents init --force` to get the new text.
