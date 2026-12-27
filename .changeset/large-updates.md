---
"@stainless-code/codemap": minor
---

**After a large `git pull`, codemap makes a new index when that is faster.** In n8n (38,000 files) an update after 3,000 changed files took 10 minutes on a laptop. Now the same command makes a new index, in less than 4.

- The measure is the size of the changed files: from 40 % of all bytes on, codemap makes a new index, in large projects sooner: from 25 % in cal.com and from 10 % in n8n. Fewer than 50 files are always updated. Before, it waited for a third of the number of files. The copy for a new worktree and the base of a gate follow the same rule.
- Updates that stay updates are faster too: 5 s instead of 8 s after 100 changed files in cal.com. Codemap no longer looks through all JSX elements for each deleted one, asks Git for the history in one go, and follows a changed type only to the calls that go through it.

The next command builds the index again by itself.
