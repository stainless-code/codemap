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
- **What the file starts or changes:** `runtime_markers` has the `kind` `main` for `if __name__ == "__main__":`, `sys-path` for a folder that it adds to `sys.path`, `kept-import` for an import that is there on purpose (in a `with pytest.raises(…)`, with `# noqa: F401`, or as `import a as a`), and `own-names` where it asks for its own names by one that it puts together, `globals()[name]` or `eval(text)`. `files.has_side_effects` is 1 if a file calls something at its top level, gives a function to a decorator that may keep it, or changes a value of something else.
- **Names in texts:** `globals()["save"]`, `getattr(sys.modules[__name__], "save")` and the names in `exec("save()")` are uses like any other.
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

As pytest looks for it: the class, the file, each `conftest.py` from the inside out, plugins of the project that `pytest_plugins` names. One that nobody in the project has is of an installed plugin. A fixture that asks for its own name means the next one outside. `affected` follows that, and a changed `conftest.py` or `__init__.py` also reaches everything that Python or pytest loads after it. The answer says how many of the chosen tests come only from there.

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

| Question                                                                                                                                           | Python                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `impact`, `trace`, `explore`, `call-path`, `find-call-sites`                                                                                       | Yes. A call on an object of which nobody knows the class is named as possible                                                                              |
| `importers-of-file`, `find-import-sites`, `find-export-sites`, `find-dynamic-imports`, `fan-in`, `fan-out`, `find-barrel-files`                    | Yes                                                                                                                                                        |
| `circular-imports`                                                                                                                                 | Yes, `static` for imports that run at once, `lazy` if one of them is in a function. Also through the `__init__.py` that Python runs on the way to a module |
| `affected`                                                                                                                                         | Yes, with fixtures, `conftest.py` and `__init__.py`                                                                                                        |
| `unimported-exports`, `exported-functions-without-callers`, `unreached-files`                                                                      | Yes, with `used`, `why` and `seen_at`                                                                                                                      |
| `unused-imports`                                                                                                                                   | Yes. `apply unused-imports` leaves Python out and says how many                                                                                            |
| `gate`, `rule-violations`, `boundaries`                                                                                                            | Yes                                                                                                                                                        |
| `type-ancestors`, `type-descendants`                                                                                                               | Yes, for classes of the project                                                                                                                            |
| `public-api`, `deprecated-symbols`                                                                                                                 | Yes, with `__all__`, `@deprecated("…")` and `.. deprecated::`                                                                                              |
| `show`, `search`, `find-references`, `find-symbol-references`, `find-by-param-type`, `find-decorator-usage`, `env-var-audit`, sizes, copies, tests | Yes                                                                                                                                                        |
| `changes`                                                                                                                                          | **No.** It says how many Python files it didn't compare                                                                                                    |
| `rename`                                                                                                                                           | Yes, for functions, classes and variables of a module. Members of classes and fixtures are refused                                                         |
| `apply`, `migrate-deprecated`, `migrate-import-source`, `rename-preview`                                                                           | **No.** They don't edit Python yet, and say so                                                                                                             |
| `move`                                                                                                                                             | Yes. It corrects the imports, and lists names of modules in texts, such as `"app.tasks.clean"`.                                                            |
| `package-usage`, `package-mismatches`                                                                                                              | **No.** They are about packages of npm, and say so                                                                                                         |
| `find-jsx-usages`, `migrate-jsx-prop`, `visibility-tags`                                                                                           | They are about things that Python doesn't have                                                                                                             |

**Who runs it from outside.** For a method of a class whose base is in a package, and for what pytest and unittest find by its name, `impact` says so instead of "knows of no place that may call it". For a name that nothing uses it asks the rules of the lists, so both give the same reason: a migration, a plugin, a name in a text, a public package. That takes 0.2 to 0.4 s in projects of 300 to 600 files, and only for such a name.

**A module that no path leads to.** `import util` stays open if codemap can't tell which folder a file adds to `sys.path`, and then neither `impact` nor `affected` names the file `util.py`. A rule by the name alone would be wrong more often than right: in ten projects, 23 files add a folder, and of their imports that lead nowhere, those that fit a file by name were `django`, `pytest`, `types` and `pandas`.

**What stays open without types.** `x.save()` on a parameter, or on a variable of a function, leads to no method. `impact` names such places as possible callers. An annotation that names one class would be enough for many of them. That is level 3.

## What it costs

Django, 2,900 files in Python, on a busy Mac Studio in December 2026. Level 1 only reads the files, level 2 also links them. Medians of 5 runs of each, by turns, with the lowest and the highest.

|                        |          Level 1 |          Level 2 |
| ---------------------- | ---------------: | ---------------: |
| New index, computing   |  3.6 s (2.8–3.9) |  6.4 s (4.6–7.2) |
| New index, most memory | 171 MB (168–173) | 247 MB (228–271) |
| After an edit          | 0.28 s (0.2–0.3) | 0.34 s (0.3–0.4) |

A project without the setting pays nothing: in six projects in TypeScript with 5 million rows, every row is the same, and so are the times.

## What is next

As of 31 December 2026, measured against [when a language is done](../../../docs/plans/rust.md#when-a-language-is-done):

1. **What the lists hide.** A name that is written nowhere else is `no`, also if a text names its module, as long as other code than tests imports the module and the name is no class with a base. In 23 projects that adds 17 rows, all of them right when read by hand. Four of these are from a project that wasn't read before the rule was made, so this says little yet about others. A module that is handed on still hides everything in it.
2. **On without a setting.** In ten mixed projects a new index takes 0.2 to 2.4 s more computing and up to 200 MB more memory.
3. **Written types:** `s.repo.save()` with `repo: Repo` leads to one method. The design is on the branch `rust/written-types`.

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
