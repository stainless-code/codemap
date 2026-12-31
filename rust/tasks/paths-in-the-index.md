# Two thirds of an index are paths

A proposal with a probe, from 31 December 2026. Nothing of it is built.

**The same paths stand in the index over and over.** n8n has 38,372 files, with paths of 73 characters on average. `file_path` is a column of nearly every table, and part of most indexes. So its index of 4.6 GB holds 3.0 GB of paths, 66 %:

| Table        | Paths in the rows | Paths in its indexes |
| ------------ | ----------------- | -------------------- |
| `references` | 516 MB            | 1,031 MB             |
| `calls`      | 173 MB            | 620 MB               |
| `symbols`    | 76 MB             | 155 MB               |
| all others   | about 150 MB      | about 300 MB         |

A number for each file takes 2 to 3 bytes instead.

## The probe

A finished index of n8n was changed by hand, only the two largest tables: `references_rows` and `calls_rows` have the `rowid` of `files` instead of the path. Views with the old names join the path again, so everybody sees the same columns.

- **Size:** 4,591 MB before, 2,193 MB after.
- **Making the seven indexes of the two tables:** 115 s before, 21 s after. The machine had a load of 40, and the first number began with a cold cache, so take it as a direction.
- **Answers:** the program as it is, without one changed line, gave the same answers to 66 questions, all recipes and most commands.
- **Speed of the answers:** most stayed within the spread, and some became faster. These became slower, the best of two runs, at a load of 44:

| Question                              | Before | Through the view |
| ------------------------------------- | ------ | ---------------- |
| `impact` of a function that many call | 1.5 s  | 5.6 s            |
| recipe `deprecated-symbols`           | 0.5 s  | 3.9 s            |
| `rename`                              | 4.3 s  | 5.9 s            |
| `affected`                            | 1.2 s  | 2.2 s            |
| recipe `duplicates`                   | 1.1 s  | 1.7 s            |

## What it would bring, and cost

- **A first index** writes and sorts half of the bytes. Today, the indexes alone take about 40 % of the time in n8n, and inserting the rows another third.
- **A switch of a branch** changes fewer pages, and a cold index is read in half of the time.
- **The slower questions** need their statements written for numbers. That is work in `codemap_impact`, `codemap_edits` and some recipes.
- **Not probed:** writing. Inserting has to know the number of a file, updates have to keep it when a file is read again, and a view can't be written to.
- **Every tool that writes to the tables itself breaks.** Reading stays the same.

**Also possible:** all tables instead of two. The other paths are only 0.7 GB together, so the two largest first.
