---
"@stainless-code/codemap": minor
---

The first run with a new base commit is about three times as fast and needs less than half the memory. `gate --base`, `audit --base`, `changes --base` and `query --base` copy the index of your project and update the copy to the base commit, instead of indexing it from nothing. On cal.com (6,108 files, 13 changed) the first `gate --base` takes 3.6 s instead of 11.7 s, and 0.4 GB instead of 1.2 GB.

- With `clones` on it takes about half as long as before, because copied code is searched in the whole project again.
- Codemap still indexes the base from nothing when the settings, a `tsconfig.json`, the entries of a `package.json` or the installed versions of your own packages differ there, or when more than a third of the files do.
- `audit --base` works with a `databasePath` in the config.
- The GitHub Action guide shows how to keep the index in the cache between runs.
