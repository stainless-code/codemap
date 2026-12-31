# codemap_loads

What the text of a file says about others that it loads without an import: a worker, a mock, the setup of a test runner, another condition of a package. New in the Rust version.

```rust
for load in loads_of("src/run.ts", source, starts_programs) {
    // kind, name, target, condition, line
}
```

It only reads the text that it gets. It opens no files and doesn't know which others there are.

The rows are in the table `file_loads`. Which file a `target` means is asked anew each time, in `codemap_impact`: by `affected`, and for the conditions also by `impact` and the lists of unused code. So a row changes only with its own file, and a file that comes, goes or gets another name needs no update of the others.

| Kind           | Such as                                                                  | `target` starts at                       |
| -------------- | ------------------------------------------------------------------------ | ---------------------------------------- |
| `path`         | `new URL("./a.ts", import.meta.url)`, `join(__dirname, "a.html")`        | the folder of the file                   |
| `program-path` | `fork("./a.ts")`, `new Worker("./a.js")`, `require.resolve("./a")`       | the same, the package, or the project    |
| `word`         | a path in any text of code that starts programs, or imports a variable   | the same                                 |
| `mock`         | `vi.mock("./a")`, `jest.mock("axios")`                                   | the folder of the file, or it is a name  |
| `module`       | `patch("app.svc.send")`, `cls = "app.svc:Service"` in Python             | a name, which begins with a module       |
| `setup`        | `setupFiles: ["./a.ts"]`, `"test": "node --import ./a.ts"`               | the folder of the config, or the package |
| `alias`        | `alias: { "@": "./src" }` in the config of a test runner. `name` is `@`  | the same                                 |
| `condition`    | several files for one `name` in `imports` or `exports` of `package.json` | the folder of the `package.json`         |
| `unknown`      | `globalSetup: find()`: only running the config tells. `name` has it      | it is the value as written               |

It reads texts and no syntax tree, so it takes a little more than there is: `target` can be a path that leads nowhere.

A config can import another file with a part of the settings. Nothing in that file says so, and `file_loads` has no `setup` for it. `affected` reads these few files itself, with `loads_of_config`.
