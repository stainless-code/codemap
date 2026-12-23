---
"@stainless-code/codemap": patch
---

Every call now has its own row in `calls`; before, repeated calls of one name in one function gave one row. Calls on the result of a call are recorded too, as in `get().then` or `expect().toBe`. So `find-call-sites` lists every place, and a `banned-call` rule reports every call: rules and gates can report more than before. `find-call-sites` also matches the last part of a name (`save` finds `this.save()`) and returns `callee_name`. Queries of your own that count rows of `calls` now count calls, not callers.
