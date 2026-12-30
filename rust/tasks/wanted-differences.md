# Wanted differences

Tests of the TypeScript version that fail against this one, and should. Whoever counts the open tests of `just outside` can leave these out. Everything else that fails is still to be done.

A test belongs here only if somebody has decided that the other answer is better. The README of the crate says why, with an example.

## src/cli/cmd-query-plan.test.ts

- query --print-plan — symbol anchor > reads declaring files and one-hop neighbours from an existing index: With an index, the plan also has files around the declaration, which `find-references` doesn't read. Here it has those with the name.
- query --print-plan — symbol anchor > plans an exported alias from the exports table: `find-export-sites` finds files that don't spell the name, so a run without an index reads the whole project. The plan says so.
- query --print-plan — symbol anchor > plans the call closure a recipe walks at its depth: Its files are known only from an index. The run without one reads the whole project, so the plan says `full`.
- query --print-plan — symbol anchor > plans the type hierarchy type-ancestors walks: Its files are known only from an index. The run without one reads the whole project, so the plan says `full`.
- query --print-plan — index state > reports an index that lacks the planner tables: It expects a remark about the state of the index, which the plan doesn't read here.
- query --print-plan — index state > probes the tables the selected plan reads, not just two of them: It expects a remark about the state of the index, which the plan doesn't read here.
- query --print-plan — index state > reports a walk the index cannot answer, without dropping the rest: It expects a remark about the state of the index, which the plan doesn't read here.
- query --print-plan — index state > reports an index it cannot open read-only: It expects a remark about the state of the index, which the plan doesn't read here.
- query --print-plan — project-local recipes > derives an anchor for an undeclared project recipe: A recipe of the project that is about a name always reads the whole project, in the TypeScript version too. Its plan names files only with an index, here it says `full`.
- query --print-plan — stale index > text-scans instead of trusting an index that predates an added symbol: It expects a remark about the state of the index, which the plan doesn't read here. The files are the expected ones.
- query --print-plan — stale index > treats an index that predates a deletion as stale: It expects a remark about the state of the index, which the plan doesn't read here.
- query --print-plan — stale index > trusts the index when auto-index is disabled, matching the run: It plans from an index. Here the plan always comes from the files.
- query --print-plan — name predicates > reports full when the recipe matches names with LIKE: The plan says `full`, as expected, but with another reason: it doesn't look at the SQL of a recipe.
- query --print-plan — name predicates > reports full when the name column sits inside an expression: The plan says `full`, as expected, but with another reason: it doesn't look at the SQL of a recipe.
- query --print-plan — name predicates > reports full for a collated pattern on the name column: The plan says `full`, as expected, but with another reason: it doesn't look at the SQL of a recipe.
- query --print-plan — name predicates > reports full when the quoted name column is matched with LIKE: The plan says `full`, as expected, but with another reason: it doesn't look at the SQL of a recipe.
- query --print-plan — name predicates > keeps a plain name equality scoped: A recipe of the project that is about a name always reads the whole project, in the TypeScript version too. Its plan names files only with an index, here it says `full`.
- query --print-plan — quoted table names > recognises a bracketed table name: A recipe of the project that is about a name always reads the whole project, in the TypeScript version too. Its plan names files only with an index, here it says `full`.
- query --print-plan — quoted table names > recognises a backtick-quoted table name: A recipe of the project that is about a name always reads the whole project, in the TypeScript version too. Its plan names files only with an index, here it says `full`.
- query --print-plan — call walk files > keeps the file that records an edge without declaring either endpoint: A recipe of the project that is about a name always reads the whole project, in the TypeScript version too. Its plan names files only with an index, here it says `full`.
- query --print-plan — legacy calls table > reports full with a note when calls lacks provenance: The plan says `full`, as expected, but it doesn't look at the tables of an old index.

## src/cli/cmd-affected-package-fallback.test.ts

- codemap affected with an `exports` map > answers from a partial index that must not change: `affected` without an index makes none. It reads the imports of all files into memory, so there is no partial index to answer from.

## src/cli/cmd-affected-summary.test.ts

- affected --with-summary on a scoped index > reports how much of the repo it covers: `affected` without an index makes none. It reads the imports of all files into memory, so the summary says `full`.
- affected --with-summary on a scoped index > doesn't trust a frozen index that stops at the cap: `affected` without an index makes none. It refuses with `--no-auto-index`, as expected, but says that there is no index, not that `codemap --full` completes it.

## src/application/index-guard.test.ts

- CLI transports > refuses `codemap show` on a partial index with automatic indexing off: The partial index has every file with this name, so `show` answers from it, as recipes do.
- CLI transports > answers `codemap affected --stdin` and refuses it with automatic indexing off: `affected` without an index makes none. It reads the imports of all files into memory, so the refusal says that there is no index, not that it is partial.
