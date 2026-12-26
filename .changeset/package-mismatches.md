---
"@stainless-code/codemap": minor
---

**The new recipe `package-mismatches` compares `package.json` files with the imports**, in both directions:

```bash
codemap query --recipe package-mismatches
```

- `not imported`: a package is declared, and no file imports it. `evidence` says what was looked at: a script or a config file names it (`found_at` says where), another package uses it, it isn't installed, or no mention was found.
- `not declared`: a file imports a package that no `package.json` above it declares.
- A use counts for the nearest `package.json` that declares the package. `tsc` counts for `typescript`, `x` for `@types/x`, and `react` in an ESLint config for `eslint-plugin-react`.
- `--params include_known_uses=false` leaves out packages with a known use. A gate with that and `"scope": "introduced"` finds a package that a pull request adds and doesn't import.

For your own SQL there are the tables `declared_packages` and `package_mentions` and the view `package_imports`.

By default Codemap now also indexes `.toml` and `.prisma` files, `Dockerfile*`, `Makefile`, files such as `.babelrc`, and the Git hooks `pre-commit`, `pre-push` and `commit-msg`. These new files are read only for the names of your declared packages: the index stores no comment, value or other word of them. From the config files that were indexed before, `package-mismatches` adds only such names too. Files that often hold credentials stay out: `.npmrc`, `.netrc`, `.pypirc`, `.terraformrc`, `.curlrc`, `.wgetrc`, `.envrc`, shell files such as `.bashrc`, `credentials.toml` and `secrets.toml`. Only with `--with-fts` does the index store the whole text of every indexed file.
