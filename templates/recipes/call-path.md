---
anchor: global
category: Graphs & types
identity:
  - file_path
  - caller_name
  - callee_name
  - via
params:
  - name: from
    type: string
    required: true
    description: Start symbol name (matches `calls.caller_name` / `calls.callee_name`).
  - name: to
    type: string
    required: true
    description: End symbol name.
  - name: max_depth
    type: number
    required: false
    default: 10
    description: Maximum call hops to explore (cycle-safe).
  - name: via
    type: string
    required: false
    default: calls
    description: Edge backend — `calls` (default), `dependencies`, or `all`.
actions:
  - type: trace-call-path
    description: "Ordered hop rows — read a caller with `codemap show <caller_name> --in <file_path> --source`."
---

Shortest call or import hop sequence when tracing how two symbols connect.

Shortest path between two symbols via a cycle-safe recursive walk on `calls`, with optional file-import fallback. Functions that share a name stay separate, in several files and within one: a hop goes on from the definition the call reaches. When several files define the name, an unresolved call reaches the definition in its own file, unless it is an import codemap can't follow. Such an import is matched by the name as written, so a renamed one (`import { wrap as w }`) is not followed. A name imported from a library never leads to a function of the project with that name. A call on an object leads to the method when the code names the class or interface: `this.save()`, `store.save()` with `const store = new Store()` or `store: Store`. A call on an interface or a base class ends at its member and doesn't enter the methods that implement or override it; `codemap impact <to> --direction up` does, and marks those callers. A method of a plain object is reached from the function that creates the object (`via = 'creates'`), because calls on it can't be tied to it. When several paths are equally short, the first one by symbol or file name is returned, so repeated runs give the same answer.

**`via` modes:**

- **`calls`** (default) — symbol-level edges only. Each row is a call with its source line, or the line where `caller_name` creates the method `callee_name` (`via = 'creates'`).
- **`dependencies`** — file-level import path between files that define `from` and `to`. Rows use **file paths** as `caller_name` / `callee_name` and have no `line_start` (null). Returns `[]` when both symbols live in the same file (no import hop).
- **`all`** — call path when one exists; otherwise the shortest file-import path. Never mixes backends in one result.

Empty `[]` means no path within `max_depth`, unknown symbol names, or `from = to` with no self-call edge.

```bash
codemap query --recipe call-path --params from=createClient,to=handshake
codemap query --recipe call-path --params from=run,to=handshake,via=all
codemap query --recipe call-path --params from=run,to=handshake,via=dependencies
```

Returns one row per hop: `file_path`, `caller_name`, `callee_name`, `line_start`, `hop`, `via` (`calls` | `creates` | `dependencies`).
