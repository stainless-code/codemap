---
"@stainless-code/codemap": patch
---

Record the right fact for the TypeScript namespace edge cases left after #276.

- A decorator now names the declaration it decorates, so a one-line `namespace N { @dec export class C {} }` targets `C` instead of the namespace row that shares its line.
- Only an instantiated namespace occupies the value space: `namespace Foo { export type A = string }` no longer shadows a same-named `const Foo`, and is no longer a value binding of its own.
- `export default` now flags an interface, type alias or enum as `is_default_export`, so a default-imported base resolves like a default-imported class. Every declaration of a merged `interface N {}` + `namespace N {}` default carries the flag.
- A `declare module "x"` body's default export is no longer the file's default heritage base.
- `import("pkg").X` is a `member` reference, not a local `type` one — no false binding and no false rename hit for a local `X`. A `typeof` operand keeps `value`, qualified form included (`typeof import("pkg").X.Y`).
- The `type-ancestors` recipe joins heritage edges by the child's scope, so two same-named classes in different namespaces no longer merge their ancestors.
- `Foo.member()` resolves through a declaration merge: `class Foo {}` / `function Foo` / `enum Foo` plus `namespace Foo {}` binds the namespace's exported member whatever order the two declarations appear in.
