# Copied code: groups of places

Plan for step 1 of [#671](https://github.com/stainless-code/codemap/issues/671). How the engine is measured: [`fixtures/benchmark/copies`](../../fixtures/benchmark/copies/README.md).

A pair is the wrong unit. 50 translation files are 1,225 pairs, but one fact: "49 other places have this code".

**What a group has to say.** One reference place and all other places. Each place is compared with the reference itself, never through another place, and lists its own differences towards it. The same files give the same groups, whatever their order, and after an update of one file the same as from scratch.

| Way                     | How                                                                                                                                                                                   | For                                                           | Against                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 1. Connected pairs      | Everything that is linked by a chain of pairs is one group                                                                                                                            | Simple, no order needed                                       | Chains: the first and the last place may have nothing in common. Ruled out                           |
| 2. Equal shape          | Places whose lines have the same hashes are one group                                                                                                                                 | One lookup, no comparison, trivially independent of the order | One added line makes another group, so a copy with a fix is listed apart from its family             |
| 3. Reference and places | Take the largest piece as reference, compare the whole of it with every place that shares a start with it, keep those within the limits, go on with the pairs that aren't covered yet | Near copies stay in the family, each difference is measured   | Needs a fixed order of references, and an update must redo every group that the changed file touches |

**Choice: way 3.** The order is fixed by the content first and the place second: more tokens, then path, then line. A pair is covered when both of its sides are places of one group. Pairs of the list and pairs that are left out are grouped apart, otherwise two equal files would disappear in a group of translations.

**Pieces are whole.** A place is a run of whole statements, members or elements next to each other, never half of a statement. Only then can a sentence such as "lines 12 to 40 are the same except for line 15" be checked against the file.

**An update.** The groups are a function of the pairs. The pairs of two files depend on these files and on which keys are common, meaning in more than 60 places. So an update compares the changed file again and also the files that share a key which became common or stopped being it. Then it groups again what is connected with a changed pair. Pairs are connected when they touch the same code in a file. Each connected part is grouped on its own, from scratch as well, so nothing outside of it can matter.

**The check.** A script without code of the engine reads the source files and confirms every sentence of the result. The README of the measurements says what it compares.

## Decisions

Of the owner, 2026-12-25:

1. **Every statement is right.** The separate script checks it. This replaces "97 % called a copy by a judge", because judges contradict each other where the texts are the content.
2. **The list starts at 50 tokens.**
3. **50 ms for one changed file** stays the goal. Very large and generated files are the exceptions, and the README names them.
4. Three small probes come before any building.

## Probes

Limits written down before measuring. The code of the probes is thrown away.

| Probe                       | Limit                                                                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. 50 tokens instead of 75  | 0 wrong statements. At most twice as many entries for code outside of tests. Of 30 new entries picked at random, at least 20 are code that somebody copied and adapted, and at most 10 are lists or code that a framework asks for          |
| B. Cost inside the index    | One changed file: at most 50 ms more for 99 of 100 files. 200 changed files: at most 25 % more. To be on by default also: first index at most 25 % more time and instructions, index file at most 25 % larger                               |
| C. Useful for pull requests | At least one in ten changed functions gets an answer, and at least 5 of the 15 pull requests get one. At least half of the answers read name places that a reviewer would want to look at. At least one change that was forgotten in a copy |

### Results, 2026-12-25

The code of the probes is on the local branch `probe/copied-code` and isn't pushed.

**A. 50 tokens instead of 75: 0 wrong, but slightly more than twice as many entries.**

| Repository | Code: 75 | Code: 50 | Of these new | Tests: 75 | Tests: 50 |
| ---------- | -------- | -------- | ------------ | --------- | --------- |
| outline    | 61       | 130      | 58           | 186       | 581       |
| cal.com    | 118      | 276      | 142          | 393       | 841       |
| n8n        | 745      | 1,560    | 699          | 2,374     | 6,940     |
| vscode     | 642      | 1,392    | 688          | 2,588     | 6,929     |
| zod        | 90       | 120      | 17           | 67        | 139       |

Together 2.1 times as many entries for code, with a limit of 2. Of 30 random new entries, 26 are adapted code and 4 are lists or set-up. The new ones are as good as the old ones. A person can read the list of outline, cal.com and zod. Nobody reads 1,392 or 1,560 entries, and with 75 tokens it is still 642 and 745. Tests are three quarters of the list and more.

**B. Cost inside the index: updates are within the limit, the first index is not.**

|                               | cal.com            | n8n                    | Limit     |
| ----------------------------- | ------------------ | ---------------------- | --------- |
| First index, time             | 6.1 → 6.7 s, +9 %  | 72.8 → 78.3 s, +8 %    | +25 %     |
| First index, instructions     | +29 %              | +26 %                  | +25 %     |
| First index, processor time   | +37 %              | +34 %                  |           |
| Index file                    | 347 → 364 MB, +5 % | 4,689 → 4,895 MB, +4 % | +25 %     |
| One changed file, median      | +2 ms              | not measurable         | +50 ms    |
| One changed file, 95 %        | +12 ms             | +33 ms                 | +50 ms    |
| One changed file, most of 100 | +30 ms             | +53 ms                 | 99 of 100 |
| 200 changed files, time       | +5 %               | +6 %                   | +25 %     |

The times of n8n vary a lot: in a first round the 95 % were +73 ms, but also +44 ms for a variant that worked less than 1 ms longer. The work itself takes 2 ms in the median and 15 ms for 95 of 100 files. `PipedriveV1.node.ts` needs 78 ms and is an exception. After all updates the stored pairs were the same as in a fresh index.

**C. Useful for pull requests: rarely.** The first three pull requests merged since 2026-08-10 that change at least three functions, in outline, cal.com, n8n, vscode and zod. In cal.com only two do, so the third changes two functions. The history of vscode begins on 2026-11-05.

| What                                  | Found          | Limit |
| ------------------------------------- | -------------- | ----- |
| Changed functions with an answer      | 11 of 140, 8 % | 10 %  |
| Pull requests with an answer          | 5 of 15        | 5     |
| Answers that a reviewer would look at | 6 of 11        | half  |
| Changes that were forgotten in a copy | 0              | 1     |

Because 15 are few, a script looked at up to 200 pull requests of each repository since the same day, 804 together, with the same rule for size: 4 % of 5,288 changed functions have an answer. In 32 pull requests a changed line stands in a copy as well, in 14 of them a copy kept the old line. By their changed lines, 2 of the 14 were forgotten, both in zod: [#6177](https://github.com/colinhacks/zod/pull/6177) says "exactly 2 items" only in English, and [#5906](https://github.com/colinhacks/zod/pull/5906) names `Infinity` only in English. German still had the old lines on 2026-12-23. The other 12 look intended, for example a new option for one provider only. No later commit repaired either of the two.

**What follows.** The engine is right and cheap enough for updates, but a list and an index for everybody cost more than they give. Recommended is a smaller feature: off by default, no list and no gate, and one answer for a change: "this line that you changed also stands there, unchanged". The owner decides.
