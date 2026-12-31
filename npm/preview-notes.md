**A preview of codemap in Rust.** The same commands, recipes and MCP tools, as one program for your system. It's there to be tried: `npm install @stainless-code/codemap` still gives you 0.18.1.

```bash
npm install --save-dev @stainless-code/codemap@next   # in a project, also with pnpm, Yarn or Bun
npm install --global @stainless-code/codemap@next     # for the whole machine
```

Without Node: take the archive for your system below, or run the installer with `CODEMAP_VERSION` set to the version of this preview.

**Before you start**

- **Stop servers of older versions:** editors, `codemap mcp`, `codemap serve` and `codemap watch`. They write to the same index.
- **Change `.codemap/version` if your project has one.** As long as it names an older version, codemap starts that one. Before you pin the preview, everybody has to install it: 0.18.1 can't start it and says `archive does not contain lib/runtime/node`.
- **The first question builds the index anew,** once. Saved baselines and coverage stay.

**What is new**

- **The program itself needs no Node** and starts at once. From npm, a small launcher in Node starts it. The first index takes about half the time, in very large projects less.
- **If nothing has changed, the next command answers at once.** It only looks whether your files are as they were, and doesn't ask Git. On macOS and Linux; on Windows it looks as before.
- **`codemap move`** gives a file, a folder or a single function a new place and corrects the imports: `codemap move src/a.ts#parsePrice src/price.ts`. If the code would break or mean something else there, it says why and changes nothing.
- **`codemap affected`** finds the tests for a changed lock file, and those that need a file without importing it. For a changed file in a language that it doesn't read, it says that it can't know.
- **Imports that depend on a condition** in a `package.json`, such as `browser`, count for each of their files: `affected` finds the tests, and `impact` names the import and its condition.
- **Lists of unused code leave out what something may still use,** and the first line says how much that is. **They can still be wrong, so read a row before you delete.** A wrong one is what we most like to hear about.

**What is different**

- **`createCodemap()` is gone.** Start `codemap` with `--json` instead. The package has the types of the answers.
- **`in_file` and `--in-file` mean one file or one folder.** Write the whole name: `src/multi` no longer finds `src/multi.ts`.
- **`sarif`, `annotations` and `codeclimate` name files from the top of the repository.**
- **Some columns have other names,** for scripts and gates that read them: seven recipes, such as `file_path` instead of `path` in `files-largest`, and the lists of unused code, which have `used`, `why` and `seen_at`.
- **A gate fails when what it looks at isn't there,** such as a folder in its `params`. Before, it passed.
- **A `config.ts` with code in it still needs Node or Bun.** Plain values don't.
- **Some answers are better than before,** so rows can differ. The full list comes with the release.

**Back to 0.18.1:** `npm install @stainless-code/codemap@0.18.1`, with `--global` or `--save-dev` as before. Its first command builds its own index again, and your baselines stay.

**Something is wrong?** Please [open an issue](https://github.com/stainless-code/codemap/issues/new/choose) with the output of `codemap --version` and your system.
