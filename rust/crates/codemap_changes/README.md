# codemap_changes

What a change does, for whoever reviews or continues it. Both sides are asked: the index of the project and the one of the base commit, see `codemap_commits`.

- **`changes`**: declarations that were added, changed or removed, with their uses, sizes and nearest tests; what nobody uses any more; exports, packages, import cycles and settings. Port of `change-*.ts` and `lost-uses.ts`. In Python and Go, and for members in TypeScript, `removed_but_may_be_used` has what is gone without a known use, although only the name fits somewhere, a text names it, or a tool runs it. The TypeScript version says of these that nobody used them.
- **`pr_comment`**: one Markdown comment from the JSON or SARIF of other commands. Port of `pr-comment-engine.ts`.
- **`gate`**: questions whose rows are counted against a limit. `Limits` says which count: those of the project, or of the commit where the change starts. `run_gates` asks them. Port of `gate-*.ts` and `starter-gates.ts`.

```rust
let base = changes::find_base(root, "origin/main")?;
let settings = SettingsOfChange::read(location, &base.commit, None, &mut warn)?;
let question = Question { config: &config, base, settings, limit: Some(DEFAULT_LIMIT) };
let facts = changes::find_facts(question, open, &mut warn)?;
```

```rust
let limits = Limits::of_base(location, "origin/main", &mut warn)?;
let config = limits.config(location, &overrides, &mut warn)?;
let result = run_gates(&limits, &config, open, &mut warn)?;
```

A server that has loaded its settings calls `limits.check_loaded(&config, name)` in place of `limits.config`: its index has to be built with the settings of the base.

`open` opens the index of the project and brings it up to date. If the base has no index yet, it runs twice: a new base starts with a copy of that index, and files may have changed meanwhile. The facts are data. `changes::render` makes Markdown of them.

A comment on GitHub has a longest size. `comment::fit` leaves out rows until it fits, and says how many and which command shows them.

## Checks

```bash
just outside src/cli/cmd-gate.test.ts src/cli/cmd-pr-comment.test.ts src/cli/cmd-base-index.test.ts
# These two call functions. The second preload asks the program in their place.
cd .. && bun test --preload ./rust/tasks/against-rust.ts --preload ./rust/tasks/changes-against-rust.ts src/application/change-facts.test.ts src/application/pr-comment-engine.test.ts
```

## Differences

- **New and deleted files without a declaration are listed** in `files.without_changed_declarations`. The TypeScript version forgets them as soon as the change adds or removes a declaration anywhere: add `a.ts` with `export function a() {}` and `b.ts` with `import "./a"`, and only Rust names `b.ts`.
- **The fields of `lost_last_use` always come in one order.** In the TypeScript version `used_before` stands before `test_files` for a file, and behind it for a name.
- **The answer says which config isn't run.** If a change has a `config.ts` that would have to be run, the TypeScript version says that it "would have to run the config file". Rust says that it doesn't run the one of the change: the one of the base may run, see `codemap_commits`.
- **`gate` says when there is no change to look at.** On the main branch, `gate --base main` compares the commit with itself, and gates with the scope `introduced` or `changed` pass whatever is in it. The TypeScript version says nothing about it.
- **A command that refuses leaves no state folder behind.** With `--state-dir` outside of the repository, or a `--base` that doesn't exist, the TypeScript version of `gate` and `query` creates the folder first.
- **An import through an alias that leads nowhere counts as a possible use.** In a fresh checkout of a project whose `tsconfig.json` extends a file that an install writes, `$lib/api` leads to no file. The TypeScript version says "no use outside of tests found". Rust names the files with such an import, in `possible_uses` and `unknown.may_import_change`, and gives no `nearest_test`.
- **A changed lock file says which packages are different.** `package_updates` has them, as in `affected`. The TypeScript version counts the file as not compared.
- **An unknown option of `gate` is refused** in the words of the other commands, not in those of Node's `parseArgs`.
