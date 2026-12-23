---
"@stainless-code/codemap": patch
---

`impact --direction down` no longer goes on by name from a call to a parameter or a local constant, such as `next()` or `const onSave = useCallback(…); onSave()`. The call is still listed. It goes on when the value can be traced: from `require` or `import()`, from an imported module that has that name, or from a destructured name that one function has.
