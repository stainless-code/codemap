---
"@stainless-code/codemap": patch
---

Index calls from module scope and anonymous callbacks, attributed to the nearest enclosing named function, method or class owner (`<module>` at top level), and resolve named import aliases and direct namespace-member calls. Call-graph queries (`impact`, `trace`, `call-path`) now reach calls made inside callbacks such as `map`, `forEach` and `useEffect`; `caller_scope` still shows the callback. Dead-code recipes now account for bound value reads, including callback arguments, and JSX component references.
