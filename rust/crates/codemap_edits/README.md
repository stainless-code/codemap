# codemap_edits

`apply`, `rename` and `move`: the only part of codemap that writes into files of other people. Port of `apply-*.ts`, `rename-*.ts`, `edit-rows.ts`, `migrate-check.ts`, `stale-import-rows.ts` and `line-edits.ts`.

```rust
let request = Request { config, recipe, values: &values, mode: Mode::Apply, consent, is_forced, commits };
let answer = apply_recipe(&index.db, &request)?;               // rows of a recipe
let answer = apply_rows(Some(&index.db), root, &read_rows(json)?, mode)?; // rows that someone brings
let answer = apply_until_empty(&request, 10, &mut |changed| /* an index that knows them */)?;
commit(root, message, &answer)?;                               // `--commit`
let moved = move_files(&index.db, &MoveRequest { config, from, to, mode, commits, keeps_export })?; // `codemap move`
```

`fill_rows` and `rename_refusal` are for whoever only shows the rows of these recipes, and only if the recipe came with codemap.

`Answer` is data (`serde`), the same JSON as `codemap apply --json`. `Problem` says why there is none.

## Before a file is written

1. **The path** is below the project, also after all links are followed, and doesn't belong to Git (`target.rs`).
2. **The file** is the one of the index, or of `if_hash`. Its line has the old text, at the column if there is one (`apply.rs`).
3. **No two edits** change the same text (`line_edits.rs`).
4. **All or nothing:** one row that doesn't fit, and no file is written.

Then `replace.rs` writes each new text beside its file, waits until the disk has it, looks at all files once more, and renames. The folders follow, once each. If one changed in the meantime, or can't be replaced, the files before it are changed back.

- **Line ends, a byte order mark, permissions and, as far as the system allows it, the owner** stay.
- **A run that is killed** leaves no half file. Between two renames, some files have the new text and others the old one, and `*.codemap-apply-*.tmp` can be left behind.
- **On Windows,** a file that somebody reads can't be replaced. It is tried again for a second.

- **A power cut** leaves the old or the new text, on every disk that can say when it has written something. A rename in 425 files of cal.com takes about 0.2 s longer for it on an Apple SSD. macOS empties the cache of the disk only once, because once for each file took 2 s.

`apply --rows` writes to every file of the project that the rows name, also to one that Git ignores. Rows of a recipe never name such a file, because the index doesn't have it.

Not kept: hard links, extended attributes and ACLs of a changed file.

## Rename

- **`rename-preview.sql`** finds the places. This crate decides whether they may be changed.
- **`rename/check.rs`** refuses names that aren't valid, class members and other symbols of which codemap can't see all uses.
- **`rename/collisions.rs`** refuses a new name that already means something at one of the places.
- **`rename/skipped.rs`** and **`uses.rs`** list places that may mean the symbol and that no row changes, such as `(await import("./lib")).fn()`. They follow module objects through the tree of the file.
- **`rename/in_markup.rs`** writes a name as the markup of a Vue file has it: `<my-shop>` for `MyShop`, `v-focus` for `vFocus`, and `:total="sum"` where `:total` was enough. A component itself isn't renamed, because its name is that of its file: the answer names `codemap move`.
- **`rename/taken_out.rs`** decides about `const { fn } = require("./lib")`, where a variable has the name only because it comes out of its module.
- **`rename/private_member.rs`** renames `#name`, and `private` members in TypeScript, which only their class can use. Certain are `this.name`, `this["name"]`, `const { name } = this` and `Class.name` for a static one, where `this` is the class or an object of it. `other.name` in the file and `.name` or `"name"` in files that import it are listed. A member with a decorator is refused, because the decorator can use the name, for example for a column of a database. The TypeScript version refuses all members.
- **`rename/words.rs`** refuses a new name that is a word of the language at one of the places, such as `async` in `for (async of list)`. For these 26 names it parses each changed file again before anything is written.

## Move

