---
"@stainless-code/codemap": patch
---

**Files that Nitro loads by their folder are no longer listed as unused.** Next to a `nitro.config.*`, or in a package that declares `nitro` or `nitropack`, everything in `api/`, `routes/`, `middleware/`, `plugins/`, `tasks/`, `modules/` and `utils/` inside of `server/` counts as an entry file, and what these files import counts as reached. Before, `unreached-files` listed all of them, and a gate with the scope `introduced` reported each new API route. In a Nuxt app all these folders count now, not only `api/` and `routes/`.

Codemap doesn't read the settings of Nitro. If your folder has another name, name it once in the Codemap config: `"entryFiles": ["backend/api/**", "backend/plugins/**"]`. The index is built again once after the update.
