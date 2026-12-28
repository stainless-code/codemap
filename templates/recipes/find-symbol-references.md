---
anchor: symbol
category: Symbol & reference lookup
identity:
  - file_path
  - kind
  - is_write
  - scope_kind
  - scope_owner
params:
  - name: name
    type: string
    required: true
    description: Symbol name to find references for (`extractFileData`, `useState`, `MyComponent`).
  - name: file_path
    type: string
    required: true
    description: Project-relative file path of the symbol DEFINITION (`src/parser.ts`, `src/components/Button.tsx`).
  - name: path_prefix
    type: string
    required: false
    default: ""
    description: Only uses in files with this path prefix, for example a folder such as apps/web/ (default ""; a literal prefix, not a LIKE pattern)
  - name: row_limit
    type: number
    required: false
    default: 200
    no_limit: -1
    description: Maximum rows to return (default 200; -1 for all)
actions:
  - type: navigate-to-reference
    description: "A use that leads to the symbol `name` defined in `file_path`. Uses of another thing with the same name are left out. `codemap show` prints the definition."
  - type: apply-rename-preview
    description: "App-wide rename diff — uses query param `name` as `old`; replace NEW with the new identifier before apply."
    command: codemap apply rename-preview --params old={{name}},new=NEW,define_in={{file_path}} --dry-run
---

References bound to a specific definition when distinguishing uses from same-name shadows.

Every reference that resolves to a specific symbol — name + definition file. Unlike `find-references` (which is name-keyed), this is **bindings-precise**: same-name shadows and different-source imports are filtered out. For a member of a class or interface it lists the calls whose class is known from the code (`this.save()`, `store.save()` with `store: Store` or `store: Pick<Store, "save">`); other calls and uses without a call (`this.count + 1`) are not tied to it. `codemap impact save --in <file>` names the other calls that may lead there. For a `#private` member, `scope_kind` and `scope_owner` name the calling function, not a callback inside it.

```bash
codemap query --recipe find-symbol-references \
  --params name=extractFileData,file_path=src/parser.ts
```

A message says why a list is empty, for example how many uses of a property are on objects whose class Codemap doesn't know. For a member of a class it also says so when the list has rows but can miss uses.

If the list is cut at `row_limit`, a message names the total. `path_prefix=src/api/` lists the uses in one folder.

Workflow for app-wide rename:

1. `codemap show Foo` → pick the definition file.
2. `find-symbol-references --params name=Foo,file_path=<that file>` → every use to rewrite.
3. Combine `(file_path, line_start, column_start, column_end)` from both into TextEdit coordinates.

Limitations:

- Refs to external modules (`react`, `lodash`, etc.) have `resolved_symbol_id=NULL` — their definitions aren't indexed. Use `find-references` for those.
- Targeted reindex skips bindings refresh. Run `codemap --full` after editing source if you need fresh bindings.

Re-export chains (`export { foo } from './bar'`) ARE walked — refs through a barrel file resolve to the original symbol, bounded at 10 hops to break circulars.
