---
"@stainless-code/codemap": minor
---

**Six answers say more clearly what they are about, and what they don't know.**

- **`affected` says first what its list is.** "145 test files import `src/utils.ts`, directly or through other files. codemap doesn't know which of them run a certain function. `impact <function>` lists the callers of one." In the terminal the sentence goes to stderr, and stdout still has only the list. With a `test_glob` it also says which files are counted. With `--with-summary` it is the field `answer`, over HTTP the header `X-Codemap-Answer`.
- **`impact Cache.get` finds the method of one class.** Before, it said that no file defines it. `Cache#get` works too, and so do `show` and `explore`. `trace` takes such a name when nothing else has the name of the method. When the class doesn't have the member itself, the answer says so and names what the class extends.
- **`impact` says that codemap doesn't know whether a caller further up runs the function,** because it reads no conditions. The sentence is there only when the answer has callers of callers.
- **`find-symbol-references` is never empty without a word.** For a property that other files read: "Codemap can't tie any use to `size` of src/c.ts. 3 uses of the name `size` are on objects codemap doesn't know." It also says when a list with rows can miss uses of a member of a class.
- **`unimported-exports` names the exports that it leaves out** because the code hands on their whole module, when they are at most 10 or when you ask for one file. The new parameter `file_path` asks for one file. `exported-functions-without-callers` does and takes the same. For a file that isn't in the index both say so instead of only `[]`.
- **Paths in the parameters of a recipe may start with `./`:** `file_path=./src/used.ts` is `src/used.ts`.
- **What codemap writes into its state folder is no change of yours,** for `affected`, `changes`, `--changed-since` and gates, also when no `.gitignore` of the project names the folder. An edited config or recipe in there is one, now also in `changes`.
- **Over MCP and HTTP, `impact` takes `symbol` or `name` for `target`, and `show` takes `symbol` for `name`.** The error for any other unknown argument names the right ones in its first line, with the required ones marked.

What changes for scripts:

- Over MCP, the first content block of `affected` is the sentence, and the array is the second.
- The action of `affected` has the type `run-importing-tests` instead of `run-affected-tests`.
- `codemap affected` without `--json` printed "(no affected test files)" to stdout when there was none. Now stdout is empty then, and stderr says it.
