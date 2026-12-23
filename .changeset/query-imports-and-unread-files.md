---
"@stainless-code/codemap": patch
---

An import with a query, such as `./icon.svg?raw` or `./worker?worker`, now leads to the file. `unimported-exports` and `untested-and-dead` say when the list is unsafe because the project has `.vue`, `.svelte`, `.astro` or `.mdx` files whose imports codemap does not read, and `instrumentation.ts` and `instrumentation-client.ts` of Next.js count as entry files.
