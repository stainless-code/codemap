---
"@stainless-code/codemap": patch
---

Index calls from module scope and anonymous callbacks, attributed to the nearest enclosing named function, method or class owner (calls in a class body belong to the class; `<module>` at top level, including the body of a function only a call receives there, with `caller_scope` showing the callback), and resolve named import aliases and direct namespace-member calls. Call-graph queries (`impact`, `trace`, `call-path`) now reach calls made inside callbacks such as `map`, `forEach` and `useEffect`; `caller_scope` still shows the callback. Dead-code recipes now account for bound value reads, including callback arguments, and JSX component references.
