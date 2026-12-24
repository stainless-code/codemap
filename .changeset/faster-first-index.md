---
"@stainless-code/codemap": patch
---

The first index and every full rebuild are faster, and need less memory in five of the seven projects we measured. codemap now stores the parsed files while it parses the next ones, and it reads the Git history at the same time. A first index of cal.com takes 6.6 seconds instead of 10.1 and 1.3 GB of memory instead of 2.1, one of excalidraw 2.7 seconds instead of 3.0, and one of vscode 105 instead of 136. n8n takes 81 seconds instead of 86 and needs 4.4 GB instead of 4.1, and typescript-eslint needs up to 10 % more memory, too. In small projects codemap uses 7 to 19 % more CPU time for it, because more of the work runs at the same time.
