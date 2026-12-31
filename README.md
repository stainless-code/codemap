# Codemap

**What breaks if I change this function?** Codemap lists who calls it, with file and line, and which tests to run. Ask it yourself, or let your coding agent ask.

```bash
npx @stainless-code/codemap impact bumpVersion --direction up --depth 1
```

```text
`bumpVersion` has 8 direct callers (12 calls) in 4 files.

Direct callers:
packages/element/src/duplicate.ts
  117 duplicateElement: bumpVersion(copy);
  545 reconcileDuplicatedElements: bumpVersion(duplicate);
…
```

This is from [excalidraw](https://github.com/excalidraw/excalidraw), shortened. Codemap also says when it knows that a caller may be missing, and where to look.

**Docs:** [stainless-code.com/codemap](https://stainless-code.com/codemap)

## What you can ask

| Question                                                                                                  | Command                                                    |
| --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| [Who uses this, and what breaks if I change it?](https://stainless-code.com/codemap/guides/who-uses-this) | `codemap impact <name>`                                    |
| [Which tests do I run for my change?](https://stainless-code.com/codemap/guides/tests-to-run)             | `codemap affected --changed-since main`                    |
| [What did this branch change, and who uses that?](https://stainless-code.com/codemap/guides/changes)      | `codemap changes --base main`                              |
| [Which function shows this error message?](https://stainless-code.com/codemap/guides/search)              | `codemap search 'Failed to fetch'`                         |
| [Which exports does nobody import?](https://stainless-code.com/codemap/guides/unused-code)                | `codemap query --recipe unimported-exports`                |
| [Which files import each other?](https://stainless-code.com/codemap/guides/import-cycles)                 | `codemap query --recipe circular-imports`                  |
| [Where is code copied?](https://stainless-code.com/codemap/guides/copied-code)                            | `codemap query --recipe duplicates`                        |
| [Which complex files change often?](https://stainless-code.com/codemap/guides/coverage-churn)             | `codemap query --recipe churn-complexity`                  |
| [Can I rename this everywhere?](https://stainless-code.com/codemap/guides/rename)                         | `codemap rename <old> <new> --dry-run`                     |
| [Can I move this file?](https://stainless-code.com/codemap/guides/move)                                   | `codemap move <path> <new path> --dry-run`                 |
| [Can I change this import everywhere?](https://stainless-code.com/codemap/guides/change-code)             | `codemap apply migrate-import-source --dry-run --params …` |

There are more ready-made questions in the [recipe catalog](https://stainless-code.com/codemap/recipes). If yours isn't there, ask it in [SQL](https://stainless-code.com/codemap/concepts/schema-overview): what Codemap reads goes into a SQLite file in your project, `.codemap/index.db`.

## Install

```bash
npm i -D @stainless-code/codemap              # in one project, then: npx codemap
npm i -g @stainless-code/codemap              # on your machine, needs Node 22.14 or newer
brew install stainless-code/tap/codemap       # macOS and Linux
curl -fsSL https://stainless-code.com/codemap/install.sh | sh    # macOS and Linux, brings its own Node
```

On Windows, without Node:

```powershell
irm https://stainless-code.com/codemap/install.ps1 | iex
```

The npm package `codemap` without the `@stainless-code` prefix is another project. Bun, proxies, pinned versions and how to remove it: [Install, pin, remove](https://stainless-code.com/codemap/reference/install).

## For your coding agent

```bash
codemap agents install --detect --mcp
```

This sets up the agents that your project already uses, such as Claude Code, Cursor, Copilot or Gemini, with a small skill and an MCP server. They can then ask the same questions. [What it writes](https://stainless-code.com/codemap/agents).

## On every pull request

The GitHub Action writes one comment: what changed, who uses it, and which tests reach it.

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
- uses: stainless-code/codemap@v0
```

It can also fail a pull request on [limits that you set](https://stainless-code.com/codemap/guides/gates), such as a new import cycle. [The whole workflow file](https://stainless-code.com/codemap/guides/github-action).

## What it reads

Today: TypeScript, JavaScript, Vue, Python, Go and CSS. In Svelte, Astro and MDX files it reads the imports. In other files, such as Java or SCSS, `codemap search` finds a text. [Languages and limits](https://stainless-code.com/codemap/start/languages-and-limits).

Codemap uploads no code and no usage data. [What uses the network](https://stainless-code.com/codemap/start/your-code).

## From your own code

```ts
import { createCodemap } from "@stainless-code/codemap";

const codemap = await createCodemap({ root: "/path/to/project" });
const { rows } = await codemap.queryAsync("SELECT name FROM symbols LIMIT 5");
```

[The library](https://stainless-code.com/codemap/reference/api).

## Development

How to build and test Codemap: [CONTRIBUTING.md](.github/CONTRIBUTING.md). Notes for maintainers: [docs/README.md](docs/README.md).

## License

MIT, see [LICENSE](LICENSE).
