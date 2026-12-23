---
"@stainless-code/codemap": patch
---

The index file is about a fifth smaller, and a full index takes less time: 7 to 8 % on three repositories, 14 to 21 % on vscode. There the file shrinks from 6.3 to 4.9 GB. 17 database indexes that no command and hardly any recipe used are gone. All tables, columns and results stay the same.

Your own SQL can get slower on a very big repository when it filters or groups the table `references` by `kind`. On vscode, counting the kinds takes 1.7 instead of 0.3 seconds, and listing the most used type names 6.7 instead of 0.3 seconds.
