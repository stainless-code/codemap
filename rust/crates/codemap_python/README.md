# codemap_python

Reads Python files: what they declare, call and import, and which name belongs to which scope. This is the part of [level 2](../../../docs/plans/rust.md#levels-of-a-language) that one file can answer. Which file an import leads to is in [`codemap_modules`](../codemap_modules/src/python/mod.rs), what a name means across files in [`codemap_names`](../codemap_names/src/index/python.rs).

```rust
if is_python(path, first_line) {
    let Extracted { failure, clone_tokens, markers } = extract(source, path, &mut rows, wants_clone_tokens, &modules);
}
```

`modules` answers the one question about the rest of the project that decides what a row says: whether `from package import name` brings a module. It writes its rows into `codemap_db::rows::Rows` itself. Only `codemap_index` calls it, through [`languages.rs`](../codemap_index/src/languages.rs).

**A preview.** Python files are only read with `"python": true` in the config. The setting isn't documented until version 1, so a project without it keeps its index as it is.

**Which files:** `*.py` and `*.pyi`, and scripts without an ending whose first line runs Python, such as `#!/usr/bin/env python3`. `codemap_project` finds them, so it reads the first line of each file whose name has no dot, only with the setting. A script that loses this line leaves the index. A project with its own `include` gets exactly the files that it names.

## What a row means in Python

- **Symbols:** `function`, `class`, `method`, `getter` (`@property`, `@cached_property`), `setter`, `property` for a name that a class assigns, `const` and `var` for one of the module (`const` if it is in capitals or `Final`), and `type`. The names in a function are its own business. A symbol starts at its first decorator.
- **`is_exported`** is a name of the module without `_` in front, or one in `__all__`.
- **`exports`** has every name that a module offers, because Python lets others import all of them. `kind` is `internal` if nobody is meant to: a name with `_`, or one that the module only imports for its own use. An `__init__.py` passes on what it imports from its own package, unless its `__all__` is complete and leaves the name out. After `from .shapes import Point` it has the name `shapes` too, as in Python, and that row is `internal`.
- **Imports** have the source as it is written, `..models`, and one row for each file that they load. So `from . import a, b` has two rows if both are modules, `.a` with the name `* as a` and `.b`, like `import * as a from "./a"`. `import a.b` has the name `a.b`, and a second row for `a` if the code uses something else of it. Those below `if TYPE_CHECKING:` are `is_type_only`, those in a function have the `kind` `lazy`: they run when the function does, so a cycle over one is `lazy` too. `importlib.import_module("a")` is in `dynamic_imports`.
- **References** follow the scopes of Python: a class body isn't seen from its methods, a comprehension has its own names, `global` and `nonlocal` count. Uses of variables of a function are left out.
- **Calls** have the name as it is written, `self.client.send`. A call that begins at a variable of a function has no `scope_local_id`, because nobody knows what the variable holds. So a parameter `load` never counts as the function `load` that the file imports. A decorator is a call by the function that it decorates. What pytest calls for a parameter of a test, for `usefixtures("db")`, also in `pytestmark`, or for `getfixturevalue("db")` is a call with the `provenance` `fixture`.
- **Bases** of a class are in `type_heritage`, `unresolved` or `qualified-unresolved` like those of JavaScript that lead nowhere.
- **What the file starts or changes:** `runtime_markers` has the `kind` `main` for `if __name__ == "__main__":`, `sys-path` for a folder that it adds to `sys.path`, `kept-import` for an import that is there on purpose (in a `with pytest.raises(…)`, with `# noqa: F401`, or as `import a as a`), `own-names` where it asks for its own names by one that it puts together, `globals()[name]` or `eval(text)`, and `asked-name` and `text-name` for a text that may name a member, see below. `files.has_side_effects` is 1 if a file calls something at its top level, gives a function to a decorator that may keep it, or changes a value of something else.
- **Names in texts:** `globals()["save"]`, `getattr(sys.modules[__name__], "save")` and the names in `exec("save()")` are uses like any other.
- **Names of members in texts:** `getattr(part, "save")` finds a method of any object, so it is no use of one. It is a row in `runtime_markers` instead: `asked-name` in `getattr`, `hasattr`, `attrgetter`, `patch.object` and the like, and in code that stands in a text, `text-name` for any other text that can be a name, `for name in ("save", "load")`. `detail` has the name, `App.save` for `"app.core.App.save"`, and `on_*` for `f"on_{event}"`, `"on_" + event`, `"on_%s" % event` or `"on_{}".format(event)`. What names something else is left out: `row["save"]`, `mode == "save"`, a common word as a key, and what `__all__` lists. A name without a fixed part, `getattr(part, name)`, has no row. `f"_{handler}"` has one, `_*`, and only counts for a private name whose rest fits another row.
- **Files loaded by their place:** `spec_from_file_location`, `SourceFileLoader` and `runpy.run_path` are in `dynamic_imports` with the path from the root, `/tools/run.py`, if it is a plain one or starts at `__file__`. What the code takes from a module that it loads this way, or with `import_module`, isn't followed: `mod.plug()` is no caller of `plug`, and the lists of unused things say `handed_on`.
- **Tests:** functions and classes of pytest, and classes of unittest, which are those with a base that ends in `TestCase`. Files with tests are `test_*.py`, `*_test.py`, `tests.py`, everything in a folder `tests`, and what `python_files` and `testpaths` in the settings of pytest name. `@skip` counts as skipped, `@skipIf` and `@skipUnless…` as conditional.
- **Notes** such as `TODO:` count in comments and docstrings, not in other strings.
- **Complexity** follows the rules for JavaScript. `elif`, `except`, each `for` and `if` of a comprehension, each `case` but `case _`, and each `and` and `or` are one more way. Cognitive complexity counts `elif` and `else` once, however deep they are. A function in another one counts for itself.
- **Copied code:** names, words and values are tokens. Brackets, commas and line ends are in the list, but don't count towards `minTokens`. Docstrings are left out. Two functions have the same `body_hash` if only names, values, annotations and docstrings differ.

## Where an import leads

Codemap runs no Python and reads no environment. It looks where Python would look:

1. A relative import counts from its own package.
2. A full name: first the folder where the importing file would be started, which is the one above its outermost package, then the folders that the manifests name, `src/`, and the root. Manifests are `pyproject.toml` (setuptools, Hatch, Poetry, PDM, uv, pytest), `setup.cfg`, `setup.py`, `pytest.ini` and `tox.ini`.
   Last come the folders above the file, the innermost first, but none with an `__init__.py`, and none if the file is below a folder of sources such as `src/`. So `server/utils/run.py` finds `utils.engine` in `server/`, although nothing says that somebody starts `server/server.py`.
3. In each folder a package goes before a module, and a module before a folder without an `__init__.py`. Folders of one name in several places are one package.
4. The standard library goes before a folder without code, and before an own module of the same name unless Python starts beside it. Nothing hides what is built into Python, such as `sys`.
5. A name that the project doesn't have is a package that is installed. A relative one, or one below a package of the project, is missing.

6. A folder that the file itself, or a `conftest.py` above it, adds to `sys.path`, `site.addsitedir` or `monkeypatch.syspath_prepend` comes before all of these. One that the settings of Django add, or `wsgi.py` or `asgi.py`, counts for every file, but only after all of these. Only a literal path counts, or one that starts at `__file__`. `"lib"` counts from the root, and `"../common"` from the folder of the file, because nothing is above the root. Any other leads nowhere, and a `sys-path` marker without a folder says so.

These rules were tried out with Python 3.13. Names that a `.py` makes only when it runs, such as those of protobuf, lead to the `.pyi` beside it.

**Which of two answers.** Where Python leaves it open, codemap takes what a Python developer expects:

- An import that could mean an installed package or a module of the project means the one of the project.
- Of several definitions of a name, the last one counts, and an undecorated one before those with `@overload`. In `try: import a` and `except ImportError: a = None`, it is the import.
- `package.module` leads to the module, also when another file has loaded it.
- A name in a `*` import comes from the last module that has it.

## Which test gets which fixture

As pytest looks for it: the class, the file, each `conftest.py` from the inside out, plugins of the project that `pytest_plugins` names, and those that such a plugin names in turn. One that nobody in the project has is of an installed plugin. A fixture that asks for its own name means the next one outside. `affected` follows that, and a changed `conftest.py` or `__init__.py` also reaches everything that Python or pytest loads after it. The answer says how many of the chosen tests come only from there.

## What nobody uses

`unimported-exports`, `exported-functions-without-callers` and `unreached-files` say `no`, `possibly` or `unknown`, with the reason and the place. The words are in [`unimported-exports.md`](../../../templates/recipes/unimported-exports.md#how-sure-a-row-is). By default only `no` is listed, and the answer says what was left out. [`uncertain.sql`](../codemap_query/src/tables/uncertain.sql) has the rules, among them:

- **Its own file uses it:** then the name is only counted, because in Python every name at the top of a module can be imported, and that alone says nothing. With one exception: if it is in `__all__`, that entry can go, and `why` says `only_in_all`.
- **A decorator** may keep what it gets, except those that are known to give it back, such as `@cache`.
- **A string** names a module or something in it only with its whole dotted name: `"app.tasks.clean"`. A bare word counts behind a module in the same call, `get_class("checkout.forms", "Address")`, and there the end of the module's name is enough. So it is as the only thing that a call gets, `load("core.tools")`, and behind a dot, `__import__(package + ".core.tools")`. In a text with code, for `python -c`, `from app.tools import clean` names `clean`. Alone, it counts if it can hardly mean something else, such as `"ParentApp"` or `"page_size"`, but not `"remove"`, and for a module outside of a package that nobody imports: `extensions = ["mydocs"]`. Whoever loads a module by its name reads its settings too, also those that it takes with `import *`. `settings.PAGE_SIZE` may mean any `PAGE_SIZE`.
- **From outside:** `[project.scripts]` and other entry points, a script that the build runs, names that an `__init__.py` offers, `Command`, `Migration` and `urlpatterns` of Django, `includeme` of Pyramid, `application` in a `wsgi.py`, the settings of Sphinx, `setup(app)` of an extension that `extensions` names, with the packages around it, and the benchmarks in the `benchmark_dir` of an `asv.conf.json`.
- **A library:** others can use every name of a package that they install, so all of them are `unknown`, apart from those with a `_` in the path and from tests. Every new application can be built like a package too, so [other signs](../../../templates/recipes/unimported-exports.md#is-it-a-public-package) decide: [`published.rs`](../codemap_query/src/tables/published.rs).
- **`_name`:** nobody outside of the project should use it, and unlike a public name it is in no list if its own file does.
- **Written nowhere else:** a text that names a module, such as `getLogger("shop.cart")`, keeps the names in it open, but only those that are written somewhere else too. Whoever loads the module has to write the name of what it takes. A class with a base and a file that only tests or nobody imports stay open.
- **By its base:** a class whose base has a metaclass or `__init_subclass__`, a model of Django or SQLAlchemy, and every class below them. Also a class below one of an installed package, unless its own file uses it: nobody looks into that package.
- **By most files of a folder:** `Command` in each file of `commands/`.
- **By pytest and unittest:** `pytestmark` and the like, classes that inherit their tests, everything called `test…` or `Test…` in a file of tests, each fixture that no test takes, because a plugin can ask for it by its name, and what a `conftest.py` takes with `import *`.
- **In a file that nobody imports:** what the file itself doesn't use either. A script, a config, a plugin or data of a test is loaded by its name.
- **Data of a test:** files in folders such as `fixtures/`, and those among the tests that no test reaches by imports. Nothing in them is `no`, in any of the four lists.
- **An import that is there on purpose:** in `with pytest.raises(…)` and the like, with `# noqa`, `# pyflakes:ignore` or `# pylint: disable=unused-import`, or as `import a as a`. It isn't listed as unused.
- **A broken file:** nothing in it is `no`.
- **By a name that code puts together:** `import_module(f"plugins.{name}")` can load everything in `plugins/`. A name without a fixed part, `import_module(name)`, can load any file. If that is in code that isn't a test, no unreached file is `no` anymore. The other lists stay as they are, but the answer says how many such places there are, and names the first one.

## What works

Each line has a test in `apps/codemap/tests`: `python_links.rs`, `python_recipes.rs`, `python_lessons.rs` or `python.rs`.

| Question                                                                                                                                           | Python                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `impact`, `trace`, `explore`, `call-path`, `find-call-sites`                                                                                       | Yes. A call on an object of which nobody knows the class is named as possible                                                                                                                                                                                |
| `importers-of-file`, `find-import-sites`, `find-export-sites`, `find-dynamic-imports`, `fan-in`, `fan-out`, `find-barrel-files`                    | Yes                                                                                                                                                                                                                                                          |
| `circular-imports`                                                                                                                                 | Yes, `static` for imports that run at once, `lazy` if one of them is in a function. Also through the `__init__.py` that Python runs on the way to a module                                                                                                   |
| `affected`                                                                                                                                         | Yes, with fixtures, `conftest.py` and `__init__.py`                                                                                                                                                                                                          |
| `unimported-exports`, `exported-functions-without-callers`, `unreached-files`                                                                      | Yes, with `used`, `why` and `seen_at`                                                                                                                                                                                                                        |
| `unused-imports`                                                                                                                                   | Yes. `apply unused-imports` leaves Python out and says how many                                                                                                                                                                                              |
| `gate`, `rule-violations`, `boundaries`                                                                                                            | Yes                                                                                                                                                                                                                                                          |
| `type-ancestors`, `type-descendants`                                                                                                               | Yes, for classes of the project                                                                                                                                                                                                                              |
| `public-api`, `deprecated-symbols`                                                                                                                 | Yes, with `__all__`, `@deprecated("…")` and `.. deprecated::`                                                                                                                                                                                                |
| `show`, `search`, `find-references`, `find-symbol-references`, `find-by-param-type`, `find-decorator-usage`, `env-var-audit`, sizes, copies, tests | Yes                                                                                                                                                                                                                                                          |
| `changes`                                                                                                                                          | Yes, also what the own file still calls. A removed method that a library may have too is named with that library                                                                                                                                             |
| `rename`                                                                                                                                           | Yes, for functions, classes and variables of a module, and for fixtures of pytest. Members of classes are refused                                                                                                                                            |
| `apply`, `migrate-deprecated`, `migrate-import-source`, `rename-preview`                                                                           | **No.** They don't edit Python yet, and say so                                                                                                                                                                                                               |
| `move`                                                                                                                                             | Yes. It corrects the imports, and lists names of modules in texts, such as `"app.tasks.clean"`. So it does with code that reaches the module through its package, `app.tasks.clean()` behind `import app`. `move app/a.py#save app/b.py` moves a declaration |
| `package-usage`, `package-mismatches`                                                                                                              | **No.** They are about packages of npm, and say so                                                                                                                                                                                                           |
| `find-jsx-usages`, `migrate-jsx-prop`, `visibility-tags`                                                                                           | They are about things that Python doesn't have                                                                                                                                                                                                               |

**Who runs it from outside.** For a method of a class whose base is in a package, and for what pytest and unittest find by its name, `impact` says so instead of "knows of no place that may call it". For a name that nothing uses it asks the rules of the lists, so both give the same reason: a migration, a plugin, a name in a text, a public package. That takes 0.2 to 0.4 s in projects of 300 to 600 files, and only for such a name.

**A method that code asks for by its name.** `impact` names the lines whose text fits a method or a property, `getattr(component, "process_resource")` or `f"on_{name}"`, as `asked_by_name` in `not_checked`. `getattr(x, name)` could mean every member of the project, so it isn't named. In a project that imports Django, Flask, Jinja or the like, `{{ order.total }}` and `{% if order.total %}` in a template count too. Templates aren't in the index, so they are read, but only if nothing else is open.

**What `changes` says of something that is gone.** "No file outside this change used or imported them" names only what nothing speaks for. The others have a line each, with the reason and the first places: only the name fits (`client.router_options`), a text may be the name, Python, a decorator or a class of a package calls it, or the lists of unused code don't call it unused. That others can install the package isn't a reason, because the sentence is about this project. For a method this takes no time that can be measured. For a function or a class without a known use, the rules of the lists are asked: 0.1 s in a project of 1,000 files, 0.8 s in one of 3,200.

**A module that no path leads to.** `import util` stays open if codemap can't tell which folder a file adds to `sys.path`, and then neither `impact` nor `affected` names the file `util.py`. A rule by the name alone would be wrong more often than right: in ten projects, 23 files add a folder, and of their imports that lead nowhere, those that fit a file by name were `django`, `pytest`, `types` and `pandas`.

**Which class has the method.** `self.save()` and `super().save()` look through the classes in the order of Python, C3. If a class of a package comes first, it can have the method too, so there is no link, and `impact` names the call as possible: `self.setUp()` in `class U(unittest.TestCase, Mixin)`. codemap knows the names of `ABC`, `Generic`, `Protocol`, `Enum`, `Flag` and `unittest.TestCase`, and nothing of others. In 16 projects with 89,000 linked calls of members, 342 calls are open because of that. For most of them, the class of the package doesn't have the method. A second name for a class counts as such a base too: after `AliasA = A`, a method of `B` in `class R(AliasA, B)` is only possible, because the index doesn't say what `AliasA` stands for. In redis-py that is 1,354 of 32,985 calls.

**What stays open without types.** `x.save()` leads to its method if the code says what `x` is: an annotation, `x = Store()`, `isinstance(x, Store)`, or a call whose result has a written type. For all other objects, `impact` names such places as possible callers.

## What it costs

On a busy Mac Studio, 31 December 2026. Django has 2,900 files in Python: medians of 5 runs, with the lowest and the highest.

|                        |             Django |
| ---------------------- | -----------------: |
| New index, computing   |    5.8 s (4.3–6.2) |
| New index, most memory |   420 MB (408–441) |
| After an edit          | 0.33 s (0.29–0.39) |
| Size of the index      |             165 MB |

A project without Python pays nothing: in six projects in TypeScript with 5 million rows, every row is the same with and without the setting, and so are the times.

In mixed projects, without Python and with it, one run each:

| Project       | JavaScript and TypeScript | Python |    Computing |        Memory |         Index |
| ------------- | ------------------------: | -----: | -----------: | ------------: | ------------: |
| wger          |                         3 |    795 | 0.1 to 0.6 s |  30 to 115 MB |    1 to 25 MB |
| netbox        |                        61 |  1,310 | 0.1 to 2.0 s |  50 to 343 MB |   2 to 106 MB |
| warehouse     |                        86 |    949 | 0.1 to 1.0 s |  44 to 212 MB |    3 to 52 MB |
| openlibrary   |                       459 |    845 | 0.7 to 1.8 s | 133 to 287 MB |   28 to 88 MB |
| paperless-ngx |                       475 |    449 | 0.6 to 1.3 s | 156 to 261 MB |   32 to 73 MB |
| dispatch      |                       588 |    717 | 0.2 to 0.7 s |  56 to 129 MB |    8 to 33 MB |
| mealie        |                       602 |    734 | 0.3 to 0.9 s |  73 to 164 MB |   13 to 50 MB |
| frappe        |                     2,393 |  2,271 | 2.3 to 4.8 s | 363 to 519 MB | 117 to 245 MB |

## On by default

A proposal, as of 31 December 2026. Python is behind the setting `python`. This is what [the bar for a language](../../../docs/plans/rust.md#when-a-language-is-done) asks, and what is there.

| The bar                                     | Measured                                                                                                                                                                                                                                                                                                                                  | Holds  |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `impact`: 98 % right                        | The judge's 100 names in five new projects: 0 of 591 places missing without a word, and 2,577 of 2,591 links agree with Pyright. The wrong ones, with a class of a package in front of the own one, are fixed. Judged again: 2,550 links in peft agree with `__mro__`, and all 345 calls in redis-py through a base that two others share | Yes    |
| `affected`: no test missing without a word  | 1,519 of 1,519 tests, and nothing missing for 168 test files in the last round                                                                                                                                                                                                                                                            | Yes    |
| Lists of unused code: 95 % right            | Somebody else read them in 10 projects that no rule was made for: 305 of 313 rows of `unimported-exports`, 165 of 166 of `exported-functions-without-callers` and 228 of 228 unused imports. `unreached-files` had no row there                                                                                                           | Yes    |
| How much the lists miss                     | Of the names that are written nowhere else, `unimported-exports` showed 189 and kept back about 250 as `possibly` or `unknown`                                                                                                                                                                                                            | Known  |
| An update is a new index                    | 282 random steps with written types in six projects, and 608 before, half of them updates: no difference                                                                                                                                                                                                                                  | Yes    |
| It costs nothing where it isn't used        | See above                                                                                                                                                                                                                                                                                                                                 | Yes    |
| Each answer says what codemap can't do here | Read by its builder in a small project: `apply`, `migrate-deprecated` and `package-usage` say that they leave Python out, `rename` refuses methods. `affected` and the lists name a place that loads a module by a computed name. `impact` doesn't, as in TypeScript                                                                      | Mostly |

**How the lists got there.** The first round, in ten other projects, found 62 of 361 rows wrong, from four causes. In the same projects it is 7 of 306 now: one project loads its modules from code that stands in long texts. The 9 wrong rows of the second round had three causes, and those are fixed too: a `setup.py` inside its own package, a name such as `wrapper` in a config that counted as the `app` that a server runs, and a fixture with a second name.

**What isn't shown yet.** `unreached-files` has given only three rows in the twenty projects, all right, so its number says little.

**What would change for people:**

- **Gates can turn red** without a change of the code. In dispatch, `unimported-exports` goes from 0 to 135 rows and `circular-imports` from 0 to 45, in frappe the cycles go from 69 to 526. Whoever has a baseline needs a new one. So it belongs in the notes of the release, with the setting that turns Python off.
- **The answers for JavaScript stay the same,** apart from a few rows that get more exact: `"desk/desktop_layout.py"` in a text no longer counts as a use of the `desktop_layout.js` beside it.
- **The first index takes longer,** and the index gets larger, as the table shows.

## What is next

1. **A second name for a class** as a base, see above. The reader has to note it, and an update has to follow it.
2. **What the lists hide.** The largest groups: 81 names in scripts that nobody imports, and 77 whose module a text names, 58 of them by one line in the settings of mypy. They are `possibly`, which is true, only less useful. A script can be read by a tool that asks for a name, so a rule for them has to be compared with new projects first. A module that is handed on (`setattr(server, …)`) hides everything in it, too.
3. **`apply` and the migrations** don't read Python yet, and say so.

## The parser

`ruff_python_parser` 0.0.25, the parser of [ruff](https://github.com/astral-sh/ruff). A probe in December 2026 compared it with tree-sitter-python 0.25. The judge was `ast` of Python 3.15, on its standard library: 2,064 files, 40 MB, 89,855 functions and classes.

|                                               |            ruff |         tree-sitter |
| --------------------------------------------- | --------------: | ------------------: |
| Wrong or missing name or line in a valid file |           **0** |                 464 |
| Valid files with a reported error             |           **1** |                  62 |
| Lost in 1,804 damaged files, of 81,730        | **518** (0.6 %) |       2,032 (2.5 %) |
| Time, one thread                              |       **0.8 s** |               3.2 s |
| More in the program, and in the download      | 1.4 and 0.46 MB | **0.5 and 0.08 MB** |
| Needs a C compiler for each platform          |          **no** |                 yes |

Both come from crates.io under the MIT licence.

**What it can get wrong:**

- `case C(1, _=3):` is a syntax error for it, although Python takes `_` there. The file keeps its rows.
- **A torn `"""`.** If an edit leaves only one end of a long string, text and code change sides until the next one, and the functions between are missing. All large losses above are of this kind: 26 of the 1,804 files lost anything, up to 73 definitions in one. The file has a row in `parse_errors`, so every answer that names files with syntax errors names it. A missing colon, an open bracket, a stray word or a file that ends in the middle cost nothing.
- **Encodings:** besides UTF-8, a file can declare latin-1, latin-9 or cp1252 in its first lines. With any other one, letters that aren't ASCII become `�`, the code around them is right.

**Deep nesting** can end the process, because the parser calls itself for each level, with about 1.3 KB of stack. So `depth.rs` counts with ruff's own lexer how deep a file can be, and reserves enough before it is read. What would take more than 1 GB, some 350,000 levels, isn't read and gets a row in `parse_errors`.

**An internal crate of ruff:** any version may change it. The versions are pinned exactly, and no other crate sees its types.

## Checks

```bash
cargo test -p codemap_python
bun run known-answers --program rust/target/fast/codemap --data scripts/known-answers/python
```

The known answers were written with Python's own `ast`, its import finders, a language server and by reading, before the first line of the code that they ask for.

| Project       | Cases | Things in the answers |
| ------------- | ----: | --------------------: |
| aiohttp       |    10 |                   151 |
| django        |    12 |                    99 |
| flask         |    13 |                    91 |
| healthchecks  |    16 |                   527 |
| httpie        |     8 |                   124 |
| httpx         |     9 |                   109 |
| opentelemetry |    11 |                   100 |

All are right on 31 December 2026: nothing is missing and nothing is wrong. Beside them, three lists of whole projects were compared once:

- **Imports,** with Python's own finders: 13,271 links in five projects. 3 were missing, tests of Flask that add a folder to `sys.path`, which codemap follows since then. 7 lead to the module itself, `signals.py`, where the finders name the package that imports it too.
- **Calls,** with the language server of basedpyright: 1,049 links that codemap makes, picked at random. 4 led to another place, and each of these was right or as good when read by hand.
- **Unused names,** with `ast`: codemap calls 3,875 names unused, for example in Django 2,328. No other file imports one of them. 6 are used through a module that codemap doesn't see: a test loads `eachdist.py` with `spec_from_file_location`, and another one puts a module into a global variable.
