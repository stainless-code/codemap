---
"@stainless-code/codemap": patch
---

`show`, `snippet`, `impact`, `trace`, `explore`, `node`, `context`, `file`, `symbols` and the `codemap://files` and `codemap://symbols` resources no longer answer from an outdated index. After an edit, a new, a deleted or a renamed file they update the index first, like `query`, on the command line, over MCP and over HTTP. With `autoIndex: false` they still answer from the index as it is, and now say when it is outdated. If another codemap process is building the index, they wait for it, like `query`.

On the command line the check costs time, because Git has to look at every folder. In cal.com (7,700 files) `show` takes 0.15 seconds instead of 0.08, in n8n (36,000 files) 0.3 to 0.45 instead of 0.1. A server that watches the project (`codemap mcp`, `codemap serve`) answers its own requests without it.

A first `show` or `snippet` by exact name no longer builds the whole index. It reads only the files that mention the name, which takes seconds instead of minutes on a very large repository.
