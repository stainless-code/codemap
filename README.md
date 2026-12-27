# Codemap

**Who uses this? What breaks if I change it?** Codemap indexes your code and lists the functions, files and tests that a change can affect. For developers, and for coding agents such as Claude Code and Cursor.

Today: TypeScript, JavaScript and CSS. In Vue, Svelte, Astro and MDX files it reads the imports, and it finds a text in every file.

- **Answers from the structure** of your code, and says when it knows that a caller may be missing.
- **Also** finds a text: `codemap search 'Cannot read'` shows every line with it, and the function it is in.

Codemap measures, you decide: the [tenets](https://stainless-code.com/codemap/concepts/tenets) say what it does and doesn't do, with an example for each.

**Docs:** [https://stainless-code.com/codemap](https://stainless-code.com/codemap)

---

## What you get

Structural questions answered with **one query** — symbol definitions, import direction, components, CSS tokens, `@deprecated` symbols, and more. Named patterns ship as recipes (`codemap query --recipe …`); full catalog and schema live in the docs.

---

## Install

With npm or Bun — the installed `codemap` command runs on Node **`>=22.14.0`**. With only Bun (**`>=1.0.31`**), run `bunx @stainless-code/codemap` instead:

```bash
npm install -g @stainless-code/codemap
# or: bun add -g @stainless-code/codemap
```

With Homebrew on macOS or Linux — the formula installs Node as a dependency:

```bash
brew install stainless-code/tap/codemap
```

Or with the standalone installer — no Node or Bun needed. On macOS (Apple silicon and Intel) and Linux (x64 and arm64, glibc):

```bash
curl -fsSL https://stainless-code.com/codemap/install.sh | sh
```

On Windows x64 (ARM64 runs the x64 build through emulation):

```powershell
irm https://stainless-code.com/codemap/install.ps1 | iex
```

`install.sh` needs curl, tar, find, cmp, and `sha256sum` or `shasum`; `install.ps1` needs Windows PowerShell 5.1 or PowerShell 7.

Pin a version with `CODEMAP_VERSION=0.12.0` on `sh`, after the pipe (`curl -fsSL https://stainless-code.com/codemap/install.sh | CODEMAP_VERSION=0.12.0 sh`; in PowerShell: `$env:CODEMAP_VERSION = '0.12.0'` first). Choose the install folder with `CODEMAP_INSTALL` (default `~/.codemap-cli`, or `%LOCALAPPDATA%\codemap-cli` on Windows). Uninstall with `curl -fsSL https://stainless-code.com/codemap/install.sh | sh -s -- --uninstall`; for a custom folder, name it again: `curl -fsSL https://stainless-code.com/codemap/install.sh | CODEMAP_INSTALL=/your/folder sh -s -- --uninstall`. In PowerShell, uninstall with the script's `-Uninstall` switch, which leaves nothing set in your session: `& ([scriptblock]::Create((irm https://stainless-code.com/codemap/install.ps1))) -Uninstall`. If the docs site is down, both installers are also release assets: `https://github.com/stainless-code/codemap/releases/latest/download/install.sh` and `install.ps1`.

Or try it on any project without installing or writing anything:

```bash
npx @stainless-code/codemap query --ephemeral --recipe find-references --params name=foo
```

The npm package `codemap` and the Homebrew formula `codemap` without the `stainless-code` prefix are other projects.

**Engines:** Node **`>=22.14.0`** and/or Bun **`>=1.0.31`**. The Homebrew formula installs Node as a dependency.

---

## CLI

```bash
codemap                                                      # incremental index
codemap query --json --recipe find-references --params name=foo
codemap query --json "SELECT name, file_path FROM symbols WHERE name = 'foo'"
codemap query --json --ephemeral "SELECT COUNT(*) FROM symbols"  # in-memory, writes nothing
codemap gate --init                                          # show gates to start with, --write adds them
codemap gate --base origin/main --json                       # evaluate the gates for your branch
codemap show foo
codemap agents install --detect --mcp                        # a skill and an MCP entry for your coding agents
```

Full command reference, recipes, MCP/HTTP, config, and the GitHub Action: **[docs site](https://stainless-code.com/codemap)**.

---

## Programmatic API (ESM)

```ts
// On-disk index: reads and writes <project>/.codemap/index.db
import { createCodemap } from "@stainless-code/codemap";

const cm = await createCodemap({ root: "/path/to/repo" });
await cm.index({ mode: "incremental" });
const rows = cm.query("SELECT name FROM symbols LIMIT 5");
```

```ts
// Ephemeral: answer from an in-memory index, writing nothing under .codemap/.
// The mode is process-wide, so keep it in its own script — one process cannot
// hold both an on-disk and an in-memory handle.
import { createCodemap } from "@stainless-code/codemap";

const scratch = await createCodemap({ root: "/path/to/repo", ephemeral: true });
const count = (await scratch.queryAsync("SELECT COUNT(*) AS n FROM symbols"))
  .rows;
```

API reference: [https://stainless-code.com/codemap/reference/api](https://stainless-code.com/codemap/reference/api).

---

## Development

Contributor workflow, checks, and conventions: [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md).

```bash
bun install
bun run check
```

Maintainer hub: [docs/README.md](docs/README.md).

---

## License

MIT — see [LICENSE](LICENSE).
