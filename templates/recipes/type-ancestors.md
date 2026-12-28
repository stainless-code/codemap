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

Base types and direct implemented interfaces when tracing a type's inheritance contracts.

Transitive **`extends`** chain plus direct **`implements`** interfaces for a class or interface.

Heritage edges come from the indexed **`type_heritage`** table (AST extraction + import-aware resolve pass). Generic type arguments are stored in `type_args` but graph walks use `base_simple_name`. Rows with `resolution_kind` of `qualified-unresolved` or `unresolved` are omitted from walks (including non-simple expressions marked with `base_qualified_name = '(expression)'`).

**Gaps:** qualified namespace extends (`pkg.Type`) stay unresolved until a namespace map exists. Direct `implements` edges are depth 1 only (not transitive).

```bash
codemap query --recipe type-ancestors --params symbol_name=Dog
codemap query --recipe type-ancestors --params symbol_name=Dog,kind=class,max_depth=1
codemap query --recipe type-ancestors --params symbol_name=Dog,file_path=src/types/hierarchy.ts
```

Returns `depth`, `ancestor_name`, `ancestor_kind`, `ancestor_file_path`, `ancestor_line_start`, `relation` (`extends` | `implements`).
