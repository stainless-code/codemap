# codemap_clones

Finds copied code: runs of at least `clones.minTokens` tokens that a project has more than once. Port of `clone-detection.ts`. The tokens come from `codemap_js` (`clone_tokens`), a port of `clone-tokens.ts`.

- `store_tokens` keeps the tokens of a file under the hash of its content.
- `find_copies` removes the tokens that no file has any more, and finds all groups anew. Call it at the end of every run that changed a file, a full one and an update, with `clones.enabled` on. It needs no other table than `files` and `clone_token_streams`.

`CLONE_TOKENS` in `codemap_index` goes up when the same code gives other tokens.

## How it finds them

1. Every run of `minTokens` tokens gets a hash. What has no run in common with other code is left out: about five of six tokens in cal.com.
2. A suffix array of the rest puts equal runs next to each other. Two runs count as one repeat if they can't be longer in either direction.
3. The longest repeats come first. One that a longer repeat covers at each of its places is dropped.

More than 100 places are boilerplate and are left out, as in the TypeScript version.

## Differences

None. On six projects the three tables are the same byte for byte, with the same ids.
