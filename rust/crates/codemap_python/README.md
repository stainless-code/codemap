# codemap_python

Reads Python files: what they declare, call and import. This is level 1 of [the plan](../../../docs/plans/rust.md#levels-of-a-language), the structure. Where an import leads and what a name means is level 2, and nothing here guesses at it.

```rust
if is_python(path, first_line) {
    let Extracted { failure, clone_tokens, markers } = extract(source, path, &mut rows, wants_clone_tokens);
}
```

It writes its rows into `codemap_db::rows::Rows` itself. Only `codemap_index` calls it, through [`languages.rs`](../codemap_index/src/languages.rs).

**A preview.** Python files are only read with `"python": true` in the config. The setting isn't documented until version 1, so a project without it keeps its index as it is.

## What a row means in Python

- **Symbols:** `function`, `class`, `method`, `getter` (`@property`, `@cached_property`), `setter`, `property` for a name that a class assigns, `const` and `var` for one of the module (`const` if it is in capitals or `Final`), and `type`. The names in a function are its own business. A symbol starts at its first decorator.
- **`is_exported` is always 0, and `exports` is empty.** Python has no such word, and what others use is a question of level 2.
- **Calls** have the name as it is written, `self.client.send`. `callee_symbol_id` and `callee_resolution_kind` are empty: nobody knows what is called.
- **Imports** have the source as it is written, `..models`, and never a target. Those below `if TYPE_CHECKING:` are `is_type_only`. `importlib.import_module("a")` is in `dynamic_imports`.
- **Bases** of a class are in `type_heritage`, `unresolved` or `qualified-unresolved` like those of JavaScript that lead nowhere.
- **Tests:** functions and classes of pytest, and classes of unittest, which are those with a base that ends in `TestCase`. `@skip` counts as skipped, `@skipIf` and `@skipUnless…` as conditional.
- **Notes** such as `TODO:` count in comments and docstrings, not in other strings.
- **Complexity** follows the rules for JavaScript. `elif`, `except`, each `for` and `if` of a comprehension, each `case` but `case _`, and each `and` and `or` are one more way. Cognitive complexity counts `elif` and `else` once, however deep they are. A function in another one counts for itself.
- **Copied code:** names, words and values are tokens. Brackets, commas and line ends are in the list, but don't count towards `minTokens`. Docstrings are left out. Two functions have the same `body_hash` if only names, values, annotations and docstrings differ.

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
