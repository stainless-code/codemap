---
"@stainless-code/codemap": minor
---

**`impact` no longer calls a list complete when a method is taken out of its object under another name.** After `const { stop: end } = job; end()`, it said that no caller of `stop` was missing. Now it counts these places with the uses it can't place, in every form: a parameter, a loop, a callback, an assignment, with or without a type. The same goes for a method that is taken out and passed on: `const { stop } = job; list.map(stop)`.

- A loop such as `Object.values(handlers).forEach((run) => run())` is named for every function in `handlers`, also when `handlers` is a module.
- `require(path)` with a path that only the run time knows is treated like `import(path)`: `const plugin = require(path); plugin.save()` may call any exported `save`. Such a `require` has a row in `dynamic_imports` now.
- `find-references` lists the `stop` in `{ stop: end }` too, as a `member`. Your own SQL and gates on `references` see these rows.
- A named import of `exports.save = function () {}` isn't followed by codemap, so `impact` shows that line as a use now and doesn't call the list complete.
- `impact` is faster for some functions with many callers. For `useI18n` in n8n (38,000 files) it needs about a quarter less work than 0.16.0.
