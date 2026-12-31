# Open findings

What codemap gets wrong or doesn't know, as far as we know it. One list for all lanes, kept by "copies". It says what is so today and promises nothing.

An entry has to pass these questions, in this order:

1. **Is it really so?** Repeated with the program, not copied from a README.
2. **How often?** In how many of 63 open source projects there is code that leads to it. Whether anybody there has noticed, we don't know.
3. **Is it worth it?** What a user or an agent gets from a fix, whether it fits the tenets, and what it costs in code, time and speed.

Only what is above the line gets built, with a test. Order: wrong and stated as certain, then missing without a word, then missing and said, then slow.

## Above the line

| Finding                                                           | Smallest example                                          | What a user sees today                           | Projects             | Next step                               |
| ----------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------ | -------------------- | --------------------------------------- |
| What a `.vue`, `.svelte` or `.astro` file defines and calls       | a function in `<script setup>`, `@click="save"`           | Said: "Functions are unknown in .vue files"      | 22, with 5,902 files | "components", in work                   |
| A method called on a value whose type the code doesn't write down | `const s = make(); s.run()`, with a `make` from a package | Said: the place is named as one that may call it | All                  | Large. Nobody has it yet for TypeScript |

## How often a row with `no` is wrong

| When                          | Projects                                                    | Rows  | Wrong                    |
| ----------------------------- | ----------------------------------------------------------- | ----- | ------------------------ |
| 31 December 2026, `7fd82f76e` | 23, which most of the rules were made for                   | 1,319 | 25                       |
| 31 December 2026, `7af722f8c` | 10, drawn by `findings-draw.py`, which nobody had looked at | 1,007 | 145, of them 141 in vant |
| 31 December 2026, `4ca006af5` | the next 10 of the draw                                     | 484   | 15, in 4 projects        |

Each row was checked by a search through the project and not by codemap (`findings-read-rows.py`), and an agent read what that found. The fixes for vant came after the second round. The third had TrendRadar (19 rows), jasmine (0), tiptap (23, 3 wrong), ramda (0), mind-map (20), Prism (4), learn-harness-engineering (35), docmost (349, 4 wrong), lighthouse (20, 4 wrong) and refined-github (14, 4 wrong). In docmost, 159 rows lie in the server, which loads a submodule that nobody outside can clone. What that uses, nobody can tell from the clone, and they count as right here.

A new number needs the next ten of `findings-drawn-2026-12-31.txt`, and no rule may change between the draw and the reading.

In 20 of these projects, the lists `unimported-exports` and `exported-functions-without-callers` were compared for each function. Besides the 3 rows of tiptap, they differ in 29: an export that a barrel passes on to nobody is `possibly` used in the first list, because the barrel breaks without it, and has no caller in the second. Both are true.

## Python: the lists of unused code

Drawn by `findings-draw.py` from 409 projects with more than 3,000 stars that nobody here had used, the first five that somebody can install and the first five that are applications. Judged on 31 December 2026 over `7399942cd` with `findings-python.py`, which reads the code with Python's own `ast`, and every row with an objection by eye.

| Round                                               | `unimported-exports` | `exported-functions-without-callers` | `unreached-files` | `unused-imports` |
| --------------------------------------------------- | -------------------- | ------------------------------------ | ----------------- | ---------------- |
| 10 projects, `7399942cd`                            | 36 wrong of 222      | 22 of 133                            | 4 of 6            | 0 of 673 names   |
| The same 10 with the four causes fixed, `ab38819c1` | 5 of 188             | 2 of 115                             | 0 of 3            | 0 of 673         |
| The next five and five of the draw, `ab38819c1`     | 8 of 313             | 1 of 166                             | No row            | 0 of 228         |

In the third round, 8 of the 9 wrong rows are in jax. The first round had 33 and 21 here at first: three functions of netmiko that `getattr(network_utilities, name)` takes looked right to the reader. Codemap found them.

Why a row was wrong in the first round. All four are fixed, except for modules that code in a long text loads (7 rows in the second round):

| Cause                                                                                                              | Rows | Projects |
| ------------------------------------------------------------------------------------------------------------------ | ---- | -------- |
| A module that a text loads, `tools = load("core.tools")` or `__import__(name + ".core.tools", fromlist=["cut"])`   | 36   | 1        |
| A test of pytest in a file with another name, `_mesh_.py`, if another test imports something from that file        | 12   | 1        |
| `from utils.a import b` in `server/utils/c.py`, if `server` has no manifest: the folder of the program isn't tried | 12   | 3        |
| Code in a text that a program starts, `python -c "from shop.work import run"`                                      | 2    | 1        |

Why a row was wrong in the third round, all open:

| Cause                                                                                                                                                                                                                                     | Rows | Projects |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | -------- |
| A `setup.py` inside its own package, `jaxlib/setup.py` with `packages=['jaxlib']`: its public names count as private                                                                                                                      | 6    | 1        |
| A word with `app` in it after the name of a module, in a file that isn't Python, as `jax.…app…` in a notebook or `shop.a.wrapper` in a config: the whole package counts as an application that a server runs, and no name of it as public | 2    | 1        |
| A fixture of pytest with a second name, `live_service = tasks_live_service`, which a test gets by the name of a parameter                                                                                                                 | 1    | 1        |

What the lists don't show. Of the names that stand in one place of the whole project, without tests, decorators, bases and the public names of a package, about 250 aren't shown, and `unimported-exports` had 186 right rows in the first round:

