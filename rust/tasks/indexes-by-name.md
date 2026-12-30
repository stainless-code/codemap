# The indexes by name

Whether an index of the schema is worth its place. Four of them are sorted by a name or a kind, so an update writes to them all over the file. `codemap_db/src/schema/indexes.sql` has them. Measured on 30 December 2026, nothing is changed yet: a change needs a new schema number.

**What each costs**, in vscode with 19,492 files and an index of 6.0 GB. "Pages" are those that differ after a switch to a branch with 150 other files, 65,500 in all.

| Index                       | Size   | Share  | Pages in a switch |
| --------------------------- | ------ | ------ | ----------------- |
| `idx_references_name`       | 880 MB | 14.7 % | 18,000            |
| `idx_symbols_name_covering` | 229 MB | 3.8 %  | 5,600             |
| `idx_calls_callee`          | 223 MB | 3.7 %  | 6,200             |
| `idx_symbols_kind`          | 161 MB | 2.7 %  | 5,400             |

**What gets slower without it**, in cal.com with an index of 354 MB: all 50 recipes and 18 other questions, median of 5 runs by turns, load 29. The rest stayed within the spread.

| Question                                    | With all | Without it | Index                       |
| ------------------------------------------- | -------- | ---------- | --------------------------- |
| `impact` of a function that many call       | 194 ms   | 2,134 ms   | `idx_references_name`       |
| recipe `unused-imports`                     | 204 ms   | 1,273 ms   | `idx_references_name`       |
| recipe `deprecated-symbols`                 | 123 ms   | 404 ms     | `idx_references_name`       |
| `rename`                                    | 472 ms   | 681 ms     | `idx_references_name`       |
| `impact` of a function that few call        | 186 ms   | 360 ms     | `idx_references_name`       |
| recipe `find-references`                    | 28 ms    | 144 ms     | `idx_references_name`       |
| recipe `call-path`                          | 51 ms    | 3,181 ms   | `idx_symbols_name_covering` |
| `trace`                                     | 174 ms   | 2,725 ms   | `idx_symbols_name_covering` |
| recipe `exported-functions-without-callers` | 369 ms   | 826 ms     | `idx_symbols_name_covering` |
| recipe `unimported-exports`                 | 579 ms   | 798 ms     | `idx_symbols_name_covering` |
| recipe `exported-functions-without-callers` | 369 ms   | 33,020 ms  | `idx_calls_callee`          |
| `trace`                                     | 174 ms   | 1,152 ms   | `idx_calls_callee`          |
| recipe `call-path`                          | 51 ms    | 611 ms     | `idx_calls_callee`          |
| recipe `find-call-sites`                    | 43 ms    | 318 ms     | `idx_calls_callee`          |

**No question needs `idx_symbols_kind`.** `call-path`, `exports-by-coverage`, `type-ancestors` and every update use it, as `EXPLAIN QUERY PLAN` says. But ten recipes that seemed slower without it weren't in 15 runs each.

**Who else uses them:** the examples `SELECT … WHERE name = …` and `WHERE callee_name = …` in the rule for agents, `docs/architecture.md` and the pages about the schema. SQL that people write themselves isn't known.

**Not looked at:** smaller ones, such as `symbols(name, kind, file_path)` without the other six columns.