`move_files` gives a file a new place and corrects the imports. It has no TypeScript version. All paths in `MoveAnswer` are those after the move, in a dry run too, so both say the same.

- **`moving/plan.rs`** decides which file goes where, and refuses. With a folder, every file that Git doesn't ignore goes, also one that isn't in the index. If the folder is there already, the files join those in it, unless one of them has no free place. A folder without a file left is deleted, and so are those in it that were empty before. If only its case changes, on a disk that ignores case, the folder gets its new name as a whole.
- **`moving/names.rs`** asks two resolvers about each name of a module: one for the project as it is, one for the project after the move (`Modules::after_move`). A name that leads to the same file as before stays, every other one gets a new text from `name_like`, or is listed with a reason. So a name also changes if the moved file would stand in front of its target: `./lib` becomes `./lib/index` when `lib.ts` comes. A name in the wrong case, which only some disks follow, gets the right one if its file moves.
- **`moving/read.rs`** and **`module_names.rs`** find the names in a file. The files are those that import a moved one, the moved ones themselves, and those with a text such as `vi.mock(` that may name one.
- **`moving/python/`** does the same for Python, with the resolver of `codemap_modules::PythonModules`. An absolute name stays absolute and a relative one relative, as far as the outermost package reaches. `import tools` becomes `from lib import tools`, so the rest of the file stays right. A module that leaves an import with others gets one of its own in front of it. `import app.tools` without `as` is listed, because the file uses the whole name, and so are texts such as `patch("app.tools.run")`.
- **`moving/python/loading.rs`** plays through how Python loads the files, if a move brings one of them into a circle of imports, also into one that is there already. It goes line by line, begins with the `__init__.py` of each package, and leaves out imports in functions and below `if TYPE_CHECKING:`. If a file would take a name that isn't there yet, the move is refused with the line, unless the same already happens today. This is for files and for symbols.
- **`moving/mentions.rs`** names what isn't corrected, in every text file up to 1 MB that Git doesn't ignore: a path to the file from the folder of the text, from its package or from the project; outside of code also a name that imports had for it, such as `@app/lib/a`, or `@app/lib` for a folder. These names come from the index. If one also leads to another file, as `@/lib/a` does with two packages, the resolver has to lead there from the text. Then: `dist/a.js` for `src/a.ts` in a config; a pattern or a folder in a config that has the file today and not after the move; a text that an alias leads to the file; an import that is put together at run time and starts with the way to it; and in the moved file itself, ways to files beside it and `__dirname`. A word alone, such as `a`, is no path. Lockfiles and changelogs are left out.
- **`commit_move`** commits the files of the move and nothing else. On a disk that ignores case, Git keeps the old spelling of a name in a commit with `--only`. So a name that only changes its case is committed with everything that is staged, and refused if that is more.
- **The edits are rows for `apply`,** and the new places are one more kind of change in `replace.rs`: first all texts are replaced at the old places, then the files get the new ones. Nothing is ever replaced there. If one step fails, everything goes back, and a folder that was made for the move is taken away again.

### A symbol

`from` with a `#`, as in `src/a.ts#parsePrice`, moves declarations to another file. A file that really has this name counts first. The code is in `moving/symbol/`:

