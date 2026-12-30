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
| `Files`: `affected src/save.ts`    | the named ones, and those around them as far as the recipe's plan |
| `Names`, `All`                     | all                                                               |

Imports are found without a parser, also in comments. A file too many costs a few milliseconds, one too few would make the answer wrong.

`tests/cases.json` has the files that the TypeScript version chooses. `src/part-cases.test.ts` checks that it still does.
