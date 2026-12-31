# The indexes by name

Whether an index of the schema is worth its place. Four of them are sorted by a name or a kind, so an update writes to them all over the file. `codemap_db/src/schema/indexes.sql` has them. Measured on 30 December 2026.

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

**`idx_symbols_kind` is gone,** with 16 others that no question and no update needs. Only `type-ancestors` and `type-descendants` were slower without it, because they went through all classes before they compared the name. Now they begin with the name, and take 0.3 ms instead of up to 196. A small index for namespaces took its place, because every update reads those. The index of n8n is 277 MB smaller, 5.7 %, and a full run of cal.com takes 4 % less CPU.

**Two are kept that no query plan shows:** `idx_decorators_target` and `idx_test_suites_parent`. The foreign keys look into them for each symbol that is deleted.

**Who else uses them:** the examples `SELECT … WHERE name = …` and `WHERE callee_name = …` in the rule for agents, `docs/architecture.md` and the pages about the schema. SQL that people write themselves isn't known.

**Not looked at:** smaller ones, such as `symbols(name, kind, file_path)` without the other six columns.
