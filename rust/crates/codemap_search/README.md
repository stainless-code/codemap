# codemap_search

Finds and reads code. So far: `search`, every line that holds a text, and the function it is in. It ports `text-search*.ts`, `text-search-child.ts` and `enclosing-symbols.ts`.

```rust
let index = text::open_index(&config); // nothing if it is missing, old or damaged
let answer = text::search(&config, index.as_ref(), &Request { texts, ..Request::default() })?;
let text = text::to_text(&answer, &request, Style::Plain);
```

- **`text`** is the search. `Answer` is the JSON of the command and of the servers. The files are read as they are now, so it needs no index: that only saves parsing the files with hits, and knows which files have tests.
- **`Request::as_rows`** is for the table `hits`: whole lines, and the hash of each file. **`Request::most`** limits an answer that a server has to send.
- **`files::list` and `files::read`** give the files of a project and their bytes, for others who look into all of them.
- **`Enclosing`** says for a place in a file which function, class or test is around it.

## How it works

One pass over all files, on all cores. The tracked files are searched while Git still looks for new ones.

`text/pattern` reads the regular expressions of JavaScript with the parser of oxc. Then there are two ways to match:

1. **One expression for the whole file** finds the lines that may match. It is built from all texts, and leaves out what it can't say. [`regex-automata`](https://docs.rs/regex-automata) never goes back in the text, so its time grows with the file and no faster.
2. **Each of these lines** is matched exactly: again with `regex-automata`, or with `machine.rs` if the expression looks around (`(?<!a)`), repeats a group (`\1`), or is asked for as a whole word. The machine works like the specification of JavaScript, and stops after a second for one file. So nothing has to run in a process of its own.

## Checks

```bash
cargo test -p codemap_search                       # tests/cases, the same as src/search-cases.test.ts
just outside src/cli/cmd-search.test.ts
bun tasks/compare-search.ts <project> <state folder> <seed> <count>   # random searches, both versions
```

`tests/cases/patterns.jsonl` has expressions, lines, and what JavaScript finds. `PATTERNS=<file> cargo test …` takes another file, for a longer run.

## Differences

- **`(a+)+` and `(\w+HIT)` don't take long any more.** The TypeScript version stops after a second for a file and names it, or gives up after three. That still happens here for expressions that need the machine.
- **The reason why an expression isn't valid** has the words of oxc.
- **`\A` and `\z`** are the start and the end of a line. JavaScript refuses them.
- **`--in` with a pattern** also finds tracked files in `node_modules`.
- **`show save --in .`** looks in the whole project. The TypeScript version finds nothing there.
