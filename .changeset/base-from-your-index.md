---
"@stainless-code/codemap": minor
---

The first run with a new base commit takes about half as long and needs less memory. `gate --base`, `audit --base`, `changes --base` and `query --base` copy the index of your project and update the copy to the base commit, instead of indexing it from nothing. On cal.com (6,108 files) the first `gate --base` takes 4.5 s instead of 10.1 s, and 0.3 GB instead of 1 GB.

- With `clones` on it takes 7 s instead of 13 s, because copied code is searched in the whole project again. Without an index, as on a fresh runner, it takes 14 s instead of 18 s.
- Codemap still indexes the base from nothing when the settings, a `tsconfig.json`, the entries of a `package.json` or the installed versions of your own packages differ there, or when 50 or more files do and they are more than a third of the project.
- `audit --base` works with a `databasePath` in the config.
- The GitHub Action guide shows how to keep the index in the cache between runs.