- **`code.rs`** reads one file with `oxc_semantic`: what each statement declares, what it uses, and which uses run while the file loads. A use in a function waits for a call. If the file calls the function while it loads, also through others, the use counts too, and a moved value goes above that call.
- **`plan.rs`** and **`source.rs`** refuse what can't move: a default export, a statement with other names in it, a file without imports and exports, `this` of the file, `import.meta.url`, a variable that somebody else gives a new value. A type and a value with one name move together, and so do the overloads of a function and `Button.displayName = "…"`.
- **`pieces.rs`** says which text moves: with the comments right above it and the one behind it on the line. Licenses, `@file` and `#region` stay. A new file gets the directives of the old one, `@ts-check` and the like.
- **`arriving.rs`** writes the file at the new place, **`staying.rs`** the old one, and **`users.rs`** everybody else. **`links.rs`** brings names into import statements and takes them out, so the rest of a statement stays byte for byte, `with { type: "json" }` included. A barrel with `export *` gets a line of its own for the name.
- **`taken.rs`** says what code takes from a module that it has as one object: `a.name`, `a["name"]`, `import("./a").then(({ name }) => …)`, `typeof import("./a")["name"]`. Such a place follows if it takes only what moves. If it takes the whole object, the move is refused, except for a type, because an object has no types. `typeof a` alone is only listed.
- **`declare module "./a"`** adds to a type of the file. If a block adds only to what moves, it names the new file. If it also adds to something else, the move is refused. With `--keep-export` it stays as it is: TypeScript finds the type through the line that the old file has then.
- **`../../jsx.rs`** knows what JSX becomes a call of, from comments such as `@jsx h` and from the tsconfig. That import comes along, also if the code never says its name. If JSX means something else in the other file, the move is refused.
- **`loading.rs`** looks at new circles between files. A function declaration is there before any code runs, everything else isn't. If one of two files in a circle reads such a value of the other while it loads, the move is refused, because it depends on the first import of the program which of them comes first. All other new circles are listed.
- **Every changed text is parsed again** before anything is written. A syntax error refuses the move.

A helper that only the moved code uses, and that isn't exported, would have to become an export. So the move is refused, with the command that takes both.

### A symbol of Python

`moving/symbol/python/` does the same for `app/tools.py#save`. The new file can be there already.

- **`leaving.rs`** says which statements move: with their decorators, the comments right above them, and `save.retries = 3`. It refuses a name that gets a new value while the program runs (`global count`), because whoever imports it would keep the old one, and code that reads a name before a later line changes it. It also refuses what is declared inside of `if` or `try`, and `pytest_configure`. `__name__` in the code is listed.
- **`fixtures.rs`** lets a fixture of pytest move if every test that asks for it finds it at the new place, as from `test_a.py` up to `conftest.py`, and if no other test could get it instead of its own one.
- **`arriving.rs`** writes the new place. The code goes above the first statement that uses it, above `if __name__ == "__main__":`, or at the end. Its imports come along, each one to its group: the standard library, installed packages, own modules. What stood below `if TYPE_CHECKING:` stands there again. If the other file has a name only for types, and the moved code needs it while the program runs, it gets a real import.
- **`staying.rs`** takes away what nobody uses any more: imports, and the entry in `__all__`. If the old file still uses the name, it imports it.
- **`users.rs`** corrects `from app.tools import save` everywhere, also in functions. `app.tools.save` and `import *` can't follow. With `--keep-export` the old file imports the name, with `# noqa: F401`, and they stay as they are.
- **Whoever installs the project** gets no `tests/` and no `examples/`. So a file of the package never begins to import one of them.
- **`ways.rs`** finds the name of a module. A relative import stays relative, as far as the outermost package reaches.
- **`doubles.rs`** lists where tests put something else into the old file, as in `patch("app.tools.requests")` or `tools.requests = fake`, if the moved code reads that name. It has its own `requests` in the new file now.
- **Each new text is read again.** A name that no scope of it knows, and that isn't one of Python, refuses the move.

If only the moved code uses a helper, the move is refused with the command that takes both.

## A rename in Python

`rename/python/` doesn't use the rows of `rename-preview`, which know only TypeScript. It reads every file that has the name, because a module can be used without an import of its own, as in `app.tools.save()`.

- **`codemap_python::places`** says where each name of a file stands, and which scope gives it its meaning. Variables of a function are left out. In `class A: save = save`, the second one is that of the module.
- **`follow.rs`** begins at the module that declares the name. Whoever imports the name offers it too, so the search goes on from there: `from a import save`, `from a import *`, `a.save`, `__all__`, types in quotes, and the `.pyi` beside a `.py`. In `except ImportError: from b import save`, the other one becomes `save as store`.
- **`mod.rs`** reads each changed file again. Every name has to belong to the same scope as before, or nothing is renamed. That finds a new name that is a word of Python, or a variable of a function that uses the old one.
- **`mentions.rs`** lists what only a person can judge: `patch("app.jobs.clean")`, `patch.object(jobs, "clean")`, an entry in `pyproject.toml`, `globals()[name]`, examples in docstrings, and files that load the module with `import_module`.

