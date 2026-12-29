# Packs — plan

> **Status:** proposed · **Effort:** M · **Waits for:** the second language, or the first framework that people ask for
>
> **Motivator:** a framework has its own entry files, patterns and checks. Today every project writes them again. A pack is a folder of text that passes them on.
>
> **Roadmap:** [§ Core substrate & platform](../roadmap.md#core-substrate--platform)

---

## What it looks like

```bash
codemap add django
```

The command copies text files into `.codemap/packs/django/`. They are committed, so a pull request shows each line, and a colleague or CI needs no second installation.

| In a pack                                   | Exists today as                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------- |
| Recipes, `.sql` and `.md`                   | [recipes of a project](../../apps/docs/content/reference/own-recipes.mdx) |
| Gates                                       | [gates](../../apps/docs/content/guides/gates.mdx)                         |
| Entry files and patterns for generated code | `entryFiles` in the config                                                |
| Patterns of a framework, such as its routes | nothing yet, see [framework routes](./framework-route-extraction.md)      |

## Decisions

| #   | Decision                                                                                      | Why                                                                                                     |
| --- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| P.1 | **Text only.** No JavaScript, no WASM, no native code.                                        | [Floors](../roadmap.md#floors-v1-product-shape): nothing foreign runs while indexing.                   |
| P.2 | **Languages are not packs.** They are built in.                                               | They need native code. See [C.7](./rust-core.md#decisions).                                             |
| P.3 | **The files are in the repository,** with the version they came from.                         | The same commit gives the same answers, and a review sees what changed.                                 |
| P.4 | **Nothing is downloaded by itself.** Codemap may name a pack that fits, and says the command. | An agent can then run it, and a person sees it in the diff. The network is used only when someone asks. |
| P.5 | **A project's own rule wins** over the rule of a pack with the same name.                     | Limits are [yours](../../apps/docs/content/concepts/tenets.mdx).                                        |

## Slices

1. **A pack from a folder:** `codemap add ./path`, with recipes and entry files. No network.
2. **Packs that ship with codemap,** by name. Still no network.
3. **Packs from npm,** pinned to a version. The page [Does my code leave my machine?](../../apps/docs/content/start/your-code.mdx) names the new use of the network.

## Open questions

1. Does the update of a pack keep local edits, or refuse when there are any?
2. A recipe reads the whole index. Does its text need a review by us before slice 3?
