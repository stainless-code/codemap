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

## Files that are loaded by a pattern

`load_patterns` says which files an `import.meta.glob` or `require.context` loads. They have no rows in `dependencies`: `PatternLoads::read` takes the patterns from the index, and they are compared when somebody asks, so a new file counts at once and an update has nothing to do. Without such a call in the project, that is one short query.

## An update

`update.rs` has the counterparts, for an index whose changed files have new rows:

1. **`resolve_imports_of`** resolves the imports of the files that were read.
2. **`relink`** resolves those of other files again where they can lead elsewhere: the target came or went, the project was moved, packages were installed, or a folder that decides about the import looks different. `import_folders` in `meta` holds these folders.
3. **`update_packages`** writes the tables about packages again if a `package.json`, any file that came or went, or an install can change them. Otherwise only the mentions in the files that were read.
4. **`update_meta`** does what `write_meta` does, and reads the imports only if some have changed.

`ModuleLinks` before and after an edit, and `can_type_links_change`, tell whether the cycles have to be found again.

`module_cycles.path` holds the shortest way around from each file. In a ring of thousands of files that import each other one after the other, that is a way through all of them for each, so its size grows with the square.

## Names that nobody imports

When Nuxt builds an app, it writes an import of `useCart` into each file that calls it. `given/` does the same: such an import is a row of `imports` with the `kind` `given`, the source `#imports` or `#components`, and a place without width right behind the first use. So `impact`, `affected`, the cycles and all recipes follow it like any other, and a rename leaves it out.

