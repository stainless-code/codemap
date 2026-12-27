---
anchor: global
category: Symbol & reference lookup
identity:
  - file_path
  - source_kind
  - source_text
params: []
actions:
  - type: navigate-to-reference
    description: "Each row is a dynamic `import()` site with specifier kind and async-fn context."
---

Dynamic import sites with resolution details when inspecting lazy module loading.

List every dynamic `import()` in the indexed project. `resolved_path` is the file it loads, when the path is a plain string that can be resolved. A path joined with `+` is shown as the template that means the same: `"./pages/" + name` as `` `./pages/${name}` ``.

`vi.importActual("./x")`, `jest.requireActual("./x")` and the like are in the list too, and `vi.mock("./x", async (importOriginal) => …)`, because the function can load the original. So is `require(path)` with a path that isn't a plain string, unless the file has a `require` of its own.

```bash
codemap query --recipe find-dynamic-imports
```

Filter to lazy imports outside async functions:

```bash
codemap query --json "SELECT * FROM dynamic_imports WHERE source_kind = 'literal' AND in_async_fn = 0"
```