- **`fixtures.rs`** follows a fixture of pytest by the index, which knows who gets it: the parameter of a test with its uses in the test, `usefixtures("db")` and `getfixturevalue("db")`. `parametrize("db", …)` and names that a test puts together are listed. If a second fixture of the name takes its place in some tests, the rename is refused. A plugin that isn't in the project can ask for a fixture by its name too, and codemap doesn't see that.

It refuses members of a class, and names that Python or pytest look for, such as `pytest_configure`.

**Checked on 31 December 2026** with random names. The judges were Pyright, Python, which had to compile or load each file, and the tests of poetry.

| What                 | Projects                                           | Changed                      | Wrong                                                                                        |
| -------------------- | -------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------- |
| Rename               | flask, httpx, poetry, celery, healthchecks, Django | 511 names                    | 1: the text in `TypeVar("T")`. It has a test now                                             |
| Rename of a fixture  | poetry                                             | 315 fixtures in 7,278 places | None: 1,292 tests with the same results                                                      |
| Move of a symbol     | flask, httpx, poetry, celery, healthchecks         | 174 names                    | 1 kind: tests that put something else into the old file. codemap lists them now, with a test |
| Move of a fixture up | poetry                                             | 91 fixtures                  | None: 1,292 tests with the same results                                                      |

## Exports that nobody imports

`unexport/` is behind the recipe `remove-export-keyword`. It has no TypeScript version. `unimported-exports` says who imports what, so both always agree. `file.rs` then decides from the tree of each file: a type stays an export if another export needs it in its own type, also through types that aren't exported, because `tsc --declaration` has to name it. Where a type is written down, as in `function f(): number`, the code behind it doesn't count. What stays is in `skipped_uses`, each with a reason.

## A replacement from another module

`replacement/` is behind `replacement_from` of `migrate-deprecated`. The recipe finds the uses as for a path such as `Date.now`. Its rows begin with a zero byte then, which no file has: whoever doesn't add the imports, like the TypeScript version, writes nothing. `mod.rs` decides about each file, `imports.rs` finds the way for the new name into the imports, and the name of the module comes from `name_like`, with the old import as the example. `tsc` runs on every test, with `noUnusedLocals` and `verbatimModuleSyntax`.

## Differences

