# codemap_modules

Where imports lead, and what follows from that: packages, cycles, barrels, re-exports. It ports `src/resolver.ts` and what that uses, and from `src/application/` the packages, `cycles-engine.ts` and the re-export chains of `bindings-engine.ts`, for a new index and for updates.

```rust
let listed_at = /* now, in milliseconds: `files_listed_at` in `meta` */;
let inputs = ResolverInputs::read(&settings.project, &git_files);
let fingerprint = Fingerprint::new(&settings, &inputs, commit);
codemap_db::rebuild(&mut db, |db| {
    codemap_db::create_tables(db)?;
    // … all rows of the files …
    let modules = Modules::new(root, Tsconfig::Nearest);
    modules.resolve_imports(db)?;
    codemap_db::create_indexes(db)?;
    modules.link(db)?;
    codemap_names::rebuild(db, &mut |file, source| modules.is_library(file, source))?;
    codemap_db::create_link_indexes(db)?;
    modules.write_meta(db, &inputs, listed_at)?;
    codemap_db::set_meta(db, "index_fingerprint", &fingerprint.to_string())
})?;
```

## In which order

1. **`ResolverInputs::read` and `Fingerprint::new`,** before any file is read. What changes during the run is then noticed by the next one. `git_files` are the paths of `codemap_project::git::list_files`, empty without a repository.
2. **All rows of the files.** This crate reads `files`, `symbols`, `imports`, `import_specifiers`, `exports` and `dynamic_imports`. What it fills stays empty.
3. **`resolve_imports`** fills `imports.resolved_path`, `exports.re_export_resolved_path`, `dynamic_imports.resolved_path` and `dependencies`. Before the indexes, because it changes columns that they hold. `files` has to be in the order in which the TypeScript version inserts it, sorted by path: oxc-resolver remembers a tsconfig as it first met it.
4. **`codemap_db::create_indexes`.**
5. **`link`** fills `files.is_barrel`, `package_entries`, `declared_packages`, `package_mentions`, `module_cycles` and `re_export_chains`. It doesn't read `bindings`, so `codemap_names` can run before or after.
6. **`write_meta`** writes `resolution_coverage`, `import_folders`, `tsconfig_files` and `tracked_manifests`. It reads what `resolve_imports` filled. `index_fingerprint` is written by the caller, who knows whether the churn could be read: if not, `fingerprint.churn` has to be `""`, and the next run tries again.

`is_library` and `resolve` answer for a single import at any time.

**The index of another commit** has its files in a folder of its own, whose `node_modules` are links into the project. `Modules::of_commit` takes each `Moved { from, to }` and maps the paths back.

`Modules` remembers what it read from the disk. **Each run needs a new one,** also in a process that keeps running. `root` can be any path to the project, and every path in the index is relative to its real path. The connection needs `foreign_keys` off, as in `codemap_db::rebuild`.

## An update

`update.rs` has the counterparts, for an index whose changed files have new rows:

1. **`resolve_imports_of`** resolves the imports of the files that were read.
2. **`relink`** resolves those of other files again where they can lead elsewhere: the target came or went, the project was moved, packages were installed, or a folder that decides about the import looks different. `import_folders` in `meta` holds these folders.
3. **`update_packages`** writes the tables about packages again if a `package.json`, any file that came or went, or an install can change them. Otherwise only the mentions in the files that were read.
4. **`update_meta`** does what `write_meta` does, and reads the imports only if some have changed.

`ModuleLinks` before and after an edit, and `can_type_links_change`, tell whether the cycles have to be found again.

`module_cycles.path` holds the shortest way around from each file. In a ring of thousands of files that import each other one after the other, that is a way through all of them for each, so its size grows with the square.

## The fingerprint

Seven hashes with `:` between them. The next run compares them with its own.

| Part         | What it holds                                                       | If it changed                                                |
| ------------ | ------------------------------------------------------------------- | ------------------------------------------------------------ |
| `settings`   | `SCHEMA_VERSION`, what to index, the tsconfig setting               | a new index in a project that was moved                      |
| `extraction` | `settings`, and what counts in the manifests and tsconfigs          | a new index in any other project                             |
| `boundaries` | the boundaries                                                      | the index counts as out of date; every run writes these rows |
| `rules`      | the rules                                                           | the same                                                     |
| `entryFiles` | the entry files                                                     | the same                                                     |
| `installed`  | places and times of `node_modules`, its `@scopes` and the lockfiles | imports of packages are resolved again                       |
| `churn`      | the settings of the churn, its file, the commit                     | the churn is read again                                      |

**The version of the program isn't in it,** only `SCHEMA_VERSION`. Both versions accept each other's index as long as they share that number.

## How it works

