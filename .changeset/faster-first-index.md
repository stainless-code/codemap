---
"@stainless-code/codemap": patch
---

The first index and every full rebuild are faster and need less memory. codemap now stores the parsed files while it parses the next ones, and it reads the Git history at the same time. cal.com takes 7.7 seconds instead of 12.3 and 1.3 GB of memory instead of 2.1, and excalidraw 2.7 seconds instead of 3.1.
