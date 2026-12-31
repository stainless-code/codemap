# Judges for Python in `changes` and `affected`

`JUDGE` is an empty folder with the projects in `p/<name>`. The scripts change and commit in there, so use clones of your own.

| Script                                                     | Asks                                               | Against                              |
| ---------------------------------------------------------- | -------------------------------------------------- | ------------------------------------ |
| `changes-judge.py <codemap> <project> <commits>`           | `changes` on real commits: added, changed, removed | Python's own `ast`                   |
| `gone-judge.py <codemap> <project> <functions>`            | who still uses a function that was deleted         | the files with new errors of Pyright |
| `coverage.sh` and `coverage-judge.py <codemap> <project>…` | which test files `affected` misses                 | the coverage of each test            |

The last results, from 31 December 2026:

- **`changes`:** 146 of 152 declarations in 80 commits of marshmallow and starlette, none too many.
- **Deleted functions:** all users in other files were named, for 28 functions. Pyright also reports errors that only follow from others.
- **`affected`:** flask 0 of 273 pairs missed, httpie 0 of 971, celery 0 of 2,696, poetry 115 of 3,896, 3 of them without a word.
