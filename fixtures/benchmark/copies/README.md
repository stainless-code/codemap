# Does the engine for copied code find real copies?

Proof for step 1 of [#671](https://github.com/stainless-code/codemap/issues/671). The engine is `src/copies` (compares lines, knows no language) and `src/extractors/copy-lines.ts` (writes the lines of TypeScript and JavaScript). No command uses it yet.

| File                | What it holds                                        |
| ------------------- | ---------------------------------------------------- |
| `repositories.json` | Ten public repositories, each pinned to a commit     |
| `labels.tsv`        | 364 findings: both places, "is this a copy?" and why |

```bash
bun scripts/measure-copies.ts                    # what it can do
bun scripts/measure-copies.ts labels             # shares, and labels the engine no longer agrees with
bun scripts/measure-copies.ts sheet held-out     # the code of each finding, without the label
```

The script clones the repositories into the temporary folder and leaves them there. It only reads them.

## How it was measured

- **Two sets.** The repositories in alphabetical order, every second one held out. The limits were chosen on the tuning set. The held-out set was measured once, after that.
- **Sample.** Up to 15 findings of code and 15 of tests from 75 tokens, and 5 and 5 from 50 to 75 tokens, drawn at random. Each file is in the sample once, otherwise a few large families would fill it.
- **Left out.** Vendored folders, build output, `.d.ts` and files that say they are generated.

**What counts as a copy.** Both places do the same steps in the same order with the same calls. Names, values and some lines may differ. It is no copy when only the shape is alike: a list of similar calls with other content, or different steps that use the same helpers. Whether somebody should remove the copy doesn't matter.

## Results

| Labelled findings | From 75 tokens | 50 to 75 tokens |
| ----------------- | -------------- | --------------- |
| Tuning            | 136 of 136     | 49 of 50        |
| Held-out          | 128 of 128     | 49 of 50        |

128 of 128 means at least 97.7 % (95 % confidence, if the sample were independent; 15 of the 128 are pairs of zod's translation files, which are all alike). One AI model gave all labels. A blind second reading by a model of another company is still to come.

| Planted copies, found with 50 tokens or more | 1 line | 2 lines | 3 lines | Together |
| -------------------------------------------- | ------ | ------- | ------- | -------- |
| Tuning (4,395)                               | 99.1 % | 97.1 %  | 93.4 %  | 96.5 %   |
| Held-out (4,421)                             | 97.9 % | 96.2 %  | 91.5 %  | 95.2 %   |

The planted copies are functions from 75 tokens with one to three lines added, removed or changed, with the same names, with other names, or inside another function. Only 79 % of them still have 75 tokens in common. Functions of 75 to 100 tokens with three changed lines are the weak spot: 74 % on the held-out set.

Renamed files, moved functions, reformatted files and renamed variables in a fifth of the files of each repository: 81,497 places checked before and after, none of them more often.

| Speed (Apple M4 Max, one thread)     | n8n    | vscode  |
| ------------------------------------ | ------ | ------- |
| Files                                | 29,425 | 15,449  |
| Parse, for comparison                | 4.6 s  | 5.6 s   |
| Write the lines                      | 4.1 s  | 4.8 s   |
| Compare all                          | 2.0 s  | 1.9 s   |
| Lines and lookup in a trial database | 182 MB | 210 MB  |
| One changed file, median             | 0.3 ms | 0.4 ms  |
| One changed file, 99 %               | 7.7 ms | 12.8 ms |
| One changed file, slowest            | 36 ms  | 216 ms  |

On vscode, 14 files need more than 50 ms: 13 very long test files and one file of generated numbers. The times leave out parsing the file, which an index run does anyway.

## What it misses

- **Other members or called functions in most lines.** `addCursorDown` and `addCursorUp` in vscode (`cursorMoveCommands.ts`), `setUserFeatureState` and `setTeamFeatureState` in cal.com (`features.repository.ts`). Of 340 pairs of functions with exactly the same syntax, 311 are reported; most of the others are of this kind.
- **Data and markup with a changed value.** Code with fewer than four calls, conditions or operators counts as data, and data with another value is no copy. One changed text is enough: the 275-token start page of `create-vite` for Preact in JavaScript and in TypeScript isn't found.
- **Short copies with many changes**, see above.
- **Code in more than 60 places**, unless a part of it is rarer.
- **The same lines in another order**, and the same behaviour in other words.
- **Vue, Svelte and Astro files**, because only TypeScript and JavaScript files are read.
