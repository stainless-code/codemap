# codemap_search

Finds and reads code. It ports `text-search*.ts`, `enclosing-symbols.ts`, `show-*.ts`, `search-query-parser.ts`, `context-engine.ts` and the files of `resource-handlers.ts`.

- **`text`** is `search`: every line that holds a text, and the function it is in.
- **`show`** says where a symbol is declared, by name or by a query such as `kind:class path:src/`, with its code if asked.
- **`Lookup::choose_files`** names the files that `show <name>` needs, so that the first one in a project doesn't wait for the whole index.
- **`file`** has the symbols, imports, exports and coverage of one file.
- **`context`** is what an agent reads first: the size of the project, its hubs, and recipes for what it wants to do.

`verify` is in `codemap_query`, beside the surfaces that it checks.

## Search

```rust
let index = text::open_index(&config); // nothing if it is missing, old or damaged
let answer = text::search(&config, index.as_ref(), &Request { texts, ..Request::default() })?;
let text = text::to_text(&answer, &request, Style::Plain);
```

- **`Answer`** is the JSON of the command and of the servers. The files are read as they are now, so it needs no index: that only saves parsing the files with hits, and knows which files have tests.
- **`Request::as_rows`** is for the table `hits`: whole lines, and the hash of each file. **`Request::most`** limits an answer that a server has to send.
- **`files::list` and `files::read`** give the files of a project and their bytes, for others who look into all of them.
- **`Enclosing`** says for a place in a file which function, class or test is around it.

### How it works

One pass over all files, on all cores. The tracked files are searched while Git still looks for new ones.

`text/pattern` reads the regular expressions of JavaScript with the parser of oxc. Then there are two ways to match:

1. **One expression for the whole file** finds the lines that may match. It is built from all texts, and leaves out what it can't say. [`regex-automata`](https://docs.rs/regex-automata) never goes back in the text, so its time grows with the file and no faster.
2. **Each of these lines** is matched exactly: again with `regex-automata`, or with `machine.rs` if the expression looks around (`(?<!a)`), repeats a group (`\1`), or is asked for as a whole word. The machine works like the specification of JavaScript, and stops after a second for one file. So nothing has to run in a process of its own.

## Checks

```bash
cargo test -p codemap_search                       # tests/cases, the same as src/search-cases.test.ts
just outside src/cli/cmd-search.test.ts
bun tasks/compare-search.ts <project> <state folder> <seed> <count>   # random searches, both versions
bun tasks/compare-commands.ts show <project> <state folder> <that of TypeScript> <seed> <count>   # or context, file, verify
```

Whole commands are in `apps/codemap/tests/commands`. `tests/cases/patterns.jsonl` has expressions, lines, and what JavaScript finds. `PATTERNS=<file> cargo test …` takes another file, for a longer run.

## Differences

- **`(a+)+` and `(\w+HIT)` don't take long any more.** The TypeScript version stops after a second for a file and names it, or gives up after three. That still happens here for expressions that need the machine.
- **The reason why an expression isn't valid** has the words of oxc.
- **`\A` and `\z`** are the start and the end of a line. JavaScript refuses them.
- **`--in` with a pattern** also finds tracked files in `node_modules`.
- **`show save --in .`** and `path:.` in a query look in the whole project. The TypeScript version finds nothing there.
- **Symbols on the same line** come in the order of the source. In the TypeScript version it depends on the index that SQLite uses.
- **`show --print-sql --json`** gives the reason why a query isn't valid as JSON. The TypeScript version prints it as text.
- **`show` says where a name is that no symbol has,** if it stands in code: in a language whose functions Codemap doesn't read, behind a syntax error, or in `export { a as b }`. The TypeScript version says only that there is no such symbol.
- **`file` for a path that isn't in the index** says so and what may be meant: ``codemap file: `src/buton.ts` isn't in the index. Did you mean `src/button.ts`?`` The TypeScript version names an address that only a server knows, `codemap://files/src%2Fbuton.ts`.
- **An expression with `\n` that finds nothing** gets the reason: each line is searched on its own.
