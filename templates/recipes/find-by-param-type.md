---
anchor: global
category: Symbol & reference lookup
identity:
  - file_path
  - owner_kind
  - owner_name
  - name
params:
  - name: type_text
    type: string
    required: true
    description: Type to find in parameter annotations, as whole words (`AppState` also matches `AppState | null`). Case-sensitive.
actions:
  - type: navigate-to-param
    description: "Every function/method/arrow with a parameter whose type annotation mentions this type; `type_text` is the whole annotation. The recipe `find-symbol-references` lists the callers."
---

Parameters with matching type annotations when finding functions that accept a particular type.

Every parameter whose type annotation contains the given text as a whole word. Powers "find everything that takes a `User`" / "find every fn taking `Promise<...>`" / "find callers of a deprecated type" workflows.

```bash
codemap query --recipe find-by-param-type --params type_text=ClientConfig
codemap query --recipe find-by-param-type --params type_text=string
```

`User` matches `User`, `User[]`, `Promise<User>` and `User | null`, but not `UserId` or `AdminUser`. It is a text match on the annotation, not a type comparison: a type alias that stands for `User` is not followed, and a string literal or property name spelled `User` also matches. For exactly one annotation, filter on the `type_text` column:

```sql
SELECT * FROM function_params WHERE type_text = 'User';
```

Available filters on `function_params`:

- `owner_kind` — `function`, `method`, `getter`, `setter`, `arrow`, `constructor`
- `is_rest = 1` — `...args` rest params only
- `is_optional = 1` — params with `?` or default value
- `default_text IS NOT NULL` — params that have an inline default

Untyped params (no annotation) have `type_text = NULL` and won't match. So do destructured params (`{ id }: User`), and params that only a signature declares (an overload, a function type, an interface method).
