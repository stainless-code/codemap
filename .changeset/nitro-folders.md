---
"@stainless-code/codemap": patch
---

**Files that Nitro loads by their folder are no longer listed as unused.** In a package with `nitro` or `nitropack`, or next to a `nitro.config.*` or a `vite.config.*` that calls `nitro()`, everything in `api/`, `routes/`, `middleware/`, `plugins/`, `tasks/` and `modules/` of the server folder counts as an entry file, and what these files import counts as reached. Before, `unreached-files` listed all of them, and a gate with the scope `introduced` reported each new API route.

The server folder is what `serverDir` or `srcDir` names in the `nitro.config.*`, or in `nitro({ … })` of a `vite.config.*`, and each folder in `scanDirs`. Without `serverDir` and `srcDir` it is `server/`, and for `nitropack` also the folder of the package. There `utils/` counts too, because version 2 imports from it by itself. In a Nuxt app, `middleware/`, `plugins/`, `tasks/`, `modules/` and `utils/` in `server/` count now, not only `api/` and `routes/`. The index is built again once after the update.
