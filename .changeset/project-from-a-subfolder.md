---
"@stainless-code/codemap": minor
---

**From a subfolder, codemap uses the project around it.** It took the current folder as the project, so in `packages/x` it built a second index there and answered from that: callers in other folders were missing, and functions they use were listed as unused.

- The project is the nearest folder upwards with a config in `.codemap/`, else the topmost one with an index, up to the root of the Git repository. If there is none, it is the root of the repository. When Git tracks nothing in the current folder, or there is no Git, it is the current folder, as before.
- When the project is a folder above, one line on stderr names it. `--root .` takes the current folder instead. `--root` and `CODEMAP_ROOT` win, as before.
- Paths you type are read from the current folder, as with Git: `codemap file two.ts` in `packages/x` means `packages/x/two.ts`. A path copied from an answer works too. If both exist, the one from the current folder wins. In `codemap affected --stdin` the one of the project wins, because `git diff --name-only` prints paths from the root.
- Over MCP and HTTP, paths count from the project. The start text of the MCP server says so when it was started in a subfolder.
- `codemap agents install` in a subfolder writes to the project, not into the subfolder.
- `createCodemap()` without `root` finds the project in the same way.

An index left behind in a subfolder is no longer used when a folder above has one, and can be deleted. To keep a package a project of its own, give it a config, for example `.codemap/config.json` with `{}`.