| Codemap's reason                | Names | What it is                                                                                                                                       |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `possibly file_not_imported`    | 81    | Scripts that somebody starts. Nothing in them is taken by a name                                                                                 |
| `possibly named_in_text`        | 77    | 58 by one line in the settings of mypy, `"netmiko._telnetlib.telnetlib"`. Others by a word such as `'easing'` in another folder                  |
| `unknown called_from_outside`   | 49    | Settings of Sphinx, `docs/conf.py`. Right                                                                                                        |
| `unknown handed_on`             | 36    | Mostly `for mod in (app, tools)` in a test. A wrong one: `resource is not None`, and `monkeypatch.setattr(server.tools, "run", …)` with its name |
| In a file that is listed itself | 5     | Right                                                                                                                                            |

If the word stands elsewhere too, about 770 more plain names are open. In a sample of every ninth, most reasons were right: `register` that a loop calls on each module, `APP_NAME` of a module that a factory gets, two scripts with a `run`.

## Below the line

| Finding                                                               | Projects                                                   | Why not                                                                                                                              |
| --------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `x[key]()` where neither is known                                     | 51, about 1,270 lines                                      | It can be any function, so a warning would stand in every answer. "Languages and limits" says it                                     |
| `(await import(path)).api` hands on an object of an unknown file      | 13, 18 lines                                               | Seen as soon as it has a name, and `impact` names the place for a function that is called there                                      |
| Exports that a `.wasm` file imports                                   | 9 with such files, 4 wrong rows in 1                       | The names are in a binary file                                                                                                       |
| `require("./pr.js").blockAi(…)` in the script of a workflow           | 1, 4 wrong rows                                            | JavaScript in a text in YAML                                                                                                         |
| `const { rootHooks } = await import(path)`                            | 1 wrong row                                                | Only the member of such an object counts, `loaded.rootHooks`                                                                         |
| The exports of a bundle that another program takes                    | 1, 3 wrong rows, lighthouse                                | `entryFiles` can name it                                                                                                             |
| The folder `functions/` of Cloudflare Pages                           | 1, 2 wrong rows                                            | `entryFiles` can name it                                                                                                             |
| `.eloqnt/config.ts`, the config of a tool in a folder of its own      | 1 wrong row                                                | One tool                                                                                                                             |
| `jsr.json` names entry files                                          | 2, 1 wrong row                                             | One row in all projects                                                                                                              |
| `packages/*/typedoc.mjs`, found by the name of the file               | 1 wrong row                                                | A rule for one tool                                                                                                                  |
| `compatRuntimePath('nitro-v2')`, a path that a function puts together | 1 wrong row                                                | The code has to run to know it                                                                                                       |
| `server/mcp/` of `@nuxtjs/mcp-toolkit`                                | 8 wrong rows in 1                                          | A folder of one module, and `entryFiles` can name it                                                                                 |
| Lines that build an object with `width: …`                            | Not counted, nearly all                                    | Said, with the search that finds them                                                                                                |
| Uses of a private `#field`                                            | Not counted                                                | Said, with the search. Only its own class can have one                                                                               |
| `call_sources` keeps a row for a minified file that is gone           | 0, once in the random edits (`components 29886`, step 230) | The index never had the file, so an update doesn't see it go. No answer reads the row. At worst, an update looks at one file in vain |
| Python: `rename`, `apply` and `changes`                               | 2 with much Python                                         | Said. "names" does Python                                                                                                            |

## Solved on 31 December 2026

| Finding                                                                                                                                                   | Projects                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `#name` in `imports` led nowhere if it names a build or another package of the project                                                                    | 2, 315 imports                                                  |
| `affected` and `impact` on a file that Nuxt offers said that nobody imports it, as if that were certain                                                   | 5                                                               |
| `impact Shape.width` for a `type` said that no file defines it                                                                                            | 55, 55,246 members                                              |
| Several uncertain calls in one function counted as one place, with only the first line                                                                    | Not counted                                                     |
| `handler: src/server.run` in a config didn't count as a use of `run`                                                                                      | 3 with such configs, 1 wrong row                                |
| The entry of a published package was taken from its tests or a demo, so its public exports were listed as unused                                          | 3 of 73: vant (106 rows), preact (2), mobx (0)                  |
| The entry of a published package is unknown, and its files still said `no`                                                                                | 5 of 73: rushstack, lit, Ghost, alpine and vant, about 158 rows |
| The source of an entry lies in a part of the package, or beside a hand-written `index.d.ts`                                                               | 2 of 73: solid and preact, 98 rows                              |
| `down` of a migration, if a test imports `up` of the same file                                                                                            | 2 of 83, immich and docmost, 6 rows                             |
| Functions behind `export * as helpers from "./helpers"` in a published package: `unimported-exports` knew it, `exported-functions-without-callers` didn't | 1 of 83, tiptap, 3 rows                                         |
| Nothing said that codemap doesn't read a submodule, so what only that uses looks unused                                                                   | 1 of the last 10, docmost                                       |
| `class_name = "Room"` in a Wrangler config didn't count as a use of the class                                                                             | About 42,000 such configs on GitHub, 1 wrong row                |
| `import text from "./a.ts" with { type: "text" }`                                                                                                         | 4, 59 imports, 1 wrong row                                      |

A README or `lessons.md` still called these open, and they aren't: the setup file of a test runner in `affected`, `package.json` and lock files in `affected`, and a boundary whose pattern fits no file.
