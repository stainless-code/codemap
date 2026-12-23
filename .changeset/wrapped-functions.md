---
"@stainless-code/codemap": patch
---

A variable or class field that holds a function in `memo`, `forwardRef`, `observer`, `useCallback`, `useEvent`, `useStableCallback`, `debounce` or `throttle` (also as `React.memo`, also nested) now owns that function: calls in it are the variable's calls, the variable is a `function` with parameters and complexity, and a wrapped React component is listed in `components`. A function passed to any other call still belongs to the code around it. An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
