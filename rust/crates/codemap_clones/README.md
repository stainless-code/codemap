# codemap_clones

Finds copied code: runs of at least `clones.minTokens` tokens that a project has more than once. Port of `clone-detection.ts`. The tokens come from `codemap_js` (`clone_tokens`), a port of `clone-tokens.ts`.

- `store_tokens` keeps the tokens of a file under the hash of its content.
- `find_copies` removes the tokens that no file has any more, and finds all groups anew. Call it with `clones.enabled` on, at the end of a full run and of every update that added, changed, renamed or deleted a file with tokens. It needs no other table than `files` and `clone_token_streams`.

`CLONE_TOKENS` in `codemap_index` goes up when the same code gives other tokens.

## How it finds them

1. Every run with `minTokens` tokens in it gets a hash. Only code with a run that is there twice goes on: about a fifth of cal.com, and a ninth of vscode with its 78 million tokens.
2. A suffix array puts equal runs of that rest next to each other. A repeat can't be longer in either direction without losing one of its places.
3. The longest repeats come first. One that a longer repeat covers at each of its places is dropped.

## Imports

Files with the same imports look copied, but nobody can put those lines into one place. So each file is cut into its lists of imports and the rest (`imports.rs`), and both are searched on their own. A copy never runs from one into the other, and a rest that is too short is none. Files that are the same apart from their imports are the exception (`whole_files.rs`): they are a copy if they are long enough with their imports. Groups of imports have `is_imports`, and the recipes leave them out.

Imports are `import`, `export … from` and `import x = require()` at the top level, and also variables whose values all come from `require`, such as `require("debug")("app")`. `await import()` in a variable is code.

Measured with 40 tokens on 31 December 2026:

| Project           | Before | Now   | Lists of imports | Gone | Shorter |
| ----------------- | ------ | ----- | ---------------- | ---- | ------- |
| vite              | 243    | 208   | 15               | 34   | 13      |
| excalidraw        | 927    | 921   | 5                | 5    | 4       |
| nest              | 1,126  | 1,091 | 19               | 21   | 118     |
| typescript-eslint | 884    | 869   | 6                | 9    | 12      |
| cal.com           | 3,537  | 3,432 | 74               | 90   | 59      |

Of the 159 that are gone, 99 were only imports. The other 60 were imports with up to 39 more tokens, so the copied code alone was below the limit. Among the groups that are left are 29 of whole files with less code than that. A full index takes no longer.

## Limits

More than 100 places are boilerplate and are left out, as in the TypeScript version.

Most of the time goes into reading the tokens. In vscode they take 1.1 of 7 GB, because each one is a text in a JSON list. A shorter format would help more than a faster search, once the TypeScript version doesn't have to read it any more.

## Differences

Before imports were left out, the three tables were the same byte for byte on six projects, with the same ids. Another difference is by design: of two files with the same text, one may have an ending that doesn't fit, for example JSX in `a.ts` and `b.tsx`. They share their tokens. In the TypeScript version, the last one that was read decides whether there are any, so an update can give other copies than a new index. Here the one with more tokens decides.
