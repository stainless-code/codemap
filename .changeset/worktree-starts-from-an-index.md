---
"@stainless-code/codemap": minor
---

**A new Git worktree starts from an index that exists.** The first command copies the index of another worktree and updates what differs. In a new worktree of n8n (36,000 files) on the same commit it takes 8 s instead of almost 3 minutes, on a laptop that was also doing other work.

- The result has the same rows as a full index, also when the worktrees differ in files, `package.json`, `tsconfig.json` or installed packages.
- Saved baselines and coverage stay in the worktree where they were recorded.
- One line on stderr names the index that was copied, or says why a new one was made: other settings, another version of codemap, an index that isn't complete, or too many changed files.
- A project that you copy or move together with `.codemap/` keeps its index. Before, codemap built it again from nothing.
- The base of a gate is ready sooner, also when a `package.json` or `tsconfig.json` changed since the base: 3.1 s instead of 4.3 s in typescript-eslint, 5 commits back.

The next command builds the index again by itself.
