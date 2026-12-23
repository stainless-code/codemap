---
"@stainless-code/codemap": patch
---

22 recipes that repeated another recipe or command, or helped nobody, are gone. Their ids are now unknown. Some of the replacements answer a little differently; the table says how.

| Removed                                          | Use now                                                                                                                |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `find-symbol-definitions`, `find-symbol-by-kind` | `codemap show <name>` or `codemap show --query 'name:X kind:Y'`                                                        |
| `affected-tests`                                 | `codemap affected`, or the `affected` tool over MCP and HTTP                                                           |
| `refactor-risk-ranking`                          | `fan-in`, which now has `coverage_pct` and `--params without_barrels=true`. It sorts by importers, not by a risk score |
| `fan-out-sample`, `fan-out-sample-json`          | `fan-out`, which now has `sample_targets` (one text, separated by pipes)                                               |
| `call-resolution-stats`                          | `index-summary`, which now counts all calls, those with a known target and the unresolved ones                         |
| `unresolved-call-sites`                          | SQL on `unresolved_calls`                                                                                              |
| `calls-including-heuristic`                      | SQL on `calls` where `provenance = 'heuristic'`                                                                        |
| `barrel-files`                                   | `find-barrel-files`. For the number of exports: SQL on `exports`, grouped by `file_path`                               |
| `find-re-exported-bindings`                      | `find-symbol-references`, for one symbol                                                                               |
| `find-async-functions`                           | SQL on `symbols` where `is_async = 1`                                                                                  |
| `find-side-effect-files`, `files-hashes`         | SQL on `files` (`has_side_effects`, `content_hash`)                                                                    |
| `find-side-effect-imports`                       | SQL on `import_specifiers` where `kind = 'side-effect'`                                                                |
| `find-throws-jsdoc`                              | SQL on `jsdoc_tags`                                                                                                    |
| `markers-by-kind`                                | SQL on `markers`, grouped by `kind`                                                                                    |
| `components-by-hooks`                            | SQL on `components` (`hooks_used`)                                                                                     |
| `unused-type-members`                            | No list any more. `find-references` with a field name shows where it is used                                           |
| `add-jsdoc-deprecated`, `deprecated-usages`      | Edit the comment                                                                                                       |
| `replace-marker-kind`                            | Edit the files, for example with `sed`                                                                                 |

- `codemap show` and `snippet` now give `name_column_start` and `name_column_end`.
- `codemap affected` works as before. A project recipe named `affected-tests` no longer changes it, and there is no `--ephemeral` run of it: use `--state-dir` with a folder outside the project to keep the project untouched.
- Saved baselines and gates that name a removed recipe no longer run.
