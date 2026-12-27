---
"@stainless-code/codemap": patch
---

`codemap pr-comment -` waits for its input. When the command before the pipe took longer than its own start, it ended with "stdin isn't valid JSON". The same could happen to `codemap apply --rows -` in a project that pins another version.
