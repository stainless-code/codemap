---
name: codemap
description: Answers questions about the structure of this code base from an index, without searching file by file. Use it to find where something is defined, who imports, calls or uses it, what a change touches, which tests cover it, or to list components, hooks, CSS variables, import cycles, copied code and exports nobody imports.
---

# Codemap

Codemap keeps an index of this project: symbols, imports, exports, calls, references, components and CSS. One command answers what would take many searches, and the answer names the file and the line.

## Start here

1. Run `codemap skill`. It lists the topics, each with the question it is for.
2. Run `codemap skill <topic>` for the one that fits, then ask your question the way it shows.

The text comes from the installed Codemap, so it matches the commands you have.

If the shell doesn't know `codemap`, run it as `npx @stainless-code/codemap`, `pnpm exec codemap`, `yarn codemap` or `bunx @stainless-code/codemap`, whichever fits the project.

## When to use something else

- For the lines that contain a text, your own search is as good. Use `codemap search '<text>'` when you need the function around the hit next, for example for `codemap impact`.
- Read the file before you change it.
- An answer can say that something was not looked at. That is not the same as "there is none".
