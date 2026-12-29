---
"@stainless-code/codemap": minor
---

**`impact` follows `api.save()` to the function in the object.** With `export const api = { save() {} }`, a call in any file is now a direct caller of `save`, and the callers behind it are listed too. Before, `impact` only said that the place may call it. This also works for arrow functions, for `Object.freeze`, for objects inside the object, and through re-exports and `import * as`.

It stays "may call it" when code could replace the function: after `api.save = other`, `register(api)`, or `vi.spyOn(api, "save")` in any file, and when the object holds a spread or a value from elsewhere. `explore` shows the new callers. `trace` still doesn't follow such a call, but its note now points to `impact`.

`symbols` has a new column, `object_path` (`api.save`). The index is built again once after the update.
