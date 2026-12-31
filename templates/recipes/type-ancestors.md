---
anchor: symbol
plan_scope: ancestors
plan_depth_param: max_depth
category: Graphs & types
identity:
  - ancestor_file_path
  - ancestor_name
  - relation
params:
  - name: symbol_name
    type: string
    required: true
    description: Name of the class or interface to start from.
  - name: kind
    type: string
    required: false
    description: Only when the start is a `class` or an `interface`.
  - name: max_depth
    type: number
    required: false
    default: 10
    description: How many steps of `extends` to follow at most. `implements` is always one step.
  - name: file_path
    type: string
    required: false
    description: The file that declares it, when several have the name (`src/types/hierarchy.ts`).
actions:
  - type: trace-type-ancestors
    description: "Heritage rows — pair with `codemap show` on `ancestor_name` + `ancestor_file_path`."
---

What a class or interface extends and implements, step by step.

It follows `extends` over several steps (`depth`), and `implements` for one.

A base that isn't in the project ends the way. Its row has a name and no file: `React.Component`, `Error`. A base that an expression makes (`extends mixin(Base)`) has no row.

The table behind it is `type_heritage`. It also has the type arguments, in `type_args`.

```bash
codemap query --recipe type-ancestors --params symbol_name=Dog
codemap query --recipe type-ancestors --params symbol_name=Dog,kind=class,max_depth=1
codemap query --recipe type-ancestors --params symbol_name=Dog,file_path=src/types/hierarchy.ts
```

Returns `depth`, `ancestor_name`, `ancestor_kind`, `ancestor_file_path`, `ancestor_line_start`, `relation` (`extends` | `implements`). `extended_in` is the type that names the base, as `file:line`. Outside the project a base has no kind, file and line.
