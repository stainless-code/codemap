# Does the engine for copied code find real copies?

Proof for step 1 of [#671](https://github.com/stainless-code/codemap/issues/671). The engine is `src/copies` (compares lines, knows no language) and `src/extractors/copy-lines.ts` (writes the lines of TypeScript and JavaScript). No command uses it yet.

| File                | What it holds                                                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repositories.json` | Fourteen public repositories, each pinned to a commit                                                                                                    |
| `labels.tsv`        | 511 findings: both places, the author's answer to "is this a copy?" and why, and the answers of independent judges, one column each. `?` means not asked |

```bash
bun scripts/measure-copies.ts                    # what it can do
bun scripts/measure-copies.ts labels             # shares, and labels the engine no longer agrees with
bun scripts/measure-copies.ts sheet fresh        # the code of each finding, without any answer
```

The script clones the repositories into the temporary folder and leaves them there. It only reads them.

## How it was measured

- **Three sets.** Ten repositories in alphabetical order, every second one held out. The limits were chosen on the tuning set. The held-out set was measured after that. The fresh set was pinned when the rule for other content was fixed, before anything of it was measured.
- **Sample of the first ten.** Up to 15 findings of code and 15 of tests from 75 tokens, and 5 and 5 from 50 to 75 tokens, drawn at random. Each file is in the sample once, otherwise a few large families would fill it.
- **Sample of the fresh ones.** Code outside of tests only: up to 40 findings of the list and 15 that are left out, each file once as far as possible.
- **Not read.** Vendored folders, build output, `.d.ts` and files that say they are generated.

**What counts as a copy.** Both places do the same steps in the same order with the same calls. Names, values and some lines may differ. It is no copy when only the shape is alike: a list of similar calls with other content, or different steps that use the same helpers. Whether somebody should remove the copy doesn't matter.

## What the list leaves out

Every finding says how many different texts and numbers changed (`changedValues`) and how much of its tokens they are (`changedContent`). **From one in ten on, the two places share a frame, but have other content**, and the finding isn't in the list. It stays in the result with its numbers.

Typical cases are messages in two languages, lists of messages and descriptions of fields. In such code the texts are the content. A function that was copied and got other texts stays in the list: `CallHierarchyPeek` and `TypeHierarchyPeek` in vscode differ in 9 texts and have 1,100 tokens. The limit was chosen by reading findings of the tuning set. Above it most are a shared frame, below it most are adapted copies. In the first ten repositories 2,556 of 52,651 findings are left out.

The rule doesn't solve translations: in zod, 780 of the 831 findings of code in the list are still pairs of its translation files. Messages with many conditions around them have more code per text, 0.075 to 0.099 in the judged pairs.

## Results

The author of the engine, one AI model, answered for the first ten repositories, and called 362 of 364 a copy. That was too generous. A model of another company judged 238 of them without seeing the answers:

| Independent judge                           | Copies            |
| ------------------------------------------- | ----------------- |
| All                                         | 208 of 238 (87 %) |
| Code outside of tests, without translations | 88 of 92 (96 %)   |
| zod's translation files                     | 0 of 18           |
| Tests                                       | 120 of 128 (94 %) |

With the rule for other content, by the judge's answers (here `e2e`, `fixtures` and similar folders count as tests, so the kinds differ by four findings):

| Judged findings | All       | In the list | Left out |
| --------------- | --------- | ----------- | -------- |
| Code, tuning    | 27 of 28  | 27 of 28    | –        |
| Code, held-out  | 57 of 78  | 57 of 67    | 0 of 11  |
| Tests, tuning   | 26 of 32  | 26 of 32    | –        |
| Tests, held-out | 98 of 100 | 97 of 99    | 1 of 1   |

That makes 88 % for code in the list (84 of 95), below the goal of 97 %. Seven of the eleven others are translations of zod, just below the limit or with only two changed texts. The other four are lists: icons, checkboxes, keyboard keys and a short entry file.

Two judges of two companies answered for the fresh repositories, without seeing each other's answers or which pairs the list leaves out:

| Called a copy by                       | Ember, in the list | Gemini, in the list | Ember, left out | Gemini, left out |
| -------------------------------------- | ------------------ | ------------------- | --------------- | ---------------- |
| outline, an application                | 37 of 40           | 40 of 40            | 1 of 1          | 1 of 1           |
| plotly.js, a library with much data    | 15 of 40           | 37 of 40            | 0 of 2          | 1 of 2           |
| highlight.js, a library with much data | 3 of 9             | 3 of 9              | –               | –                |
| date-fns, translations written as code | 8 of 40            | 40 of 40            | 1 of 15         | 15 of 15         |

They agree on the application and on highlight.js. On translations and similar definitions they contradict each other, in the pairs that are left out as well. Both say no to nine pairs: six of highlight.js, where the engine cut a piece out of one long expression, and three of plotly.js. Gemini was unsure about one more pair of plotly.js. So "is it a copy?" has no single answer for such code, and no limit can fit both judges.

highlight.js has only nine findings in code, so plotly.js was added after the first three were drawn, with the rule unchanged.

| Planted copies, found with 50 tokens or more | 1 line | 2 lines | 3 lines | Together |
| -------------------------------------------- | ------ | ------- | ------- | -------- |
| Tuning (4,395)                               | 99.1 % | 97.1 %  | 93.4 %  | 96.5 %   |
| Held-out (4,421)                             | 97.9 % | 96.2 %  | 91.5 %  | 95.2 %   |

The planted copies are functions from 75 tokens with one to three lines added, removed or changed, with the same names, with other names, or inside another function. All that are found are in the list. Functions of 75 to 100 tokens with three changed lines are the weak spot: 74 % on the held-out set.

| Planted copies with other texts and numbers | 1 text | 3 texts | 10 texts |
| ------------------------------------------- | ------ | ------- | -------- |
| Tuning, found                               | 99.3 % | 99.0 %  | 98.1 %   |
| Tuning, in the list                         | 99.3 % | 99.0 %  | 91.1 %   |
| Held-out, found                             | 98.3 % | 98.7 %  | 97.9 %   |
| Held-out, in the list                       | 98.3 % | 98.7 %  | 90.6 %   |

Ten other texts in a function of 75 to 100 tokens are one in ten, so such a copy is left out.

Renamed files, moved functions, reformatted files and renamed variables in a fifth of the files of each repository: 81,497 places checked before and after, none of them more often.

| Speed (Apple M4 Max, one thread)     | n8n    | vscode  |
| ------------------------------------ | ------ | ------- |
| Files                                | 29,425 | 15,449  |
| Parse, for comparison                | 4.6 s  | 5.6 s   |
| Write the lines                      | 4.1 s  | 4.8 s   |
| Compare all                          | 2.1 s  | 2.1 s   |
| Lines and lookup in a trial database | 182 MB | 210 MB  |
| One changed file, median             | 0.3 ms | 0.4 ms  |
| One changed file, 99 %               | 7.8 ms | 13.1 ms |
| One changed file, slowest            | 43 ms  | 209 ms  |

On vscode, 14 or 15 files need more than 50 ms: very long test files and one file of generated numbers. The times leave out parsing the file, which an index run does anyway.

## What it gets wrong

- **Translations** with more code than text, see above.
- **Runs of similar short calls.** Four tests of eslint-scope check other things with the same few assertions. No rule was found that separates them: "most lines are common in the project" catches them, but also six of the 53 real copies in the tuning set.
- **Plain lists** with the same values, such as the unused keys of two keyboard layouts.

## What it misses

- **Other members or called functions in most lines.** `addCursorDown` and `addCursorUp` in vscode (`cursorMoveCommands.ts`), `setUserFeatureState` and `setTeamFeatureState` in cal.com (`features.repository.ts`). Of 340 pairs of functions with exactly the same syntax, 311 are reported; most of the others are of this kind.
- **Data and markup with a changed value.** Code with fewer than four calls, conditions or operators counts as data, and data with another value is no copy. One changed text is enough: the 275-token start page of `create-vite` for Preact in JavaScript and in TypeScript isn't found.
- **Short copies with many changes**, see above.
- **Code in more than 60 places**, unless a part of it is rarer.
- **The same lines in another order**, and the same behaviour in other words.
- **Vue, Svelte and Astro files**, because only TypeScript and JavaScript files are read.
