---
"@stainless-code/codemap": minor
---

**Codemap reads the imports of `.vue`, `.svelte`, `.astro` and `.mdx` files.** Code that only these files use no longer looks unused. In n8n, `unimported-exports` lists 6,965 exports instead of 8,072, and `exported-functions-without-callers` 368 functions instead of 833.

- `affected`, `impact` on a file, `importers-of-file`, `fan-in`, `circular-imports`, `package-usage`, boundaries and banned imports follow them like the imports of a `.ts` file: aliases, `tsconfig` paths, workspace packages, and an import that leads to such a file.
- It reads static imports, `export … from`, `import("./x")` and `<script src="./x.ts">` in every script part, in the frontmatter of Astro and between the text of MDX.
- **It reads nothing else there:** no components, no templates, no symbols, no calls. An import counts as a use. A name that only a template uses, for example a component that Nuxt imports by itself, is still not known.
- `codemap rename` and `migrate-deprecated` still don't edit these files and list the lines with the name. `rename` now lists `.astro` files too, and `migrate-deprecated` lists all four. `migrate-import-source` changes the source of an import there.
- The message "This list is unsafe: … aren't read" only comes when `include` in your config leaves these files out. **If you set `include`,** add `"**/*.{vue,svelte,astro,mdx}"`.
- Recipes of your own can ask the views `import_only_files` and `import_only_uses`. A recipe that takes a missing row in `references` for "unused" needs them.
- Gates can count more or fewer rows, because more files are in the index.

The next command builds the index again by itself.
