# codemap_modules

Where imports lead, and what follows from that: packages, cycles, barrels, re-exports. It ports `src/resolver.ts` and what that uses, and from `src/application/` the packages, `cycles-engine.ts` and the re-export chains of `bindings-engine.ts`, for a full rebuild.

```rust
codemap_db::rebuild(&mut db, |db| {
    codemap_db::create_tables(db)?;
    // … all rows of the files …
    let modules = Modules::new(root, Tsconfig::Nearest);
    modules.resolve_imports(db)?;
    codemap_db::create_indexes(db)?;
    modules.link(db)?;
    codemap_names::rebuild(db, &mut |file, source| modules.is_library(file, source))?;
    codemap_db::create_link_indexes(db)
})?;
```

## In which order

1. **All rows of the files.** This crate reads `files`, `symbols`, `imports`, `import_specifiers`, `exports` and `dynamic_imports`. What it fills stays empty.
2. **`resolve_imports`** fills `imports.resolved_path`, `exports.re_export_resolved_path`, `dynamic_imports.resolved_path` and `dependencies`. Before the indexes, because it changes columns that they hold. `files` has to be in the order in which the TypeScript version inserts it, sorted by path: oxc-resolver remembers a tsconfig as it first met it.
3. **`codemap_db::create_indexes`.**
4. **`link`** fills `files.is_barrel`, `package_entries`, `declared_packages`, `package_mentions`, `module_cycles` and `re_export_chains`. It doesn't read `bindings`, so `codemap_names` can run before or after.

`is_library` and `resolve` answer for a single import at any time.

`Modules` remembers what it read from the disk. **Each run needs a new one,** also in a process that keeps running. `root` can be any path to the project, and every path in the index is relative to its real path. The connection needs `foreign_keys` off, as in `codemap_db::rebuild`.

## How it works

- **`resolver.rs`** asks oxc-resolver, and then what that doesn't know: `paths` for files that no tsconfig includes, `customConditions`, the source behind a build, declarations. One oxc-resolver for each set of options, as in the TypeScript version. Those without a tsconfig share what they know of the disk.
- **`tsconfig/`** reads tsconfigs with TypeScript's rules, `own_packages.rs` the packages of the project, `own_source.rs` leads from `dist/a.js` to `src/a.ts`.
- **`export_graph.rs`** follows re-exports, for cycles and for chains.
- **`packages/`** reads manifests, lockfiles, configs and scripts. Its longer regular expressions are those of the TypeScript version, read by [`regress`](https://github.com/ridiculousfish/regress), which knows JavaScript's syntax.

**Faster than the TypeScript version** for one reason above all: oxc-resolver forgets that it couldn't load a tsconfig, for example because it extends a package that isn't installed, and reads it again for each import. This crate remembers the failure.

## Not here yet

- **Updates.** `resolve` and `is_library` work for single files. `refreshUnchangedModuleEdges`, `import-places.ts` and `canTypeLinksChange` are missing. `link` expects empty tables.
- **`gate --base`.** It indexes an extracted commit whose `node_modules` are links into the project, and maps the paths back (`remapPrefixes`).
- **`meta`:** `resolution_coverage` and `import_folders`.

## Known differences

None in what the checks cover. By reading:

- A manifest that nests more than 128 levels deep, or that has half of an emoji as `\ud83d`, counts as unreadable.
- An inner wildcard in `workspaces` together with `@(a|b)`, `!(a)` or `+(a)` finds nothing.
- Windows is untested.

## Checks

```bash
cargo test -p codemap_modules                     # tests/cases, the same as src/module-cases.test.ts
cargo run --profile fast -p modules <project> <expected.db> <new.db>
bun tasks/compare.ts <expected.db> <new.db>       # a whole project
```

**A new case** is a file in `tests/cases` with only `"files"`, and if needed `"links"` and `"tsconfigPath"`. `just cases` fills in the rest. `tests/tables.json` lists the columns that are compared.

## Bugs in the TypeScript version

Copied, so that both give the same rows. To be fixed there first.

1. **A `package.json` that begins with a byte order mark loses its workspaces.** `import "@w/core"` then leads nowhere. `readManifestPatterns` parses the text as it is, while `readManifest` removes the mark.

2. **The same mark in an installed `package.json`** makes the package count as not installed: its commands are unknown. Found in `readInstalled`.

3. **A list on one line in `pnpm-workspace.yaml` isn't read,** so the packages of the project aren't found.

   ```yaml
   packages: ["packages/*"]
   ```

4. **A workflow with Windows line ends has no commands.** Every package in it is only a possible mention, because `.` in `SCRIPT_KEY` doesn't match `\r`.

   ```yaml
   steps:
     - run: vite build
   ```

5. **A script with a number as its name hides the lines of the others.** JavaScript lists `"1"` first, and the search for the text only goes forward. `vite` gets no line here:

   ```json
   {
     "scripts": {
       "dev": "vite",
       "1": "tsx"
     }
   }
   ```

6. **`$$` in an import of an own package means `$`,** because `replaceAll("*", rest)` reads it as a pattern. With `"./*": "./dist/*.js"`, the import `@w/core/$$a` leads to `src/$a.ts`, although `src/$$a.ts` is there.

Not wrong, but slow: it doesn't remember a tsconfig that it couldn't load either, see above.
