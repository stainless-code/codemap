---
"@stainless-code/codemap": minor
---

**The GitHub Action writes one comment on a pull request and keeps it up to date.** Without any input, it has the facts of `codemap changes` and the result of your gates. Only a gate fails the check. The command `codemap audit` is gone, with its MCP tool and HTTP route.

Workflow before:

```yaml
permissions:
  contents: read
  pull-requests: write
  security-events: write
steps:
  - uses: actions/checkout@v4
    with:
      fetch-depth: 0
  - uses: stainless-code/codemap@main
    with:
      mode: audit
      pr-comment: "true"
```

Workflow now:

```yaml
permissions:
  contents: read
  pull-requests: write
steps:
  - uses: actions/checkout@v4
    with:
      fetch-depth: 0
  - uses: stainless-code/codemap@v0
```

- **Use `@v0` instead of `@main`.** The tag moves with each release, so the Action and the CLI fit together.
- **The comment is on by default.** It needs `pull-requests: write`. Without it, and on pull requests from forks, the run says so and passes, and the report is in the summary of the run. Turn it off with `pr-comment: "false"`.
- **`mode: audit` fails with a message that says what to write.** Delete the line.
- **`base` replaces `audit-base` and `gate-base`.** GitHub warns about the old names and ignores them.
- **Code Scanning** gets the gates from a step with `mode: gate`, as before. The default mode uploads nothing.
- **The comment has only the changes of the pull request**, also when the base branch has moved on: the Action compares with the base branch as GitHub merged it. `fetch-depth: 2` is enough for that.
- **`format: annotations` now shows in the pull request.** Before, the lines only went into the file.
- **Findings of a subfolder show at the right file** in Code Scanning. The paths in the SARIF file started at `working-directory`, and GitHub looks for them from the root of the repository. Each folder has its own category now.
- **`output-path` can be absolute** with the upload to Code Scanning, and the output `output-file` is always absolute.
- The default mode needs this version of Codemap or a later one.

What to use instead of `codemap audit`:

| Before                                               | Now                                                                                |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `codemap audit --base main`                          | `codemap changes --base main` for the facts, `codemap gate --base main` for limits |
| `codemap audit --base main --ci` or `--format sarif` | `codemap gate --base main --format sarif`                                          |
| `codemap audit --baseline before`                    | `codemap query --baseline=before-files "SELECT path FROM files"`, once per list    |
| `codemap audit --deprecated-baseline before`         | `codemap query --baseline=before --recipe deprecated-symbols`                      |
| `codemap audit --no-index`                           | `codemap gate --no-auto-index`                                                     |
| tool `audit` with `base`                             | tool `changes` or `gate` with `base`                                               |
| tool `audit` with `baseline_prefix` or `baselines`   | tool `query` or `query_recipe` with `baseline`                                     |

These gates count the same rows as `audit --base` did:

```json
{
  "gates": [
    {
      "name": "New files",
      "sql": "SELECT path FROM files",
      "scope": "introduced",
      "level": "error"
    },
    {
      "name": "New dependencies",
      "sql": "SELECT from_path, to_path FROM dependencies",
      "scope": "introduced",
      "level": "error"
    },
    {
      "name": "Newly deprecated code",
      "recipe": "deprecated-symbols",
      "scope": "introduced",
      "level": "error"
    }
  ]
}
```

- A gate lists what came. For what is gone, use a saved baseline or `codemap changes`. Saved baselines stay as they are.
- Gates come from the merge base, so they count from the first pull request after the one that adds them.
- In SARIF, the rule `codemap.audit.files-added` becomes `codemap.gate.<name of the gate>`. Code Scanning closes the old alerts and opens new ones. A result with only a path now has the path as its message.
- `codemap pr-comment` takes several reports: the JSON of `changes` and `gate`, and SARIF. `--shape` is gone. `--json` prints `{markdown, is_empty}` instead of `{markdown, findings_count, kind}`.
