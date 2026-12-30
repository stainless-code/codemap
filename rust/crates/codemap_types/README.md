# codemap_types

What codemap answers and which settings it takes, described for other languages.
There is one description, which the program uses itself: the types of the answers
in Rust, and the table that checks a config. `just types` makes a JSON Schema and
TypeScript types of them, in [`npm/codemap/types`](../../../npm/codemap/types).
Clients for other languages start from the schemas.

```ts
import type { Answers } from "@stainless-code/codemap";

const impact: Answers["impact"] = JSON.parse(output); // of codemap impact save --json
const total: Answers["query --summary"] = JSON.parse(other);
```

| Module       | What it does                                                               |
| ------------ | -------------------------------------------------------------------------- |
| `answers`    | the list: each command with the type of its answer                         |
| `typescript` | writes a schema as types of TypeScript                                     |
| `check`      | compares an answer with its type, for tests; a field without a type counts |

The program doesn't use this crate, so nothing of it is in the download.

## A new answer

1. Give it a type with `JsonSchema` and `Serialize`. A comment on a field is published as its description, so write it for the reader of the answer. When the name says too little outside its module, add `#[schemars(rename = "…")]`.
2. Add it to `Answers`, under the command as somebody types it, with only those options that change the form of the answer.
3. Add an example to [`apps/codemap/tests/answers.rs`](../../apps/codemap/tests/answers.rs). Without one, the test fails.
4. Run `just types`.

A new setting needs a line in the table in [`config/check.rs`](../codemap_project/src/config/check.rs), with its description, and `just types`.

Only `Answers`, `ErrorAnswer` and `AnswerFormat` can be imported. The other names may change at any time; their fields may not.

## The version of the format

`ANSWER_FORMAT` goes up when a field that an answer had is gone, has another name or another type; new fields and new values don't change it. Readers see this rule at `AnswerFormat` and `answer_format` in the published types.

`codemap version --json` prints it as `answer_format`, `GET /health` has it, and the schema as `x-answer-format`. The answers themselves don't, because many of them are lists, which have no room for it.

## Rows

The columns of a row come from the SQL, so `Row` is a `Record<string, …>` of text, number, `null` or a `BLOB`. The columns of codemap's own recipes are in their descriptions and not part of the format.

A later `codemap types`, for the recipes of a project, would need:

- **The names of the columns.** SQLite knows them as soon as it has read the statement, without running it.
- **The type of each column.** SQLite knows it only for a column that comes straight from a table, not for `count(*)` or `a || b`. For the others a recipe would have to say it, in a `columns:` beside `params:`, and the rows of a run can check that.
- **Which can be `null`.** `NOT NULL` of the table isn't enough: a `LEFT JOIN` makes any column `null`.
- **The parameters.** These are known today, with type and default.
- **A place in the project** for the file, and a check that it is up to date.
