---
"@stainless-code/codemap": minor
---

Calls through `this` and `super` now lead to the method. `codemap impact save --direction up` lists the methods that call `this.save()` or `super.save()`, also when `save` comes from a base class in another file. `trace`, `explore`, `node` and the recipe `find-symbol-references` follow these calls too. A class that overrides the method has its own callers. A call stays without a target when the class is not certain, for example in a `function` with its own `this`, or below a base class from a package.

Abstract methods and properties are now symbols, so `show`, `symbols` and the recipes can list them.

`find-symbol-references` also lists calls such as `ns.save()` behind `import * as ns`.
