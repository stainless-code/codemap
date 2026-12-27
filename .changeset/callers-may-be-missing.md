---
"@stainless-code/codemap": minor
---

**`impact` says how far you can trust its list.** `terminated_by: "exhausted"` stood under lists that left callers out. Now it means that codemap knows of no missing call, and there are two other words:

- **`callers_may_be_missing`**: calls may lead to a function of the list, and codemap can't tell. `possible_calls` names the places to read, code before tests, for every function of the walk. The answer starts with a sentence that names the first one.
- **`not_everything_checked`**: no such call was found, and `not_checked` says what could still hide one. The function is passed on without a call or used through its whole module (`<Dialog.Root />`, `lazy(() => import("./page"))`), the same name is used on unknown objects elsewhere, a function or class creates an object that holds it, or a `.vue`, `.svelte`, `.astro` or `.mdx` file imports it, where codemap reads no calls.

```text
# Callers may be missing from this list. codemap can't tell what `workflowService.delete` calls in src/project.service.ts:269, and 12 more like it. …
# possible_calls
  src/project.service.ts:269 deleteProject: workflowService.delete() may call WorkflowService.delete
```

Compared with the TypeScript compiler on 280 random functions and methods of MobX, Ky, Outline and Vite: no list said `exhausted` with a caller missing, and 470 of 494 missing callers are named.

Some calls still go unseen: through a key (`x["run"]()`), on a module with a computed name (`import(name)`), and on an object that is passed as an interface its class doesn't name.

- `possible_calls` has a new shape: `{places, more_places?, places_left_out?}` instead of `{name, count}`.
- **A name that no file has is an error,** not an empty list.
- **`--in` (`in`) that matches no definition is an error** that names the files that do define the symbol. Before, the answer was an empty list. `skipped_scope` is gone. A plain file name such as `--in store.ts` works when one definition has it.
