---
"@stainless-code/codemap": patch
---

Decorator links now resolve to the decorated class or member for multi-line declarations and one-line namespaces. A getter and setter sharing one line links to the first, while computed or string-literal keys and class-expression members stay unlinked. `accessor` fields and class expressions record no decorator rows.
