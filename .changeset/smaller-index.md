---
"@stainless-code/codemap": patch
---

17 database indexes that no command and hardly any recipe used are gone. The index file is 9 to 14 % smaller than in 0.12.0 in six of seven projects that we measured (vscode: 5.6 instead of 6.5 GB), although it now stores up to 1.9 times as many calls. All tables, columns and results stay the same.

Your own SQL can get slower on a very big repository when it filters or groups the table `references` by `kind`. On vscode, counting the kinds takes 1.7 instead of 0.3 seconds, and listing the most used type names 6.7 instead of 0.3 seconds.
