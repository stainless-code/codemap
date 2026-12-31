# Two thirds of an index are paths

A probe from 31 December 2026, and what came of it.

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

## Built

`file_numbers` gives each file a number that it keeps until it is deleted. `calls` and `"references"` have that number. Each connection hides them behind temporary views with the same names, which have the path as before (`crates/codemap_db/src/schema/views.sql`). In the file, such views would break the way back: 0.18.1 deletes `calls` and `"references"` as tables before it makes its own index, and SQLite refuses that for a view. The same program with and without it, by turns, on a busy machine. Instructions hardly depend on the load, times do:

|                                     | With paths    | With numbers  |
| ----------------------------------- | ------------- | ------------- |
| n8n, size                           | 4,591 MB      | 2,220 MB      |
| n8n, first index, CPU time          | 74.2 s        | 57.7 s        |
| cal.com, size                       | 329 MB        | 190 MB        |
| cal.com, first index, CPU time      | 5.7 s         | 4.8 s         |
| cal.com, one edit, two files        | 1.02 and 1.10 | 0.97 and 1.05 |
| n8n, all recipes and commands, once | 592           | 587           |

The last two rows are billions of instructions. All answers were the same.

What made questions slow at first, and what helped:

- **`LEFT JOIN calls`:** SQLite can't look into a view of two tables there, and copies all calls first. `codemap_impact` joins `main.calls` by the number instead. For the SQL of other people, `codemap_query` compares both plans, and puts a view of one table in front if that is better. It never is if the rows are found by path only, so a note says why that takes long.
- **The view itself has a `LEFT JOIN`.** With a plain `JOIN`, SQLite sometimes began with all files: `deprecated-symbols` took 7.5 s in n8n instead of 0.5 s.
- **`count(*)` and other queries that name no path** would look it up for each row. They get the view of one table too.

**Also possible:** all tables instead of two. The other paths are only 0.7 GB together in n8n.
