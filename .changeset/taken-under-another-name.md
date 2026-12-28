---
"@stainless-code/codemap": minor
---

**`impact` no longer calls a list complete when a method is taken out of its object under another name.** After `const { stop: end } = job; end()`, it said that no caller of `stop` was missing. Now it counts these places with the uses it can't place, in a parameter, a loop, a callback or an assignment, with or without a type. A new name for a function of a module that only the run time knows, as in `const { save: s } = require(path)`, isn't noticed yet. The same goes for a method that is taken out and passed on: `const { stop } = job; list.map(stop)`.

- **An object that is handed on is named** for every function in it. After `export const handlers = { save() {} }`, the lines with `register(handlers)`, `{ methods: handlers }`, `{ ...handlers }`, `return handlers`, `<Box on={handlers} />` or `Object.values(handlers)` are listed for `save`, also after an import under another name. `handlers.other`, `typeof handlers` and `Object.keys(handlers)` hand nothing on.
- `references.taken_members` is filled for every name, not only for an `import * as x`, and is `[]` where the code takes nothing out of the object, as in `typeof x`. So `const core = await import("./core"); spyOn(core, "load")` no longer makes all other exports of that module count as used in `unimported-exports`.
- `require(path)` with a path that only the run time knows is treated like `import(path)`: `const plugin = require(path); plugin.save()` may call any exported `save`. Such a `require` has a row in `dynamic_imports` now.
- `find-references` lists the `stop` in `{ stop: end }` too, as a `member`. Your own SQL and gates on `references` see these rows.
- A named import of `exports.save = function () {}` isn't followed by codemap, so `impact` shows that line as a use now and doesn't call the list complete.
- `impact` is faster for some functions with many callers. For `useI18n` in n8n (38,000 files) it needs about a quarter less work than 0.16.0.
