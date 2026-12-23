---
"@stainless-code/codemap": patch
---

`impact --direction down` no longer goes on by name from a call to a parameter or a local constant, such as `next()` or `const onSave = useCallback(…); onSave()`. The call is still listed. It goes on when the value can be traced: from `require` or `import()`, from a function or class of that name in the file, for a constant from an import of that name, or from a destructured name that an imported module or only one function has.
