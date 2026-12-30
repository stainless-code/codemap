---
anchor: global
category: Apply / migrate
params:
  - name: old_name
    type: string
    required: true
    description: JSX attribute name to replace (e.g. `data-id`).
  - name: new_name
    type: string
    required: true
    description: New attribute name.
  - name: in_file
    type: string
    required: false
    description: Only edits in this file, or in the files of this folder.
  - name: component_name
    type: string
    required: false
    description: Optional filter on the tag name as written (`article`, `Sidebar.Tab`).
actions:
  - type: migrate-jsx-prop
    auto_fixable: false
    description: Rename JSX attribute names on indexed opening tags (review before apply).
    command: codemap apply migrate-jsx-prop --params old_name={{old_name}},new_name={{new_name}},component_name={{component_name}},in_file={{in_file}} --dry-run --force
---

JSX attribute rename edit rows when migrating a component prop.

Diff-shape rows from `jsx_attributes` × `jsx_elements` for **attribute name** renames.

```bash
codemap query --recipe migrate-jsx-prop --params old_name=data-id,new_name=data-testid --format diff-json
codemap apply migrate-jsx-prop --params old_name=data-id,new_name=data-testid --dry-run
```

## What it changes

- The attribute with exactly this name, at its exact column. `id` never touches `data-id`, `xlink:id` or a string that contains `id=`. Several attributes on one line and tags over several lines work.
- An element that already has the new attribute is left alone. `codemap apply` lists it in `skipped_uses`.
- Attribute values, spreads (`{...props}`) and the prop's declaration in the component stay as they are.

Find the attributes first with `find-jsx-usages` and `jsx_attributes` SQL.

`auto_fixable: false`: preview before `--force`.
