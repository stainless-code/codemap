# codemap_part

Which files a question needs, for the first question in a project without an index: an index of these files answers it long before one of the whole project is there. Port of the part of `query-planner.ts` that reads the disk.

```rust
let question = Question::of_recipe(&recipe, &values);
let opened = open_part(&config, &need, &|| part_to_add(&config, &question), &mut report)?;
```

`choose` also says why a question needs the whole project, and which paths of it lead to no file.

It reads every file of the project as text, so ask only if there is no complete index.

| Question                           | Files                                                             |
| ---------------------------------- | ----------------------------------------------------------------- |
| `Mentions`: `find-references save` | those with the word `save`, unless that is more than a quarter    |
| `Files`: `importers-of-file`       | the named ones, and those around them as far as the recipe's plan |
| `Names`, `All`                     | all                                                               |

`affected` isn't among them. In a workspace, a change can concern everyone who imports the package, which soon is half of the project. It reads the imports of all files instead, see `open_links` in `codemap_index`.

Imports are found without a parser, also in comments. A file too many costs a few milliseconds, one too few would make the answer wrong.

`tests/cases.json` has the files that the TypeScript version chooses. `src/part-cases.test.ts` checks that it still does.

## Differences

- **`--print-plan` always reads the files.** The TypeScript version asks the index if there is one, for which it has a second planner of 1,000 lines that no answer uses. Here the option names the files that a run without an index reads, and says `full` where that run reads the whole project: for a recipe of the project about a name, or one that follows calls.
- **`show deeplyNested` with `autoIndex: false`** answers from an index of some files if every file with that name is in it, as recipes do. The TypeScript version always wants the whole index.
