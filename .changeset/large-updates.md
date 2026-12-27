---
"@stainless-code/codemap": minor
---

**After a large `git pull`, an update is never much slower than a new index.** In n8n (36,000 files) an update after 1,000 changed files took over 8 minutes on a laptop, while a new index takes 3. Now it takes 1:40.

- Codemap makes a new index when the changed files hold a tenth of all bytes or more, and always updates fewer than 50 files. Before, it waited for a third of all files. The copy for a new worktree and the base of a gate follow the same rule.
- Deleting JSX elements no longer looks through all of them: 3,000 changed files in cal.com took 393 billion processor instructions, now 270.
- Counting commits per file takes 1 s instead of 15 s after 500 changed files in cal.com.
- A changed type reaches only the calls that go through it, not every file that imports from the same `index.ts`.

The next command builds the index again by itself.
