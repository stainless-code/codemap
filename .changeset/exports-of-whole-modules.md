---
"@stainless-code/codemap": minor
---

**The lists of unused code no longer lose items without a word.** Two things hid them:

- **One `import * as x` made every export of that file count as used.** Now `unimported-exports` looks at what the code takes: `x.save`, `x["save"]`, `const { save } = x` or `vi.spyOn(x, "save")` count for `save` alone. The same goes for `await import("./x")`, `require("./x")` and `export * as x`.
- **An unused import `RED` counted as used because of `Kind.RED`.** `unused-imports` now lists it.

Three uses count that were missing until now, so the exports they take are no longer listed:

- `import("./types").Shape` in a type counts for `Shape`.
- `vi.importActual("./x")` and `jest.requireActual("./x")` count like `import("./x")`, except inside a mock of `./x` itself. `codemap impact` still names what such a mock calls, also through `importOriginal`.
- ``import(`./langs/${lang}.ts`)`` counts for every file that it can load.

Where code hands on the whole module (`use(x)`, `{ ...x }`, `x[key]`), Codemap can't tell what is used. Then all exports of the module still count as used, except its types, and a message says so with the place: "2 exports are left out that may be unused. The code hands on the whole module as an object, so Codemap can't tell what is used of it: passed.ts (2) in main.ts:4."

**What changes for you:**

- `unimported-exports` and `unused-imports` can have more rows. A gate on them can fail with the same code: look at the new rows, then raise `max`, or use `"scope": "introduced"`.
- `exported-functions-without-callers` can have fewer rows. It leaves out the functions of a module that is handed on, and the message counts them. It also no longer lists a component that is only used as `<UI.Panel>` after `import * as UI`.
- `codemap changes` and `codemap impact` know the same forms, so `const { save } = x` is a certain use of `save` now and no longer a possible one.
- Your own SQL can read the table `module_object_uses`: `module`, `name` (`*` for the whole object), `file_path` and `line_start`. It is filled when a query reads it.
