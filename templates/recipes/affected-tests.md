---
anchor: file
plan_scope: importers
plan_depth_param: max_depth
category: Graphs & types
params:
  - name: changed_files
    type: string
    required: true
    description: Project-relative changed paths joined with ASCII RS (char 30); built by `codemap affected`.
  - name: test_glob
    type: string
    required: false
    description: Optional SQLite GLOB on files.path; when set, replaces default suffix globs (test_suites files also match, unless test_glob_only).
  - name: max_depth
    type: number
    required: false
    default: 50
    description: Maximum reverse-dependency hops from each changed file (0 = only directly-changed test files).
  - name: test_glob_only
    type: boolean
    required: false
    default: false
    description: When true, return only files matching test_glob (or the default *.test.* / *.spec.* suffixes when test_glob is omitted); files indexed as test_suites are not included on that basis alone.
actions:
  - type: run-affected-tests
    description: "Test file paths only — CI composes the exit policy and runner command."
---

Tests that transitively import changed files when selecting a test run after edits.

Reverse BFS on `dependencies` from changed source files → test files that transitively import them (or match test detection). Every resolved edge counts: static imports, `export … from` re-export sources (barrel files), and resolved dynamic `import()`. So a test that reaches a file only through a barrel or a lazy `import()` is still returned.

**Test detection:** always includes indexed `test_suites.file_path`, unless `test_glob_only` is true. When `test_glob` is omitted, also matches default `*.test.*` / `*.spec.*` suffix globs (SQLite `GLOB`; `*` matches `/`). When `test_glob` is set, it **replaces** those default suffix globs (not additive). Empty `test_glob=""` disables suffix matching but keeps `test_suites` (with `test_glob_only`, an empty glob matches nothing). With `test_glob_only=true`, only glob-matched files are returned (the given `test_glob`, or the defaults when omitted), so a helper that merely contains a `test()` call drops out.

**Depth:** `impact_depth` is the shortest hop count from any changed file, and each test appears once. 0 = the test file itself changed. `max_depth=0` on a non-test source returns `[]`. Expansion runs while `depth < max_depth` (same sentinel as `codemap impact`).

**Own packages:** this recipe follows only imports that lead to an indexed file. `codemap affected` (MCP/HTTP: `affected`) also selects tests whose import of an own package leads to a build (`dist/…`) without a certain source, or nowhere, and marks them with `package_fallback`. Prefer it to pick tests in a monorepo.

**Not a verdict** — output is file paths + hop depth; CI decides whether to run, skip, or fail.

```bash
codemap affected --json
git diff --name-only origin/main | codemap affected --stdin --json
codemap query --recipe affected-tests --params changed_files=src/lib/complexity-fixture.ts --json
```

Each row: `test_path`, `impact_depth`, optional per-row `actions` (same as `--json` recipe output).
