---
anchor: global
category: Symbol & reference lookup
identity:
  - file_path
  - target_kind
  - target_name
  - name
params:
  - name: name
    type: string
    required: false
    description: Decorator name without `@` or arguments (`Body`, `Injectable`). Omit to list every decorator.
actions:
  - type: navigate-to-decorator-usage
    description: Decorator sites with the decorated target and the decorator arguments.
---

Where decorators stand, what each one decorates, and the arguments it gets.

Decorators on classes, methods, accessors, properties and parameters.

```bash
codemap query --recipe find-decorator-usage
codemap query --recipe find-decorator-usage --params name=Body
```

`name` is the decorator, the last part for `@a.b()`. `target_name` is what it decorates (the class, member or parameter), and is NULL when that has no plain name, such as a destructured parameter. `args_text` is the text between the parentheses, NULL when there is none.
