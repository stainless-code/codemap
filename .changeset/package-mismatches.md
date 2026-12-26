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

For your own SQL there are the tables `declared_packages` and `config_words` and the views `package_mentions` and `package_imports`.

By default Codemap now also indexes `.toml` and `.prisma` files, `Dockerfile*`, `Makefile`, files such as `.babelrc`, and the Git hooks `pre-commit`, `pre-push` and `commit-msg`. `.npmrc` stays out, because it can hold a token. Only their markers and the names in them are read.
