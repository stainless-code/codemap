---
"@stainless-code/codemap": patch
---

Scope constructor parameters to the constructor body. `symbols.ts` filed them at the class scope, so a same-named reference in a sibling method bound to the constructor parameter instead of the module import — wrong for bindings, find-references, rename-preview, and callers. They now live on the constructor's own method scope, so one scope walk answers bindings and the evented-call resolver: sibling and static methods see the import, the constructor body sees the parameter, and parameter properties stay on the `this.x` path. Class expressions now record their constructor parameters too.
