---
"@stainless-code/codemap": patch
---

17 database indexes that no command and hardly any recipe used are gone. The index file is smaller than in 0.12.0, by 8 % for codemap itself and 12 % for n8n, although it now stores almost twice as many calls. All tables, columns and results stay the same.

Your own SQL can get slower on a very big repository when it filters or groups the table `references` by `kind`. On vscode, counting the kinds takes 1.7 instead of 0.3 seconds, and listing the most used type names 6.7 instead of 0.3 seconds.
