---
"@stainless-code/codemap": patch
---

The first index and every full rebuild are faster, and most projects need less memory for them. codemap now stores the parsed files while it parses the next ones, and it reads the Git history at the same time. cal.com takes 7.7 seconds instead of 12.3 and 1.3 GB of memory instead of 2.1, and excalidraw 2.7 seconds instead of 3.1. n8n takes 99 seconds instead of 121, with 4.5 GB instead of 4.2.
