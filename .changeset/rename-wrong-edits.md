---
"@stainless-code/codemap": minor
---

`codemap rename` no longer writes these wrong edits:

- `{ size }` becomes `{ size: count }`, and `const { size } = o` becomes `const { size: count } = o`. The key was lost before.
- On a barrel line only the whole name is replaced. `export { fnCore, fn }` no longer turns into `export { goCore, fn }`.
- A default import keeps the name the importing file gave it.
- Enum members, class members, type parameters and calls to a package function with the same name stay as they are.
- `--kind` that matches nothing changes nothing.

Loop variables, and a name that one file imports and exports, can now be renamed.

The `references` table changes a little, so `find-references` does too:

- No longer listed, because they are not uses: labels, `import.meta` and `new.target`, import attribute keys, tuple labels, names of abstract members and accessors, and the declaration of a type parameter.
- New: the `Panel` in `<UI.Panel>`, as `kind = 'member'`.
- A name that only looks like an outer symbol (a parameter of a function type, an enum member, the name of a function expression) is still listed, but `find-symbol-references` no longer links it to that symbol.
- Two kinds of use are now linked to their symbol: a namespace used in a type (`Api.Item`), and an outer name inside a class that has a member with the same name.

An existing index rebuilds once.
