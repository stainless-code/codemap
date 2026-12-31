---
anchor: global
category: Usage & boundaries
identity:
  - file_path
  - name
params:
  - name: path_prefix
    type: string
    required: false
    default: ""
    no_limit: ""
    description: Only enums in files whose path starts with this, for example a folder such as src/lib/ (a literal prefix, not a LIKE pattern)
  - name: row_limit
    type: number
    required: false
    default: 50
    no_limit: -1
    description: Maximum rows to return (default 50; -1 for all)
  - name: include_uncertain
    type: boolean
    required: false
    default: false
    description: Also list members that something may read, with the reason in `why`
actions:
  - type: review-enum-member
    auto_fixable: false
    description: "No indexed code reads this member by its name. A number or a text from outside, such as a database, can still stand for it."
---

Enum members that no indexed code reads by name.

```ts
export enum State {
  Open,
  Gone,
}
console.log(State.Open);
```

Here `State.Gone` is listed. `State["Gone"]`, `State.Gone` as a type, and an import under another name count as reads, and so does another member that takes its value from it.

```bash
codemap query --recipe unread-enum-members
codemap query --recipe unread-enum-members --params path_prefix=src/lib/
codemap query --recipe unread-enum-members --params include_uncertain=true
```

**What isn't certain isn't listed.** A message says how many members were left out, and `include_uncertain=true` lists them too. `used` is `no`, `possibly`, or `unknown` if codemap can't know it, as in [`unimported-exports`](./unimported-exports.md#how-sure-a-row-is). `why` has the reason:

- `possibly`, `enum_used_as_whole`: `Object.values(State)`, `State[key]`, `send(State)`, or a name that leads to it through a namespace.
- `possibly`, `import_leads_nowhere`: a file imports this name from a package or a file that codemap doesn't have.
- `unknown`, `in_file_with_imports_only`: a `.svelte` or `.astro` file, or a `.vue` file with a template in another language, imports the enum, and codemap reads only the imports there.
- `unknown`, `in_public_package`: a package that isn't private exports the enum, so other projects can read its members.

**What codemap can't see:** a member that is never written by name, because its number or text comes from an API, a file or a database. So look at `value` before you remove one. In an enum with numbers, removing a member also changes those after it.

Declaration files (`*.d.ts`) are left out.
