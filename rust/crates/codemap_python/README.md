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
- **`exports`** has every name that a module offers, because Python lets others import all of them. `kind` is `internal` if nobody is meant to: a name with `_`, or one that the module only imports for its own use. An `__init__.py` passes on what it imports from its own package.
- **Imports** have the source as it is written, `..models`, and one row for each file that they load. So `from . import a, b` has two rows if both are modules, `.a` with the name `* as a` and `.b`, like `import * as a from "./a"`. `import a.b` has the name `a.b`, and a second row for `a` if the code uses something else of it. Those below `if TYPE_CHECKING:` are `is_type_only`. `importlib.import_module("a")` is in `dynamic_imports`.
- **References** follow the scopes of Python: a class body isn't seen from its methods, a comprehension has its own names, `global` and `nonlocal` count. Uses of variables of a function are left out.
- **Calls** have the name as it is written, `self.client.send`. A call that begins at a variable of a function has no `scope_local_id`, because nobody knows what the variable holds. So a parameter `load` never counts as the function `load` that the file imports. A decorator is a call by the function that it decorates.
- **Bases** of a class are in `type_heritage`, `unresolved` or `qualified-unresolved` like those of JavaScript that lead nowhere.
- **Tests:** functions and classes of pytest, and classes of unittest, which are those with a base that ends in `TestCase`. `@skip` counts as skipped, `@skipIf` and `@skipUnless…` as conditional.
- **Notes** such as `TODO:` count in comments and docstrings, not in other strings.
- **Complexity** follows the rules for JavaScript. `elif`, `except`, each `for` and `if` of a comprehension, each `case` but `case _`, and each `and` and `or` are one more way. Cognitive complexity counts `elif` and `else` once, however deep they are. A function in another one counts for itself.
- **Copied code:** names, words and values are tokens. Brackets, commas and line ends are in the list, but don't count towards `minTokens`. Docstrings are left out. Two functions have the same `body_hash` if only names, values, annotations and docstrings differ.

## Where an import leads

Codemap runs no Python and reads no environment. It looks where Python would look:

1. A relative import counts from its own package.
2. A full name: first the folder where the importing file would be started, which is the one above its outermost package, then the folders that the manifests name, `src/`, and the root. Manifests are `pyproject.toml` (setuptools, Hatch, Poetry, PDM, uv, pytest), `setup.cfg`, `setup.py`, `pytest.ini` and `tox.ini`.
3. In each folder a package goes before a module, and a module before a folder without an `__init__.py`. Folders of one name in several places are one package.
4. The standard library goes before a folder without code, and before an own module of the same name unless Python starts beside it. Nothing hides what is built into Python, such as `sys`.
5. A name that the project doesn't have is a package that is installed. A relative one, or one below a package of the project, is missing.

These rules were tried out with Python 3.13. What a program changes when it runs, such as `sys.path`, isn't followed.

## What isn't for Python

`package-usage` and `package-mismatches` are about packages of npm, `migrate-deprecated`, `migrate-import-source` and `rename-preview` edit files, and so do `rename` and `apply`. They leave Python out and say so. `find-jsx-usages`, `migrate-jsx-prop` and `visibility-tags` are about things that Python doesn't have.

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
- **Another encoding** than UTF-8 that a file declares in its first lines isn't followed. Such letters become `�`, the code around them is right.

**Deep nesting** can end the process, because the parser calls itself for each level, with about 1.3 KB of stack. So `depth.rs` counts with ruff's own lexer how deep a file can be, and reserves enough before it is read. What would take more than 1 GB, some 350,000 levels, isn't read and gets a row in `parse_errors`.

**An internal crate of ruff:** any version may change it. The versions are pinned exactly, and no other crate sees its types.

## Checks

```bash
cargo test -p codemap_python
bun run known-answers --program rust/target/fast/codemap --data scripts/known-answers/python
```

The known answers were written with Python's own `ast` and by reading, before the first line of this crate.
