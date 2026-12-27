---
"@stainless-code/codemap": minor
---

**`impact` marks the callers it only found by their name, and names calls through an interface that a class doesn't name.**

A name taken out of an object leads to the only function with that name. That is a guess, and it looked like any other caller. Now it says so, and so does each caller behind it:

```text
$ codemap impact setDayCount --direction up
`setDayCount` has 1 direct caller in 1 file. 1 more caller calls something with that name that codemap can't resolve, so it may be something else (`by_name`). …

Direct callers:
store.ts
  2 reset: export function reset() { setDayCount(); }

Only the name fits, may call something else:
form.ts
  3 onChange: export function onChange() { setDayCount(); }

Callers, step 2:
form.ts page (by name)
```

- In JSON, over MCP and over HTTP, these rows have `by_name: true`, and the call itself has the edge `called_by_name` instead of `called_by`. They come last in their step. `explore` has the same mark.
- **`const save = hooks.save` counts like `const { save } = hooks`.** A call of `save()` was left out without a word before. When several functions have that name, the call is in `possible_calls` or counted in `not_checked`.
- **An object can be passed as an interface that its class doesn't name:** `take(new Service())` with `function take(it: Startable) { it.start(); }`. The list for `Service.start` was called `exhausted`. Now `possible_calls` has the line with `it.start()`, when the class has every required member of the interface and a file uses both.
- **Functions in a `namespace` or `declare module`** get `possible_calls` like methods. A call such as `utils.Rule.create()` that codemap can't follow was left out without a word.

Compared with the TypeScript compiler on nest, excalidraw and typescript-eslint, 5 of about 9,100 functions and methods had a list that was called `exhausted` and lacked a caller because of these calls. Now none has.
