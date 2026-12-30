# codemap_glob

Finds files by the patterns of `include`, with the rules of tinyglobby and picomatch: `dot` and `posix` are on, links are never followed.

Both versions read `tests/cases.json` (`src/glob-cases.test.ts`).

## Differences

Of 6,000 random patterns, 95 took other files. All of them nest groups in a way that nobody writes, for example `{{1..3}a}*/*` or `+(*[0-9]|?)?`. In picomatch, such groups lose their meaning:

- A `*(…)` or `+(…)` with alternatives that overlap is plain text there.
- Braces in braces without a comma are half text, half pattern.
- `?` takes half of a character such as `👍`, which has two units in JavaScript. Here it takes a whole one.
