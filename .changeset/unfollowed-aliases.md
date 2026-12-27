---
"@stainless-code/codemap": patch
---

**Lists of unused code say when an alias of the project can't be followed.** On a fresh clone of open-webui, `unimported-exports` listed 1,567 exports without a word, because SvelteKit had not written the `tsconfig` that explains `$lib/…`. With that file there are 212. Now `unimported-exports`, `exported-functions-without-callers` and a gate on them say:

```text
This list is unsafe: 5,005 imports through aliases can't be followed to the source, so code that only they use is listed as unused. Top: $lib/stores (383), … The tsconfig needs `.svelte-kit/tsconfig.json`, which doesn't exist. Installing the dependencies usually creates it. Then run `codemap --full`.
```

- It counts `$lib/…`, `~/…`, `@/…` and `#…`, and names that `paths` in a `tsconfig.json` declares, when a code file of the project has that path. A package that isn't installed is no alias. Neither are modules that a framework makes up, such as `$app/…` or `#imports`.
- **Aliases of Nuxt 4 work in `.vue` files.** Codemap now uses the `paths` of a referenced `tsconfig`, such as `.nuxt/tsconfig.app.json`, for every file that its `include` covers.
- **More entry files:** `middleware` and `proxy` of Next.js, and `src/hooks`, `src/hooks.server`, `src/hooks.client`, `src/params` and `src/params/` of SvelteKit.

After the update the next command builds the index again by itself.
