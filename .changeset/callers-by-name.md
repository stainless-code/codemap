---
"@stainless-code/codemap": minor
---

**`impact` marks the callers it only found by their name, and names calls through an interface that a class doesn't name.**

A name taken out of an object leads to the only function with that name. That is a guess, and it looked like any other caller. Now it says so, and so does each caller behind it:

```text
$ codemap impact setDayCount --direction up
# `onChange` in form.ts and 1 more are found by a name only (`by_name`). They may call something else.
  [1] up called_by reset (store.ts)
  [1] up called_by_name onChange (form.ts) (by name)
  [2] up called_by page (form.ts) (by name)
```

- In JSON, over MCP and over HTTP, these rows have `by_name: true`, and the call itself has the edge `called_by_name` instead of `called_by`. They come last, also when `--limit` cuts. `explore` has the same mark.
- **An object can be passed as an interface that its class doesn't name:** `take(new Service())` with `function take(it: Startable) { it.start(); }`. The list for `Service.start` was called `exhausted`. Now `possible_calls` has the line with `it.start()`, when the class has every required member of the interface and a file uses both.
- **Functions in a `namespace` or `declare module`** get `possible_calls` like methods. A call such as `utils.Rule.create()` that codemap can't follow was left out without a word.

Compared with the TypeScript compiler on nest, excalidraw and typescript-eslint, 2 of about 9,100 functions and methods have a list that is called `exhausted` and lacks a caller, 7 before. Both are called through a key (`x["run"]()`), which codemap still doesn't see.