- **`resolver.rs`** asks oxc-resolver, and then what that doesn't know: `paths` for files that no tsconfig includes, `customConditions`, the source behind a build, declarations. One oxc-resolver for each set of options, as in the TypeScript version. Those without a tsconfig share what they know of the disk.
- **`tsconfig/`** reads tsconfigs with TypeScript's rules, `own_packages.rs` the packages of the project, `own_source.rs` leads from `dist/a.js` to `src/a.ts`.
- **`export_graph.rs`** follows re-exports, for cycles and for chains.
- **`inputs/`** finds the manifests, tsconfigs and installed packages, `disk_state.rs` tells whether a file or folder has changed.
- **`packages/`** reads manifests, lockfiles, configs and scripts. Its longer regular expressions are those of the TypeScript version, read by [`regress`](https://github.com/ridiculousfish/regress), which knows JavaScript's syntax.

**Faster than the TypeScript version** for one reason above all: oxc-resolver forgets that it couldn't load a tsconfig, for example because it extends a package that isn't installed, and reads it again for each import. This crate remembers the failure.

## Known differences

- **`installed` has a fixed order,** see bug 7. The value is the one that the TypeScript version computes at its next update, so it accepts the index.
- **`import_folders` also has the folders with the sources of an own package,** in another order. Without a build, `@w/new` leads to `src/a.ts` only as long as there is no `src/a.tsx` beside it, so a second file there changes the answer. The TypeScript version notices that for files of the index, by the name of the package, but not for an ignored one.
- **`#inner` leads nowhere if the package has no such entry in its `imports`.** With a `baseUrl`, oxc-resolver takes it as a place in the file that the package itself leads to. The TypeScript version stores `b.js#inner`, a file that isn't there.
- `import_folders` lists the `@scopes` of a folder in alphabetical order, as Node does. Bun takes them as the disk has them.

By reading, not seen in a check:

- `excludeDirNames` are plain names. The TypeScript version puts them into a glob, so `*` has a meaning there.
- On Windows a file has no inode and no change time here, so the hashes differ from the TypeScript version.
- A manifest that nests more than 128 levels deep, or that has half of an emoji as `\ud83d`, counts as unreadable.
- An inner wildcard in `workspaces` together with `@(a|b)`, `!(a)` or `+(a)` finds nothing.
- A tsconfig that the config names goes into the fingerprint as its way from the project, with `/`. So the hash stays the same for `C:\a`, `c:/a` and `\\?\C:\a`, and if the project is reached through a link. A file outside of the project counts where it really is; the TypeScript version takes its path as it is written.

## Checks

```bash
cargo test -p codemap_modules                     # tests/cases, the same as src/module-cases.test.ts
bun tasks/modules/settings.ts <project> > settings.json
cargo run --profile fast -p modules <project> <expected.db> <new.db> settings.json
bun tasks/compare.ts <expected.db> <new.db>       # a whole project
```

**A new case** is a file in `tests/cases` with only `"files"`, and if needed `"links"`, `"config"` (as in `.codemap/config.json`) and `"isRepository"`. `just cases` fills in the rest. `tests/tables.json` lists the columns that are compared, `tests/default-settings.json` the settings that a case leaves out.

The cases don't hold `installed`, nor what stands for a folder in `import_folders`: both depend on times and places. `tasks/compare.ts` leaves out `meta` too. For these, let the TypeScript version update the new index: it must say "Index is up to date" and keep `indexed_at`.

## Bugs in the TypeScript version

Copied, except for the last three, so that both give the same rows. To be fixed there first.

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

7. **The first update after a full run believes that packages were installed,** and resolves all their imports again. A full run hashes the lockfiles and `node_modules` in the order of the disk, an update in the order of Git. In a project with six `node_modules`, `installed` went from `c982…` to `c397…` although nothing had changed. `discoverManifestPaths` in `index-fingerprint.ts` should give the order of `findManifests` in `git-tree.ts`. **Not copied:** this crate always uses the order of the update.

8. **An edit that adds only an `import()` doesn't remember where it looked.** If its target comes later and isn't in the index, the next update doesn't notice:

   ```ts
   // the edit adds this line; Git ignores src/dist/, which doesn't exist yet
   export const late = () => import("./dist/g");
   ```

   `import_folders` gets no entry for `src`. After a build has written `src/dist/g.ts`, an update says "Index is up to date" and `dynamic_imports.resolved_path` stays empty until the next full run. **Not copied.**

9. **A `tsconfig.json` or `package.json` in a folder such as `dist` isn't noticed if Git doesn't track it.** Files that Git tracks there are in the index, and the resolver reads the config beside them:

   ```sh
   # Git tracks dist/index.d.ts, with `export { a } from "~/a"`
   echo '{"compilerOptions":{"paths":{"~/*":["../src/*"]}}}' > dist/tsconfig.json
   ```

   An update leaves this export without a target, a full run finds `src/a.ts`. **Not copied:** `beside_tracked_files` adds these files to the fingerprint.

Not wrong, but slow: it doesn't remember a tsconfig that it couldn't load either, see above.
