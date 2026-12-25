# Does the engine for copied code say what is true?

Measurements for step 1 of [#671](https://github.com/stainless-code/codemap/issues/671). The engine is `src/copies` (compares lines, knows no language) and `src/extractors/copy-lines.ts` (writes the lines of TypeScript and JavaScript). No command uses it yet. The design of groups: [`docs/plans/copied-code.md`](../../../docs/plans/copied-code.md).

| File                | What it holds                                                                                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repositories.json` | Fourteen public repositories, each pinned to a commit                                                                                                                             |
| `labels.tsv`        | 511 pairs of places with the answers to "is this a copy?": `copy` and `why` by the author of the engine, `judge`, `ember` and `gemini` by independent judges. `?` means not asked |

```bash
bun scripts/measure-copies.ts                    # what it can do
bun scripts/measure-copies.ts check zod          # confirm every statement about zod
bun scripts/measure-copies.ts groups zod         # the list, and its ten largest entries
```

The script clones the repositories into the temporary folder and leaves them there. It only reads them. Vendored folders, build output, `.d.ts` and files that say they are generated are left out.

## What a finding says

"This code is also in these other places", with one place as the reference. For each other place it lists what differs from the reference:

- **names** and **texts or numbers** that are replaced by others, each once,
- **pieces of code that only one of the two places has**, and how many lines they take.

Everything else that has a meaning is the same. A place is a run of whole statements, members or elements next to each other, with 50 tokens or more, and at least 70 % of the longer place are the same. White space inside a template counts as one space.

**Every kind of syntax counts unless a list says that it has no meaning here.** The list is [`without-meaning.ts`](../../../src/extractors/without-meaning.ts): types, imports and exports, and other ways to write the same. Comments, formatting, fields without a value and braces around a single statement don't count either. A test goes through all kinds of nodes and all their properties in the parser's type definitions. It changes each one and fails when neither the lines change nor the list names it, so new syntax can't slip through. The independent check has to pass the same test.

## Is it true?

This is the goal: every statement is right. `scripts/check-copies.ts` reads the source files again and confirms each finding. It shares no code with the engine, only the parser. It checks that the places exist and hold whole pieces of code, that the code is the same apart from what is listed, that nothing listed is wrong or in fact equal, that the number of lines is right, and that the places of a finding don't overlap.

| Repository        | Findings   | Statements about two places | Wrong |
| ----------------- | ---------- | --------------------------- | ----- |
| n8n               | 28,996     | 36,468                      | 0     |
| vscode            | 28,608     | 35,896                      | 0     |
| cal.com           | 4,110      | 5,338                       | 0     |
| plotly.js         | 3,166      | 3,975                       | 0     |
| query             | 3,003      | 4,058                       | 0     |
| date-fns          | 2,391      | 2,780                       | 0     |
| zod               | 2,007      | 3,888                       | 0     |
| outline           | 1,961      | 2,375                       | 0     |
| nest              | 1,462      | 2,128                       | 0     |
| typescript-eslint | 1,229      | 1,848                       | 0     |
| excalidraw        | 982        | 1,209                       | 0     |
| svelte            | 583        | 683                         | 0     |
| vite              | 274        | 321                         | 0     |
| highlight.js      | 16         | 16                          | 0     |
| **All**           | **78,788** | **100,983**                 | **0** |

On the way the check found mistakes that no reading of samples had shown, for example code between two elements that was never compared. On six other repositories, which nobody had used while building the engine, 29 of 24,494 findings were wrong: `accessor` fields, class expressions and `import defer` looked like their common forms. Since the list above exists, babel and webpack, where all 29 were, have none. In a second round with six more repositories and 41,064 findings, no finding called code the same that isn't. 18 were wrong in two other ways:

- **Equal code was listed as different** (8). An argument or element that only moved in its list was listed twice. And after 20 equal lines whose names didn't fit, the engine stopped looking for more. Now an item may move, and the search goes on.
- **A place was called a copy of itself** (10). Between two halves of the same file, a line could be matched with itself. The checker saw two overlapping places.

Both are fixed, and angular and three.js, where all 18 were, have none any more. Its own tests change a true finding in 13 ways and expect an objection.

## Groups

| Repository | Entries for code | Places in them | Most places | Entries for tests | Places in them |
| ---------- | ---------------- | -------------- | ----------- | ----------------- | -------------- |
| n8n        | 1,552            | 4,120          | 22          | 6,948             | 20,115         |
| vscode     | 1,322            | 3,091          | 51          | 6,999             | 20,273         |
| zod        | 120              | 1,720          | 54          | 139               | 345            |
| date-fns   | 55               | 387            | 46          | 75                | 251            |
| outline    | 130              | 305            | 6           | 581               | 1,529          |
| plotly.js  | 271              | 839            | 24          | 540               | 1,581          |

Before, zod's list had 831 pairs of code, 780 of them pairs of its translation files.

1,400 random changes in the fourteen repositories (files removed, replaced and extended, functions removed) gave the same groups as a fresh start, which reads the files in reverse order.

## What the list leaves out

**When one token in ten or more is another text or number, the two places share a frame but have other content.** Such findings are kept and grouped, but not in the list. The limit was chosen by reading findings of five repositories. It doesn't leave out all translations: messages with many conditions around them have more code per text.

**Plain data counts only its equal lines.** Code with fewer than four calls, conditions or operators is data. A long list of other names is no copy, and one other value doesn't hide a copied table.

## Is it a copy?

That is an opinion where the texts are the content. Two judges of two companies answered for four repositories, without seeing each other's answers or which pairs the list left out:

| Called a copy by                       | Ember, in the list | Gemini, in the list | Ember, left out | Gemini, left out |
| -------------------------------------- | ------------------ | ------------------- | --------------- | ---------------- |
| outline, an application                | 37 of 40           | 40 of 40            | 1 of 1          | 1 of 1           |
| plotly.js, a library with much data    | 15 of 40           | 37 of 40            | 0 of 2          | 1 of 2           |
| highlight.js, a library with much data | 3 of 9             | 3 of 9              | –               | –                |
| date-fns, translations written as code | 8 of 40            | 40 of 40            | 1 of 15         | 15 of 15         |

They agree on the application and contradict each other on translations and similar definitions. Both said no to nine pairs. Six of them were places inside one long list of names in highlight.js, which are no longer reported.

An earlier judge answered for 238 pairs of the first ten repositories: 88 of 92 are copies in code outside of tests without translations, 0 of 18 in zod's translation files, 120 of 128 in tests. The author had called 237 of these 238 a copy, which was too generous.

These answers are about the pairs that the engine reported at that time. 87 of the 511 aren't reported any more. Those that were read again ended in the middle of a statement, and the whole statements in them are too short or too different.

## What it finds and what it misses

Functions from 75 tokens were copied and changed, with the same names, with other names, or inside another function:

| Found with 50 tokens or more | 1 line | 2 lines | 3 lines | Together | 1 text | 3 texts | 10 texts |
| ---------------------------- | ------ | ------- | ------- | -------- | ------ | ------- | -------- |
| Tuning                       | 98.9 % | 98.2 %  | 94.9 %  | 97.3 %   | 99.7 % | 99.7 %  | 99.6 %   |
| Held-out                     | 98.4 % | 97.2 %  | 93.6 %  | 96.4 %   | 99.1 % | 99.3 %  | 98.4 %   |

With 10 other texts, 91.7 % and 91.8 % are in the list. The weak spot are functions of 75 to 100 tokens with three changed lines: 83.8 % on the held-out set.

Renamed files, moved functions, reformatted files and renamed variables in a fifth of the files: about 82,000 places checked before and after, 6 of them more often. All 6 are three similar classes in one file of vscode, just at the 70 %.

It misses:

- **Other members or called functions in most lines**, such as `addCursorDown` and `addCursorUp` in vscode.
- **Copies that end inside a statement**, when the whole statements before are below 50 tokens.
- **Code in more than 60 places**, unless a part of it is rarer.
- **The same lines in another order**, and the same behaviour in other words.
- **Vue, Svelte and Astro files**, because only TypeScript and JavaScript files are read.

## Speed

Apple M4 Max, one thread. The time after one changed file includes comparing and grouping, but not parsing.

|                                      | n8n     | vscode  |
| ------------------------------------ | ------- | ------- |
| Files                                | 29,425  | 15,449  |
| Parse, for comparison                | 4.3 s   | 6.2 s   |
| Write the lines                      | 5.3 s   | 6.3 s   |
| Compare all                          | 3.0 s   | 2.5 s   |
| Group                                | 0.1 s   | 0.1 s   |
| Lines and lookup in a trial database | 202 MB  | 232 MB  |
| One changed file, median             | 0.3 ms  | 0.3 ms  |
| One changed file, 99 %               | 10.0 ms | 11.3 ms |
| One changed file, slowest            | 54 ms   | 216 ms  |
| Files that need 50 ms or more        | 2       | 15      |

The goal is 50 ms for one changed file. These are the exceptions:

- **Very long tests**, 11 of the 15 files in vscode, with more than 10,000 lines each. `agentService.test.ts` has 49,314 lines and needs 70 ms to parse and 216 ms for the copies. About 40 % of that writes its lines, the rest compares them with 172 other files.
- **Data in code**: a file of numbers (178 ms), two syntax definitions (73 ms) and a test with recorded key presses (55 ms) in vscode. Many lines have the same shape, so the numbers alone have 38,000 pairs of lines where a copy could begin.
- **Files with very many relatives** in n8n: a node that is compared with 730 other files (54 ms), and a credential whose whole family is grouped again (51 ms).
