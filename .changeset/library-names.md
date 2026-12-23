---
"@stainless-code/codemap": patch
---

`impact`, `node`, `explore`, `trace` and `call-path` no longer take a call of a library function for a call of your function with the same name. With `import { render } from "@testing-library/react"`, a call of `render()` is no caller of your own `render`, whether the library is installed or not. The same goes for names from `require`, also when `const { render } = require(…)` stands on several lines.

- An import of one of your own packages, or a path that can't be resolved, can still lead to your function, so these callers stay.
- `impact debounce` still lists who calls `debounce` when your project has no function of that name.
- A bare call of a parameter, such as `routes()`, is no longer listed as a caller of a method or function `routes` elsewhere.
- In a test file, `describe()`, `it()`, `expect()`, `beforeEach()` and the like are calls of the test framework, also without an import. They are no callers of a function of yours with that name, unless the project declares the name for all files, for example in a script file or with `declare global`.
- `untested-and-dead` no longer lets such a call hide your unused function of that name, and `index-summary` doesn't count it among the calls with a target.
- In your own SQL, `calls.callee_resolution_kind` has the new value `library` (before: `imported`, `same-file` for `require`, or `unresolved` for test globals).
