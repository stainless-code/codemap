---
"@stainless-code/codemap": patch
---

SARIF output writes file paths as valid URIs, so findings in files such as `app/[slug]/page.tsx` pass a schema check. `codemap pr-comment` still shows the plain path.
