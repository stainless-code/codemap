---
"@stainless-code/codemap": patch
---

`impact`, `node`, `explore`, `trace` and `call-path` no longer take a call of a library function for a call of your function with the same name. With `import { render } from "@testing-library/react"`, a call of `render()` is no caller of your own `render`, whether the library is installed or not. The same goes for names from `require`.

- An import of one of your own packages, or a path that can't be resolved, can still lead to your function, so these callers stay.
- `impact debounce` still lists who calls `debounce` when your project has no function of that name.
- A bare call of a parameter, such as `routes()`, is no longer listed as a caller of a method or function `routes` elsewhere.
- In your own SQL, `calls.callee_resolution_kind` has the new value `library` (before: `imported`, or `same-file` for `require`).
