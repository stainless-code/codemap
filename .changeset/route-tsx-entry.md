---
"@stainless-code/codemap": patch
---

**`route.tsx` and `route.jsx` below an `app/` folder count as entry files,** as `route.ts` and `route.js` already did. Next.js loads all four. `unimported-exports` and `exported-functions-without-callers` now mark the exports of such a file, for example an `ImageResponse` route, with `is_entry_file` = 1 and list them last.

The next command builds the index again by itself.
