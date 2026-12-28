---
"@stainless-code/codemap": minor
---

**`impact` answers in words first, then shows the code of each call.** The terminal, MCP and HTTP give the same text. The first lines say how many callers there are, how sure that is and where they are:

```text
$ codemap impact createResolutionContext --direction up --depth 1
`createResolutionContext` has 12 direct callers in 1 file. codemap knows of no missing one.

By folder: packages/core/injector 12

Direct callers:
packages/core/injector/injector.ts
  275 loadInstance: ...this.createResolutionContext(
  351 loadMiddleware: this.createResolutionContext(contextId, inquirer || wrapper),
  …
```

- **"codemap knows of no missing one" is about the direct callers.** Before, a doubt about a caller three steps away stood above a complete list of direct callers. Now the answer says which of the two it means, and names what could hide a direct caller.
- **When several files define the name,** the answer names them with the callers of each, and says how to pick one. In nest, 3 files define `getArgByIndex`, and their callers are 9, 3 and 1.
- **An import of the name that leads to no file is named,** such as `import { save } from "@/save"` when only `vite.config` knows `@`. Then `impact save` doesn't say "knows of no missing one". Declared packages and Node's own modules don't count. The fields are in `not_checked.imports_to_no_file`.
- **A component that imports the object or instance with the function is named** like one that imports the function itself, because codemap doesn't read the calls in `.vue`, `.svelte`, `.astro` and `.mdx` files.
- **With Nuxt or `unplugin-auto-import`** the answer for an exported function says that it can be used without an import.
- **Many callers are counted by folder,** and the answer lists the nearest 50 rows, code before tests. It says how to list them all. For a function with 384 callers in n8n the MCP answer has 8,000 characters instead of 99,000.
- **Classes and interfaces list what extends or implements them,** directly and through others. `impact PipeTransform` was empty in nest, now it has 49 rows. `explore` lists them too.
- **A caller in a wrapped class field has the name of the field:** `onKey = debounce(() => save())` is listed as `onKey`, no longer as its class.
- **Types, enums and constants** are named as what they are, with the lines that use them.
- **An outdated index is named in the text** in the terminal, over MCP and over HTTP, and then no list is called complete. When a file changed after the last index or is gone, the code of its calls is left out and the answer names the file.

What changes for scripts:

- **MCP and HTTP answer with the text.** Pass `format: "json"` for fields. `codemap impact --json` still prints JSON.
- **`limit` is 50 by default (500 before) and only cuts the rows shown.** `summary.nodes` counts all rows. `terminated_by: "limit"` now means that the walk stopped at 500 rows, or at your `limit` when that is higher. The direct callers are always complete.
- New fields: `answer`, `folders`, `more_folders`, and on a direct caller `call_lines`, `calls` and `call`. New values of `edge`: `extended_by` and `implemented_by`.
- `possible_calls` is `{total, direct, places, more_places?}`. `direct` places may call the target itself, and they come first. `places_left_out` is gone.
- `not_checked.module_passed_on` has the lines that pass on a whole module, as `use(module)` does, or the object with the function, as `register(handlers)` does. They were part of `passed_on`. It is `{name, uses, places, more_uses?}` and names every line, up to about 4,500 characters. Both have `only_tests: true` when all lines are in test files.
- `matches` comes step by step, and within a step the certain callers first.