- **A file of another repository in the project** isn't changed: one in a submodule, a clone or a worktree. The index has none of their files, so nobody would know what the edit does there. The reason is `path belongs to another worktree or repository`. The TypeScript version writes it. If there is no repository around them, they are parts of one project, and edits work.
- **`const { fn } = require("./lib")`** and `await import("./lib")` become `{ go }` when `./lib` is certain to have the symbol. If codemap can't say, as in `{ fn } = lib` or `require("./nowhere")`, it leaves the variable alone and lists it. The TypeScript version writes `{ fn: go }`, and `go` is `undefined`. With `--define-in`, both versions only list these places.
- **`export { fn as fn }`** becomes `export { go as go }`. The TypeScript version writes `export { go as fn }` and `go` into the files that import it.
- **`import lib = require("./lib")`** counts as a module object: `lib.fn()`, `const { fn } = lib` and `import inner = lib.fn` are listed. The TypeScript version says nothing.
- **`typeof import("./lib")["fn"]`** is listed, and so are `Pick<typeof lib, "fn">` and the like. The TypeScript version says nothing.
- **A file that can't be read** is listed with the reason: `b.ts:1 (could not be read: permission denied)`, in JSON as `reason`. The TypeScript version only warns while it indexes.
- **`migrate-deprecated` with `Date.now`** leaves a file alone that has a `Date` of its own, and lists its uses. An imported `clock` in `clock.now` is fine if the file of the deprecated symbol imports the same one. The TypeScript version writes `Date.now()` of the wrong `Date`.
- **`migrate-deprecated` with the name of a type for a value**, or of a value for a type, changes nothing and lists the uses. The TypeScript version writes code that doesn't compile.
- **`migrate-import-source`** lists every other place that names the module: `import("old").T` in a type, `vi.mock("old")`, `require.resolve("old")`, `new URL("./old", import.meta.url)` and `declare module "old"`. The TypeScript version lists only `import("old")` in code.
- **`unused-imports` keeps types in the JSDoc of JavaScript.** The TypeScript version takes the import away, and `tsc` doesn't find the type any more.
- **`unused-imports` writes `export {}`** for the last import of a file that nothing else makes a module. The TypeScript version leaves a script, whose names clash with those of other files.
- **`--define-in lib.d.ts`** lists the uses of the same name in `lib.js`, and the other way round. The TypeScript version says nothing.
- **A file with 16 bits for each letter** (UTF-16) that uses the renamed symbol is listed. No version changes it.
- **`in_file` (`--in-file`)** is a file or a folder, as typed: `src/a_b` is not `src/axb`, and `src` is not `src2`. The recipes changed for this, so it holds wherever they run. In 0.18.1 it is the start of a path in which `_` and `%` stand for anything.
- **`summary.rows` after `--until-empty`** counts the rows that were changed, as in a dry run. The TypeScript version says 0.
- **A new name that is a word only in some places** is refused where it would not compile or mean something else: `async` in `for (async of list)`, a type `readonly` or `keyof`. The TypeScript version writes it.
- **`import("./lib").T` in the JSDoc of a JavaScript file** is listed, also if nothing else in the file changes. The TypeScript version lists it only in edited files.
- **All files or none.** If somebody saves a file while `apply` runs, the TypeScript version writes the other files and exits with 1. Here nothing is written. Only `--until-empty` keeps what earlier passes wrote, and says so.
- **A file that can't be written** changes nothing either. The TypeScript version keeps the files before it.
- **A later pass of `--until-empty` that is refused** always names the files that are written already, not only with `--commit`.
- **`codemap rename a b --define-in "x,y.ts"`** works. The TypeScript version passes it on as `define_in=x,y.ts` and cuts it at the comma.
- **The question before writing** lists the files without `(0 rows)`, which was always 0.
- **`var f = () => { { let a } }`**: a block inside of a function that a `var` holds counts as a block. The TypeScript version took such a name for one of the whole function, so `--define-in` didn't tell two of them apart.
- **`unused-imports` leaves a file with a syntax error alone.** After `import { a } from "x"; a(;`, the index may not see the use of `a`. The TypeScript version takes the import away.
- **`import { "a-b" as c } from "x"`** can lose an unused `c`. The TypeScript version leaves such a line alone.
- **`uses it as a JSX tag`** names the first place by path and line. The TypeScript version names any.
- **A named pipe** counts as a missing file. The TypeScript version waits for it forever.

## Checks

```bash
cargo test -p codemap_edits     # tests/apply.json, the same as src/apply-cases.test.ts
bun tasks/renames.ts <project> <own folder> <seed> <count>   # random renames with both versions
bun tasks/renames-checked.ts <project> <own folder> <seed> <count>   # the same there and back, with `tsc` as the judge
bun tasks/moves.ts <project> <own folder> <seed> <count>     # random moves in the same way
bun tasks/renames-python.ts <project> <own folder> <seed> <count>   # names in Python
bun tasks/moves-python.ts <project> <own folder> <seed> <count>     # files and folders in Python
bun tasks/symbols.ts <project> <own folder> <seed> <count>   # random declarations to other files
bun tasks/symbols-python.ts <project> <own folder> <seed> <count>   # the same in Python, with Pyright and Python as the judges
just outside src/cli/cmd-apply.test.ts src/cli/cmd-rename.test.ts src/cli/cmd-rename-report.test.ts
```

**A new case** is an entry in `tests/apply.json` with `name`, `files` and `rows`. `just cases` fills in the rest.
