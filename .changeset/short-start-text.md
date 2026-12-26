---
"@stainless-code/codemap": minor
---

Your agent gets the whole start text of the MCP server. Before, it had 27,000 characters, and Claude Code cut it after the first 4,096, before the part that says which question goes to which tool.

- The start text has at most 2,000 characters now: what Codemap is good for, which question goes to which tool, the rules against wrong answers, and how to read more. It no longer has a map of your project; the tool `context` has it.
- **The resource `codemap://recipes` is a short list** with the id, one sentence and the parameters of each recipe: 13,000 characters instead of 215,000. `codemap://recipes/<id>` has everything about one recipe, SQL included. If you read the long form over MCP or HTTP, read the recipes one by one, or use `codemap recipes --json`, which hasn't changed.
- The descriptions of `changes`, `gate` and `verify` say how to read a zero, how to cite a gate finding, and what to do with an outdated citation.
