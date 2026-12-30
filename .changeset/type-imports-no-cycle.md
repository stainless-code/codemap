---
"@stainless-code/codemap": patch
---

**An import that brings only types no longer makes an import cycle, also without the word `type`.** With `import { Shape } from "./shape"`, where `Shape` is an interface or a type alias, TypeScript drops the import, so the two files don't load each other. `circular-imports`, the gate "New import cycles" and `codemap changes` counted it before. In NestJS, 11 cycles with 80 files are left of 16 with 131.

A class, an enum, a default import, `import * as`, `export *` and a name that codemap can't find count as before, and so does every import in a JavaScript file. With `verbatimModuleSyntax` in the tsconfig, only the word `type` decides, because TypeScript then keeps the import.

The index is built again once after the update.
