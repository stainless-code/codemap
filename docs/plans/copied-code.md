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
