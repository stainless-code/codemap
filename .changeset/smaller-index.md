---
"@stainless-code/codemap": patch
---

17 database indexes that no command and hardly any recipe used are gone. This makes room for what the index now knows in addition, such as a row for every call: the file is 8 % smaller than with 0.12.0 on codemap itself and 12 % smaller on n8n, and a first index takes about as long as before. All tables, columns and results stay the same.

Your own SQL can get slower on a very big repository when it filters or groups the table `references` by `kind`. On vscode, counting the kinds takes 1.7 instead of 0.3 seconds, and listing the most used type names 6.7 instead of 0.3 seconds.
