# Open findings

What codemap gets wrong or doesn't know, as far as we know it. One list for all lanes, kept by "copies". It says what is so today and promises nothing.

An entry has to pass these questions, in this order:

1. **Is it really so?** Repeated with the program, not copied from a README.
2. **How often?** In how many of 63 open source projects there is code that leads to it. Whether anybody there has noticed, we don't know.
3. **Is it worth it?** What a user or an agent gets from a fix, whether it fits the tenets, and what it costs in code, time and speed.

Only what is above the line gets built, with a test. Order: wrong and stated as certain, then missing without a word, then missing and said, then slow.

## Above the line

| Finding                                                           | Smallest example                                           | What a user sees today                                                                 | Projects                                     | Next step                                          |
| ----------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------- |
| Nuxt gives names to all files without an import                   | `useCart()` of `app/composables/useCart.ts` in a component | `affected` and `impact` say that uses may be missing. The uses themselves aren't there | 5 with Nuxt, 3 of them with 1,297 such files | "components": the links, after the written imports |
| What a `.vue`, `.svelte` or `.astro` file defines and calls       | a function in `<script setup>`, `@click="save"`            | Said: "Functions are unknown in .vue files"                                            | 22, with 5,902 files                         | "components", in work                              |
| A method called on a value whose type the code doesn't write down | `const s = make(); s.run()`, with a `make` from a package  | Said: the place is named as one that may call it                                       | All                                          | Large. Nobody has it yet for TypeScript            |

## Below the line

| Finding                                                               | Projects                             | Why not                                                                                          |
| --------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `x[key]()` where neither is known                                     | 51, about 1,270 lines                | It can be any function, so a warning would stand in every answer. "Languages and limits" says it |
| `(await import(path)).api` hands on an object of an unknown file      | 13, 18 lines                         | Seen as soon as it has a name, and `impact` names the place for a function that is called there  |
| Exports that a `.wasm` file imports                                   | 9 with such files, 4 wrong rows in 1 | The names are in a binary file                                                                   |
| `jsr.json` names entry files                                          | 2, 1 wrong row                       | One row in all projects                                                                          |
| `packages/*/typedoc.mjs`, found by the name of the file               | 1 wrong row                          | A rule for one tool                                                                              |
| `down` of a migration                                                 | 2 wrong rows in 1                    | The file is known as loaded, only its second function isn't                                      |
| `compatRuntimePath('nitro-v2')`, a path that a function puts together | 1 wrong row                          | The code has to run to know it                                                                   |
| `server/mcp/` of `@nuxtjs/mcp-toolkit`                                | 8 wrong rows in 1                    | A folder of one module, and `entryFiles` can name it                                             |
| Lines that build an object with `width: …`                            | Not counted, nearly all              | Said, with the search that finds them                                                            |
| Uses of a private `#field`                                            | Not counted                          | Said, with the search. Only its own class can have one                                           |
| Python: `rename`, `apply` and `changes`                               | 2 with much Python                   | Said. "names" does Python                                                                        |

## Solved on 31 December 2026

| Finding                                                                                                                            | Projects                                         |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `#name` in `imports` led nowhere if it names a build or another package of the project                                             | 2, 315 imports                                   |
| `affected` and `impact` on a file that Nuxt offers said that nobody imports it, as if that were certain                            | 5                                                |
| `impact Shape.width` for a `type` said that no file defines it                                                                     | 55, 55,246 members                               |
| Several uncertain calls in one function counted as one place, with only the first line                                             | Not counted                                      |
| `handler: src/server.run` in a config didn't count as a use of `run`                                                               | 3 with such configs, 1 wrong row                 |
| A published package whose entry only its build writes began in `test/index.ts`, so its public exports were listed as unused (vant) | Being counted, 141 wrong rows in 1               |
| `class_name = "Room"` in a Wrangler config didn't count as a use of the class                                                      | About 42,000 such configs on GitHub, 1 wrong row |
| `import text from "./a.ts" with { type: "text" }`                                                                                  | 4, 59 imports, 1 wrong row                       |

A README or `lessons.md` still called these open, and they aren't: the setup file of a test runner in `affected`, `package.json` and lock files in `affected`, and a boundary whose pattern fits no file.
