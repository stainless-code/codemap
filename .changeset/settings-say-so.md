---
"@stainless-code/codemap": patch
---

Settings that cannot work now say so instead of silently changing the answer. An `include` pattern that ends with `/` or names an existing folder means everything in that folder; patterns that match no file print one sentence naming them, and gate and `--ci` answers fail instead of passing on an empty index. A `tsconfigPath` that does not exist, is a folder, or is not readable as a tsconfig, a `.ts` config without a default export, and two boundaries or two gates with the same name are config errors naming the setting. A `churn.file` that cannot be loaded warns once per run naming the file and what is used instead, an unknown `churn.since` ref says the ref was not found, and with automatic indexing off, `query` warns when the index is behind the last commit (uncommitted edits are not mentioned).

The GitHub Action only passes `changed-since` in recipe mode without a raw `command:` and warns in every other case; comment lines in `params` are skipped.

Bare `codemap` in a folder it cannot write to prints its sentence without a stack trace, `--root` with a missing folder says so, `pr-comment` names the expected input shape, `--files` names each missing project path, and Mermaid/diff formats say when rows carry no edges or edits.
