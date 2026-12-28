---
anchor: symbol
plan_scope: descendants
plan_depth_param: max_depth
category: Graphs & types
identity:
  - descendant_file_path
  - descendant_name
  - relation
params:
  - name: symbol_name
    type: string
    required: true
    description: Name of the base class or interface.
  - name: kind
    type: string
    required: false
    description: List only a `class`, an `interface` or a `type`.
  - name: max_depth
    type: number
    required: false
    default: 10
    description: How many steps of `extends` to follow at most. `implements` is always one step.
  - name: file_path
    type: string
    required: false
    description: The file that declares the base, when several have the name. What extends it is listed from all files.
actions:
  - type: trace-type-descendants
    description: "Heritage rows — pair with `codemap show` on `descendant_name` + `descendant_file_path`. A row with `unresolved_base` names a base of that name that could not be resolved, so check whether it is the one you meant."
---

Resolved subclasses and implementers when assessing the impact of a type change.

Symbols that **`extends`** or **`implements`** the given type, with transitive **`extends`** descent scoped by resolved **`base_file_path`** / **`base_symbol_id`**.

Heritage edges come from **`type_heritage`**. Recursive walks follow `(descendant_name, descendant_file_path)`.

**Unresolved bases:** a type that extends or implements something called `symbol_name` that could not be resolved (a package that is not indexed, a namespace member) is listed after the resolved rows, with `unresolved_base` set to the base as written. These rows are listed whatever `file_path` says, their own descendants are not followed, and they may or may not mean the type you asked about.

`file_path` only chooses the base, as on `type-ancestors`. Other gaps are the same as for [`type-ancestors`](./type-ancestors.md).

```bash
codemap query --recipe type-descendants --params symbol_name=Animal
codemap query --recipe type-descendants --params symbol_name=Pet,kind=class
codemap query --recipe type-descendants --params symbol_name=Animal,max_depth=1
codemap query --recipe type-descendants --params symbol_name=Animal,file_path=src/types/hierarchy.ts
```

Returns `depth`, `descendant_name`, `descendant_kind`, `descendant_file_path`, `descendant_line_start`, `relation` (`extends` | `implements`), `unresolved_base` (NULL for resolved rows).
