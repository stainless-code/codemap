---
"@stainless-code/codemap": minor
---

`codemap changes` shows the methods of a class that is new or gone. Before, only the class had a line, so the most complex new code of a change could stay invisible:

```md
- `ChatService` class `server/chat/ChatService.ts:34`, lines 541, used in 3 test files; 15 methods, the most complex:
  - `ChatService.handleLinksShared` method `server/chat/ChatService.ts:163`, lines 79 (94.8%), cognitive complexity 17 (98.6%)
```

- The class and its methods are one entry of the list and take one place of `--limit`. Markdown shows the three most complex methods. JSON has all of them in `methods`, with the same facts as other declarations. `methods` in `removed_without_use_outside` has their names.
- `declarations` and `left_out` count these methods too, so their numbers are higher than before.
- A class with methods that got another name is `changed` with `renamed_from`, when at least half of its lines are the same, ten or more. Before, it was removed and added. Its methods are compared with those of the old class.
- A gone class is in the list, not in `removed_without_use_outside`, when a file outside the change called one of its methods.
- The short lines of added declarations show the cognitive complexity.
