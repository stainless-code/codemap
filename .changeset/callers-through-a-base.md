---
"@stainless-code/codemap": minor
---

**`impact` says which callers go through an interface or a base class.** A caller that calls an interface or a base class may run another class. Only the call itself said so, and not the callers behind it. Now each of these rows has `via_base: true`:

```text
$ codemap impact archive --in src/flow.ts --direction up
`archive` has 1 direct caller in 1 file. 1 more caller calls an interface or a base class of it and may run another class (`via_base`). …

Direct callers:
src/jobs.ts
  8 nightly: flow.archive();

Through an interface or a base class, may run another class:
src/folder.ts
  12 deleteFolder: this.handler.archive();

Callers, step 2:
src/project.ts removeProject (via base)
```

- **Rows without the mark come first** in their step, and a caller that is reachable both ways is one of them.
- **A member that many classes implement ends the walk.** With more than 5 classes outside tests, its callers are listed with `not_followed: true`, and the answer says `callers_may_be_missing`. Run `impact` for such a caller to go on.
- **`--skip-via-base` (`skip_via_base` on MCP and HTTP)** leaves these callers out.
- **More of them are found, and fewer that can't happen.** In nest, 295 calls of `app.close()` now lead to `NestApplicationContext.close`, which only a subclass ties to the interface. A call on an object of another branch of classes isn't listed any more: compared with the TypeScript compiler, 7 of 864 such callers of 300 methods in nest can't happen (271 of 1,129 before), and in TypeORM none of 813 (24 of 835).
- **Names that only look the same.** Two files can have a constant with one name, such as `export const Roles = Reflector.createDecorator()`. `impact Roles --in <file>` now lists the callers of that one only. A parameter with the name of a function in its file is no caller either. When that function is passed on somewhere, the call is in `possible_calls`.
- **Class expressions count too.** `export const Dog = class extends Animal { … }` has its callers through `Animal`, and `type_heritage` has a row for it.
- **An object that may stand in for an interface is no longer `exhausted`.** For a function of an object literal, `possible_calls` or `not_checked` now has the calls of an interface or base member with its name.
- `explore` has the same marks. `trace` doesn't enter the methods behind an interface, and says so when that is the only way.
- `via_base` at the top of the answer is now `base_members`. `calls` has the new column `receiver_symbol_id`, the class of the object, and `type_heritage` has `child_class_scope_id`. The index is rebuilt once.
