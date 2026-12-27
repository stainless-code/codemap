---
"@stainless-code/codemap": minor
---

**`impact` says where callers may be missing.** `terminated_by: "exhausted"` now means that no call was left out. When calls have the name of a function in the list and codemap can't tell what they call, the answer says `"callers_may_be_missing"`, and `possible_calls` names the places to read:

```text
# possible_calls
  src/services/project.service.ts:269 deleteProject: workflowService.delete() may call WorkflowService.delete
# calls of that name on an unknown object: WorkflowService.delete 100+
# nodes=225 max_depth=12 terminated_by=callers_may_be_missing
# Callers may be missing from this list. codemap can't tell what …
```

- The places are calls in files that import the function, its class or its file, code before tests, 30 at most. This covers every function of the walk, not only the target. In n8n, all 15 callers outside tests that `impact` missed for one method were among them.
- In JSON the text is `warning`, the first key of the answer. The terminal prints it last.
- `possible_calls` has a new shape, `{places, more_places?, steps, more_steps?}` instead of `{name, count}`.
- **`--in` (`in`) that matches no definition is an error** that names the files that do define the symbol. Before, the answer was an empty list. `skipped_scope` is gone. A plain file name such as `--in store.ts` works when one definition has it.
- A long walk is faster: 22 % fewer processor instructions for 12 levels of callers in n8n.
