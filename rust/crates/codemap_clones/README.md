# codemap_clones

Finds copied code: runs of at least `clones.minTokens` tokens that a project has more than once. Port of `clone-detection.ts`. The tokens come from `codemap_js` (`clone_tokens`), a port of `clone-tokens.ts`.

- `store_tokens` keeps the tokens of a file under the hash of its content.
- `find_copies` removes the tokens that no file has any more, and finds all groups anew. Call it with `clones.enabled` on, at the end of a full run and of every update that added, changed, renamed or deleted a file with tokens. It needs no other table than `files` and `clone_token_streams`.

`CLONE_TOKENS` in `codemap_index` goes up when the same code gives other tokens.

## How it finds them

1. Every run with `minTokens` tokens in it gets a hash. Only code with a run that is there twice goes on: about a fifth of cal.com, and a ninth of vscode with its 78 million tokens.
2. A suffix array puts equal runs of that rest next to each other. A repeat can't be longer in either direction without losing one of its places.
3. The longest repeats come first. One that a longer repeat covers at each of its places is dropped.

More than 100 places are boilerplate and are left out, as in the TypeScript version.

Most of the time goes into reading the tokens. In vscode they take 1.1 of 7 GB, because each one is a text in a JSON list. A shorter format would help more than a faster search, once the TypeScript version doesn't have to read it any more.

## Differences

On six projects the three tables are the same byte for byte, with the same ids. One difference is by design: of two files with the same text, one may have an ending that doesn't fit, for example JSX in `a.ts` and `b.tsx`. They share their tokens. In the TypeScript version, the last one that was read decides whether there are any, so an update can give other copies than a new index. Here the one with more tokens decides.
