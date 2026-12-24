---
"@stainless-code/codemap": minor
---

Calls on an object now lead to the method when the code names its class or interface. `codemap impact find --direction up` lists `this.users.find()` with `constructor(private users: Users)`, `store.save()` with `const store = new Store()` or a parameter `store: Store`, `Store.create()`, and calls along several fields. `trace`, `explore`, `node` and `find-symbol-references` follow these calls too. On three public projects between 82 and 96 % of the calls to the project's own code now lead to the definition that TypeScript names, up from 32 to 51 % with 0.12.0.

- A call through an interface leads to the member of the interface. When you ask for a method that implements it, or that overrides a base method, `impact` lists those callers with the edge `called_via_base`, because the call may run another class. `via_base` names the interface or base member.
- `possible_calls` in the answer of `impact` counts the calls of the same name whose class codemap can't tell, such as values that a function returns. No callers together with `possible_calls` does not mean unused.
- Members of interfaces are now symbols, so `show`, `symbols` and the recipes can list them.
