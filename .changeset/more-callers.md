---
"@stainless-code/codemap": minor
---

**More calls lead to the method they call.** `impact`, `trace`, `explore` and `changes` now follow an object through the code that hands it on:

```ts
const { agents } = await services(); // a function with one `return`, or a written return type
await agents.findById(id);

await Container.get(Runner).run(); // any `get<T>(type: Constructor<T>): T` in the project

const { WorkflowService } = await import("./workflow.service");
import("./lib").then((m) => m.load());
```

- In n8n, `impact` finds 39 of 41 endpoints that reach one method (27 before), and 154 of 157 uses of five methods (135 before). Over 43,000 more calls have a target there. Compared with the TypeScript compiler, none of the new ones is wrong in n8n, nest and cal.com.
- Also followed: `x.a.method()`, object types and type aliases, `x as Store`, destructured parameters, `Promise.all([import(…), …])`, and methods that return one of these.
- What isn't certain stays without a target and is counted in `possible_calls`: a container from `node_modules`, a function with several `return`s and no written type, type parameters.
- `changes` finds what the callback of `import("./lib").then(…)` uses, and names taken with `const { load: run } = await import("./lib")`.
- **`symbols.type_name` is now `value_type`**, as JSON: `"Store"` for `x: Store`, `["Store","new"]` for `= new Store()`, and the way to the value for the rest. A class of a namespace is `["db",".Store","new"]`, and a function now has what it returns. In your own SQL, `type_name = 'Store'` becomes `value_type IN ('"Store"', '["Store","new"]') AND kind NOT IN ('function', 'method')`. `gate --base` takes your gates from the base commit, so the pull request that updates such a gate still fails there once. `calls` has the new column `receiver_type`. The index is rebuilt once.
