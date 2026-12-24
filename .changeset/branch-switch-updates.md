---
"@stainless-code/codemap": patch
---

Switching branches updates the index instead of rebuilding it. Going back to an earlier commit, or to a branch beside the current one, now only re-indexes the files that differ: 0.3 s instead of 1.1 s in a project of 5,000 files. When many files differ (at least 50, and more than a third of the project), codemap rebuilds the index, because that is faster; a big `git pull` is up to 1.7 times as fast as before.

Small updates do less work: they no longer start workers for a handful of files, which saves almost a third of the processor work and a fifth of the memory for 20 changed files.

In the MCP and HTTP servers, answers about the change history now count a commit that was made just before; they could show the old numbers.
