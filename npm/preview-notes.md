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

**What is different**

- **`createCodemap()` is gone.** Start `codemap` with `--json` instead. The package has the types of the answers.
- **`in_file` and `--in-file` mean one file or one folder.** Write the whole name: `src/multi` no longer finds `src/multi.ts`.
- **`sarif`, `annotations` and `codeclimate` name files from the top of the repository.**
- **Some answers are better than before,** so rows can differ. The full list comes with the release.

**Back to 0.18.1:** `npm install @stainless-code/codemap@0.18.1`, with `--global` or `--save-dev` as before. Its first command builds its own index again, and your baselines stay.

**Something is wrong?** Please [open an issue](https://github.com/stainless-code/codemap/issues/new/choose) with the output of `codemap --version` and your system.
