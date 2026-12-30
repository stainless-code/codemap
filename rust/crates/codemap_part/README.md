# codemap_part

Which files a question needs, for the first question in a project without an index: an index of these files answers it long before one of the whole project is there. Port of the part of `query-planner.ts` that reads the disk.

```rust
let question = Question::of_recipe(&recipe, &values);
let choice = choose(&config, &codemap_index::modules(&config), &question)?;
match choice.files {
    Files::Only(files) => {}
    Files::All(reason) => {}
}
```

It reads every file of the project as text, so ask only if there is no complete index.

| Question                           | Files                                                             |
| ---------------------------------- | ----------------------------------------------------------------- |
| `Mentions`: `find-references save` | those with the word `save`, unless that is more than a quarter    |
| `Files`: `importers-of-file`       | the named ones, and those around them as far as the recipe's plan |
| `Affected`: `affected src/save.ts` | those that import it, also through a package by its name          |
| `Names`, `All`                     | all                                                               |

Imports are found without a parser, also in comments. A file too many costs a few milliseconds, one too few would make the answer wrong.

`tests/cases.json` has the files that the TypeScript version chooses. `src/part-cases.test.ts` checks that it still does.

## Differences

- **`--print-plan` always reads the files.** The TypeScript version asks the index if there is one, for which it has a second planner of 1,000 lines that no answer uses. Here the option shows what the first run reads, with an index or without.
- **`affected --max-depth 2` reads one step more**, so that the index also knows whether the search was cut. The TypeScript version refuses the same question with `--no-auto-index`, here it has an answer.
- **`show deeplyNested` with `autoIndex: false`** answers from an index of some files if every file with that name is in it, as recipes do. The TypeScript version always wants the whole index.
- **`--ephemeral`** puts the index into a temporary folder, not into memory. The next run removes what a killed one has left there.
