---
"@stainless-code/codemap": minor
---

**Source files in folders called `build`, `dist` or `vendor` are in the index when Git tracks them.** Before, Codemap left out these folders by name, so in n8n it didn't know the 12 files in `packages/modules/apps/backend/src/build/`, and in vscode it knew nothing in `build/`.

- The list of names still counts for untracked files and for projects without Git. A new file in such a folder is indexed after `git add`, also by a running server.
- `node_modules` stays out in any case, and so does minified code.
- `excludeDirNames` in your config leaves out tracked files too, as before. **If you commit a build that isn't minified,** such as the `dist/index.js` of a GitHub Action, set it: `"excludeDirNames": ["node_modules", ".git", "dist"]`.
- Gates can count more rows, because more files are in the index.

The next command builds the index again by itself.
