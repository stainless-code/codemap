---
"@stainless-code/codemap": patch
---

The first query after a commit, pull or branch switch no longer reads the whole Git history for `file_churn`: only files that the new commits touched are counted again. A changed file name now counts as a commit to the new name in every run; before, a full index left it out. Files with accents in their names get their counts too.
