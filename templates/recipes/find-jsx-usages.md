---
anchor: symbol
category: Symbol & reference lookup
identity:
  - file_path
  - component_name
params:
  - name: component_name
    type: string
    required: true
    description: Tag name as written (`ProductCard`, `article`, `Sidebar.Tab`, `motion.div`).
actions:
  - type: navigate-to-jsx-usages
    description: Each row is one JSX element occurrence with line/column bounds.
  - type: apply-rename-preview
    description: "Component tag rename — uses `component_name` as `old`; replace NEW before apply. A dotted tag (`Sidebar.Tab`) names a member, which rename-preview does not rename."
    command: codemap apply rename-preview --params old={{component_name}},new=NEW --dry-run
  - type: apply-migrate-jsx-prop
    description: "Attribute rename on matching elements — replace OLD_ATTR/NEW_ATTR; `component_name` binds from query param."
    command: codemap apply migrate-jsx-prop --params old_name=OLD_ATTR,new_name=NEW_ATTR,component_name={{component_name}} --dry-run --force
---

JSX element sites when locating uses of a component or HTML tag.

JSX elements, from the table `jsx_elements`.

`component_name` is the tag as written and has to match in full: `Tab` does not list `<Sidebar.Tab>`, and `div` does not list `<motion.div>`.

```bash
codemap query --recipe find-jsx-usages --params component_name=article
```

Join `jsx_attributes` on `element_id` for attribute-level queries.

Apply path: `actions[].command` of the answer (or [`migrate-jsx-prop`](./migrate-jsx-prop.md) / [`rename-preview`](./rename-preview.md) directly).