- **By the folders alone,** as in [Nuxt's docs](https://nuxt.com/docs/4.x/directory-structure): the top of `composables/`, `utils/` and `shared/`, all of `server/utils/`, and `components/`, where `common/TagList.vue` is `<CommonTagList>`. With `app/` and with `layers/*/`, whose names come behind those of the app. The server has other names than the app.
- **A name of the file itself wins,** also a parameter around the use.
- **A name that two files give leads nowhere,** and so does one out of a folder that only the config names. `followed_files` has all others, and for the rest `impact` and `affected` still say that uses may be missing.
- **Every update finds all of them again,** because each file can give a name or hide it, and writes only what is different. Without a `nuxt.config.*` that is one look at the paths.

**Checked in elk** on 31 December 2026, against the list that Nuxt itself writes into `.nuxt/`: 985 of these imports lead to the file that Nuxt names, and none to another one. 9 are types or names of the server, which that list doesn't have. They link 1,829 uses. 1,142 uses of own names stay open, because elk's config names more folders. No row left the lists of unused code, and `affected` found more tests for 3 of 20 files, and fewer for none. 414 rounds of random edits gave the same rows as a new index. elk takes 0.47 s of CPU instead of 0.42 s, and a project without Nuxt what it took before.

`<LazyCart>` counts as an import that runs at once, although Nuxt loads it later, so a cycle through one is called `static`. elk has 4.

## Aliases of Vite

`resolve.alias` of a `vite.config.*` counts like `paths` of a tsconfig, for a name that no tsconfig leads anywhere (`tsconfig/vite.rs`). The config is the one beside the nearest `package.json`. Nobody runs it: `vite_aliases` of `codemap_js` reads what is written down, in an object or as `[{ find, replacement }]`:

- `path.resolve(__dirname, "src")`, also with `import.meta.dirname`, and `fileURLToPath(new URL("./src", import.meta.url))`
- `"/src"`, unless the config has a `root`

**Everything else stays open,** and the answers name such imports as before: a variable, a regular expression, a plugin, `mergeConfig`, and a function that returns more than one config. Webpack, Vue CLI, Babel and Jest have aliases too, which nobody reads here.

Of 344 public configs that a search for "resolve alias" on GitHub gave (31 December 2026), 106 name their sources (`@`, `~`, `src`) there and in no tsconfig. These forms cover 99 of them. The others are two variables, three templates around `path.resolve`, one `resolve("src")` and one `path.join`.

**Checked on 31 December 2026** in three projects without a tsconfig, praeco (Vue), Financify and marketplace (React). Each gave the same imports, edges, uses and calls with its `vite.config.js` as with the same aliases in a tsconfig. Without either, 269 edges between files are missing in praeco, 78 in Financify and 25 in marketplace. 866 rounds of random edits, also of the aliases, gave the same rows as a new index. The time and memory of immich, directus and praeco stayed the same.

If an alias changes, the index is made anew, as after a change of `paths`.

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

## How a file names a module

`resolve` says where a name leads. `name_like` is the way back: how `file` names `target`, written like an import that is there.

```rust
let example = Example { file: "src/main.ts", specifier: "@/old/a.js", target: "src/old/a.ts" };
modules.name_like(example, "src/main.ts", "src/new/a.ts", ImportKind::Import)?; // "@/new/a.js"
```

- **The style is that of the example:** relative, by the same alias, `#name` or package; with the ending of the file, with the one that a compiler gives it (`.js` for `a.ts`), or without one; a folder for its `index`, or `index` written out, as `./a` becomes `./index` and not `.`; `../lib/b` beside `b.ts` still goes through the folder; `?raw` stays.
- **The resolver decides.** Of all names that come into question, the first one counts that it leads to the target. So `./lib/index` comes out if a `lib.ts` stands in front of `./lib`.
- **`Unnamed::Fixed`** if a `package.json`, a `deno.json` or a tsconfig has a line for this very name: that line has to change, not the imports. **`Unnamed::NoName`** if nothing leads there. A file never names another package by a way through the folders, except where the example does.

`Modules::after_move` answers for a project as it will be after a move, see `Planned` in `codemap_disk`.

## How it works

- **`resolver.rs`** asks oxc-resolver, and then what that doesn't know: `paths` for files that no tsconfig includes, `customConditions`, the source behind a build, declarations. One oxc-resolver for each set of options, as in the TypeScript version. Those without a tsconfig share what they know of the disk.
- **`tsconfig/`** reads tsconfigs with TypeScript's rules, `own_packages.rs` the packages of the project, `own_source.rs` leads from `dist/a.js` to `src/a.ts`.
- **`export_graph.rs`** follows re-exports, for cycles and for chains.
- **`inputs/`** finds the manifests, tsconfigs and installed packages, `disk_state.rs` tells whether a file or folder has changed.
- **`packages/`** reads manifests, lockfiles, configs and scripts. Its longer regular expressions are those of the TypeScript version, read by [`regress`](https://github.com/ridiculousfish/regress), which knows JavaScript's syntax.

**Faster than the TypeScript version** for one reason above all: oxc-resolver forgets that it couldn't load a tsconfig, for example because it extends a package that isn't installed, and reads it again for each import. This crate remembers the failure.

## Different on purpose

Better than the TypeScript version. None of the six projects has it, so a comparison reports it. In the cases, `tests/better` holds what is better, `UPDATE_BETTER=1 cargo test -p codemap_modules --test cases` writes it.

- **A query begins at the first `?`,** also if a line break such as U+2028 comes after it: `./loader.js?a\u2028b!./a.js` leads to `loader.js`. The TypeScript version keeps the whole text as the path of the file, and then the index of webpack is never up to date: each question starts a run.
- **A `package.json` may begin with a byte order mark.** There, the one of the project loses its workspaces and its name, and that of an installed package its commands: `import "@w/core"` leads nowhere.
- **The source behind an entry is found in more cases:** behind `dist/production/` and `dist/development/`, next to the `package.json` behind any folder for a format, and by its name if it lies elsewhere, as `src/runner/index.ts` for `dist/node/runner.js`. Not in a folder for tests, examples or documentation: in vant, whose own tool writes the entry, the nearest `index.ts` is `test/index.ts`. An entry whose source nobody can find has a row in `package_entries` without a file.
- **An import with `#` leads to the source behind a build too,** as one of an own package does: `"#lib/task": "./dist/task.mjs"` in `imports` leads to `src/task.ts`. There, it leads nowhere before a build, and to the file in `dist` after one, so nobody imports the source. nitro has 137 such imports. And with `"#support/*": "@acme/support/*"`, `#support/task` leads into that package of the workspace. There, it leads nowhere without an install. Ghost has 173 of them.
- **A package with `"private": true` and a `publishConfig` counts as published:** its build has a folder and a `package.json` of its own. So what it exports is offered to others.
- **A package of a private workspace that nobody can install counts as private,** also without `"private": true`: its entries are TypeScript sources, which Node doesn't run below `node_modules`, and it has neither `files` nor `publishConfig` nor `bin`. There, all it exports counts as offered to others.
- **A list in brackets in `pnpm-workspace.yaml` is read,** as in `packages: ["packages/*"]`, also over many lines. There, the packages of the project aren't found.
- **A workflow may have Windows line ends.** There, no line with `run:` in it is read as a command, so each package in it is only a possible mention.
- **Every script has its line,** also beside one with a number as its name. There, `{ "dev": "vite", "1": "tsx" }` gives `vite` no line: JavaScript lists `"1"` first, and the search in the text only goes forward.
- **`$$` in an import of an own package means `$$`.** There it means `$`, because `replaceAll("*", rest)` reads it as a pattern: with `"./*": "./dist/*.js"`, `@w/core/$$a` leads to no file, although `src/$$a.ts` is there.
- **The first update after a full run sees that no package was installed.** There, it resolves all imports of packages again: a full run hashes the lockfiles and `node_modules` in the order of the disk, an update in the order of Git. In a project with six `node_modules`, `installed` went from `c982…` to `c397…` although nothing had changed.
- **An edit that adds only an `import()` remembers where it looked.** There, the next update doesn't notice a target that comes later:

  ```ts
  // the edit adds this line; Git ignores src/dist/, which doesn't exist yet
  export const late = () => import("./dist/g");
  ```

  After a build has written `src/dist/g.ts`, an update says "Index is up to date" and `dynamic_imports.resolved_path` stays empty until the next full run.

- **A `tsconfig.json` or `package.json` in a folder such as `dist` is noticed, also if Git doesn't track it.** Files that Git tracks there are in the index, and the resolver reads the config beside them. There, an update leaves this export without a target, and a full run finds `src/a.ts`:

  ```sh
  # Git tracks dist/index.d.ts, with `export { a } from "~/a"`
  echo '{"compilerOptions":{"paths":{"~/*":["../src/*"]}}}' > dist/tsconfig.json
  ```

  `beside_tracked_files` adds these files to the fingerprint.

- **An import that only `typeof` in a type uses closes no cycle at run time.** After `import { b } from "./b"; type B = typeof b;`, TypeScript writes no import, unless `verbatimModuleSyntax` is on. The cycle is `type` here, and `static` there.
- **A type in `import()` counts like `import type`.** `declare const page: typeof import("./page")` in TypeScript and `@type {import("./types").Doc}` in JavaScript have a `static` row in `dependencies`. There, they have none, so `impact page.ts` says that no file imports it, and `affected page.ts` finds no test.
- **Such a type closes a cycle.** With `import("./b").B` in `a.ts` and `import type { A } from "./a"` in `b.ts`, both are in `module_cycles` as `type`. There, only `import type` counts.

## Known differences

- **`installed` has a fixed order,** see above. The value is the one that the TypeScript version computes at its next update, so it accepts the index.
- **`import_folders` also has the folders with the sources of an own package,** in another order. Without a build, `@w/new` leads to `src/a.ts` only as long as there is no `src/a.tsx` beside it, so a second file there changes the answer. The TypeScript version notices that for files of the index, by the name of the package, but not for an ignored one.
- **`#inner` leads nowhere if the package has no such entry in its `imports`.** With a `baseUrl`, oxc-resolver takes it as a place in the file that the package itself leads to. The TypeScript version stores `b.js#inner`, a file that isn't there.
- **An import without an ending never leads to a stylesheet, and to JSON last,** after a folder with code: `./Widget` leads to `Widget/index.tsx`, not to `Widget.css` or `Widget.json` beside it. The TypeScript version takes both before the folder. Only `require` in JavaScript takes `Widget.json` first, as Node does.
- **With React Native, an import reaches the files of all platforms.** If a `package.json` around the importer names `react-native`, `expo`, `metro` or `react-native-web`, `./Menu` leads to `Menu.tsx` in `resolved_path`, or to the first of `.native`, `.ios`, `.android`, `.web`, `.windows` and `.macos` if there is no plain file. The others are only in `dependencies`. `importers-of-file` and `unimported-exports` look there too. `suffixes.rs` has the list.
- **`moduleSuffixes` of a tsconfig count,** in the order of TypeScript: for each ending all suffixes.
- **An ending leads to all that TypeScript allows:** `./Button.jsx` to `Button.tsx` or `Button.ts`, `./a.mjs` to `a.mts`, and each also to its `.d.ts`. The TypeScript version knows only `.js`, `.mjs` and `.cjs`.
- **`import type` and `export type` of a relative path prefer `helper.d.ts` to `helper.js`.** Any other import leads to the `.js`, which is what runs. The names that only the `.d.ts` has are found in `codemap_names`.
- **`$lib` of SvelteKit and `~/`, `@/`, `~~/`, `@@/`, `#shared/` and `#server/` of Nuxt, and `@site/` of Docusaurus have their folder without an install,** see `framework_names.rs`. Only the generated `.svelte-kit/tsconfig.json` or `.nuxt/tsconfig.json` names them, so before the first build they lead nowhere in the TypeScript version.
- **`npm:@w/core`, `npm:@w/core@^1.0.0` and Yarn's `npm:^1.0.0` can mean the package of the workspace,** as pnpm and Yarn link it. There, none of them does.
- **`deno.json` and `deno.jsonc` count as manifests,** see `deno.rs`. `workspace` and `links` name the packages of the project, `name` and `exports` say what each offers, and `imports`, `scopes` and the file behind `importMap` say where other names lead. `jsr:@own/core@^1.0.0` is the package of the workspace if its version is in the range, as in Deno. There, 758 of 837 imports of denoland/std that lead nowhere are of its own packages. `declared_packages` and `package_entries` have rows of both, so a `deno.jsonc` is in the index by default. `links` counts for folders in the project.
- **A build folder for one format, such as `build/modern/` or `dist/esm/`, stands for `src/`,** see `FORMAT_FOLDERS` in `own_source.rs`.
- **`import type` from an own package leads to a declaration that somebody wrote,** if `types` names one. The source behind the build may lack these types. Every other import leads to the source.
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
