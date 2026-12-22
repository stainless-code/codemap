---
"@stainless-code/codemap": patch
---

Index calls from module scope and anonymous callbacks, attributed to the nearest enclosing function, method or class declaration with a name (`<module>` when there is none), and resolve named import aliases and direct namespace-member calls. `caller_scope` shows the callback. Dead-code recipes now account for bound value reads, including callback arguments, and JSX component references.
