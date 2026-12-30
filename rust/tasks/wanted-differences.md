# Wanted differences

Tests of the TypeScript version that fail against this one, and should. Whoever counts the open tests of `just outside` can leave these out. Everything else that fails is still to be done.

A test belongs here only if somebody has decided that the other answer is better. The README of the crate says why, with an example.

## src/cli/cmd-affected-package-fallback.test.ts

- codemap affected with an `exports` map > answers from a partial index that must not change: `affected` without an index makes none. It reads the imports of all files into memory, so there is no partial index to answer from.

## src/cli/cmd-affected-summary.test.ts

- affected --with-summary on a scoped index > reports how much of the repo it covers: `affected` without an index makes none. It reads the imports of all files into memory, so the summary says `full`.
- affected --with-summary on a scoped index > doesn't trust a frozen index that stops at the cap: `affected` without an index makes none. It refuses with `--no-auto-index`, as expected, but says that there is no index, not that `codemap --full` completes it.

## src/application/index-guard.test.ts

- CLI transports > refuses `codemap show` on a partial index with automatic indexing off: The partial index has every file with this name, so `show` answers from it, as recipes do.
- CLI transports > answers `codemap affected --stdin` and refuses it with automatic indexing off: `affected` without an index makes none. It reads the imports of all files into memory, so the refusal says that there is no index, not that it is partial.

## src/application/http-server.test.ts

- HTTP server > starts one watcher on the first tool call, not on /health, and keeps it: `codemap serve` watches from the start. The test hands over a watcher of its own, which another program can't use.
- HTTP server > answers the first lookup from the watcher's first look, and checks for every later one: It counts the calls of a function inside the TypeScript version.
