# LSP diagnostic-push server + VSCode extension — plan

> **Status:** open, nothing in the repository yet · **Effort:** XL · better after [#633](https://github.com/stainless-code/codemap/issues/633), but not blocked by it.
>
> **Motivator:** show recipe results to people in their editor. Squigglies for `untested-and-dead`, `unimported-exports`, `rule-violations`, `high-crap-score` and uses of `deprecated-symbols`; a hover with signature, doc comment, complexity and number of callers; code lenses; quick fixes from a recipe's `actions`.
>
> **Two parts that ship together:** the server `codemap-lsp` and the extension `codemap-vscode`. Without the extension there is no status bar and no tree view.
>
> **Roadmap:** [§ Core substrate & platform](../roadmap.md#core-substrate--platform)

---

## Pre-locked decisions

| #   | Decision                                                                                                                                                                                                                       | Source                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| L.1 | **Push diagnostics, don't answer navigation requests.** No `definition`, `references`, `documentSymbol`, `workspace/symbol` or type hovers: `tsserver` does those for JS/TS. Agents don't need them here either, they use MCP. | [Floors](../roadmap.md#floors-v1-product-shape) (no LSP engine) |
| L.2 | **Every diagnostic is a row of a recipe**, rendered by `--format lsp-diagnostic`; its code is the recipe id. Reviewer test: "is this finding queryable via `query --recipe X`?"                                                | [Moat A](../roadmap.md#moats-load-bearing)                      |
| L.3 | **The server uses the shipped engines** (query, show, impact, watcher) and extracts nothing itself.                                                                                                                            | [Moat B](../roadmap.md#moats-load-bearing)                      |
| L.4 | **TypeScript on Node/Bun**, not Rust, so that it can import the engines.                                                                                                                                                       | The repository is TypeScript                                    |
| L.5 | **Server and extension are one unit** (see above).                                                                                                                                                                             | Motivator                                                       |
| L.6 | **No JS execution at index time**; the server runs no code from the extension or from recipes.                                                                                                                                 | [Floors](../roadmap.md#floors-v1-product-shape)                 |
| L.7 | **Not blocked by #633.** `exported-functions-without-callers` and `unimported-exports` already mark entry files in `is_entry_file`, which the server can use for severity. #633 adds what those files reach.                   | [#633](https://github.com/stainless-code/codemap/issues/633)    |

## Protocol surface

- `initialize` (reads the settings from `initializationOptions`), `initialized`, `shutdown`
- `didOpen` / `didChange` / `didSave`, debounced
- `textDocument/diagnostic` (LSP 3.17 pull) and `publishDiagnostics` (push)
- `textDocument/hover`, `textDocument/codeLens`, `textDocument/codeAction`
- the custom notification `codemap/analysisComplete`, which feeds the extension's status bar and tree views

On a file change, the shipped watcher updates the index, then the server runs the recipes again and publishes. The extension connects over stdio, shows the number of issues, tree views and commands, and has settings per recipe.

## Open decisions

- **Q1 — Repository structure.** Flat or monorepo, see [below](#repo-structure-tradeoffs-canonical-home-for-the-monorepo-vs-flat-decision). Recommended: stay flat.
- **Q2 — Server library.** `vscode-languageserver` (recommended, best documented) or the lower-level `vscode-jsonrpc`.
- **Q3 — Transport.** Stdio (LSP convention, recommended) or IPC.
- **Q4 — Recipes in v1.** All five of the motivator, or fewer? `deprecated-symbols` lists uses with `places=true`.
- **Q5 — Severity.** For example `Error` for `rule-violations`, `Warning` for the dead-code recipes, `Information` for the others. Configurable per recipe?
- **Q6 — Hover.** On every symbol, or only where codemap knows more than the name?
- **Q7 — Code lenses.** Fan-in, complexity, coverage: which ones, and which are on by default?
- **Q8 — Payload of `codemap/analysisComplete`.** It must stay stable, because old extensions read it.
- **Q9 — Settings.** Recipes on/off, severity, and a git ref that limits diagnostics to changed files.
- **Q10 — Which codemap runs.** The project's own version has to win over a bundled or global one, and a mismatch needs a message. A version pin in `.codemap/version` already downloads the matching [standalone archive](../packaging.md#standalone-archives); the extension can use the same archives instead of a binary of its own.
- **Q11 — Publisher name** on the VSCode Marketplace. It can hardly be changed later.
- **Q12 — Open VSX** too? Cursor and VSCodium install from there.

## Slices

1. **One recipe.** `formatLspDiagnostic` next to `formatSarif` in [`output-formatters.ts`](../../src/application/output-formatters.ts), and a stdio server that pushes `untested-and-dead` for an open file. Try it with a VSCode `launch.json`; no extension yet.
2. **Extension MVP** with `vscode-languageclient`, started from VSCode's debugger.
3. **The other recipes** (Q4) and severity (Q5).
4. **Hover, code lenses, quick fixes** (Q6, Q7).
5. **Notification, status bar, tree views, commands** (Q8).
6. **Settings and choice of the binary** (Q9, Q10).
7. **Publishing**, see [below](#publishing).
8. **Docs and the served agent content**, per [`docs/README.md` Rule 10](../README.md).

**Tests:** unit tests per handler; an integration test that talks LSP to the server over stdio; from slice 2 on, `vscode-test` opens a fixture project and checks the squigglies. The fixture has a finding for each recipe.

## Repo-structure tradeoffs (canonical home for the monorepo-vs-flat decision)

The [roadmap](../roadmap.md#performance-and-structure-trigger-gated) links here.

**Today:** one published npm package at the root, with the command and the library API; `workspaces: [".", "apps/*"]` exists only for the private docs app.

| Option                                             | For                                                                                                                          | Against                                                                              |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **1: Stay flat**, add `lsp/` and `editors/vscode/` | No refactoring. The server imports from `src/application/`, and is a second `bin`. The extension has its own `package.json`. | CLI and server share one version. The engines have no package of their own.          |
| **2: Convert first**, in a pull request of its own | A version per package, a `codemap-core` package, room for community plugins.                                                 | Touches every import, test path, script and doc link, and changes nothing for users. |
| **3: Convert together with the server**            | One conversion, justified by the new packages.                                                                               | A big pull request that is hard to review.                                           |

**Recommended: option 1**, unless one of these triggers fires first. A monorepo pays off from about three or four published packages.

### When to revisit (triggers, not preferences)

1. Packages of our own, such as shared entry file rules, ship as separate npm packages.
2. Someone needs engines that the public API (`createCodemap`) doesn't offer.
3. A second product ships, for example a server that is released apart from the CLI.
4. One shared version for CLI and server gets in the way often.
5. The docs site imports codemap's source, for example for a live recipe runner.

Out of scope: monorepos in indexed projects (a [roadmap](../roadmap.md#performance-and-structure-trigger-gated) entry of its own), a package for `templates/agents/`, and a separate repository for the extension.

## Publishing

References: [VSCode](https://code.visualstudio.com/api/working-with-extensions/publishing-extension), [Open VSX](https://github.com/eclipse/openvsx/wiki/Publishing-Extensions).

- **Accounts, once:** an Azure DevOps organization, a Marketplace publisher (Q11), a token with the scope "Marketplace: Manage" for all organizations, and a namespace and token on Open VSX (Q12). The Azure token expires after a year at most.
- **`editors/vscode/` needs:** `package.json` (with `publisher`, `repository.directory`, `engines.vscode`, `activationEvents`, `contributes`), `README.md` (the Marketplace page), `LICENSE`, `CHANGELOG.md`, an icon of at least 128×128, and a `.vscodeignore`, or `node_modules` ships too.
- **Commands:** `vsce package`, look into the `.vsix`, then `vsce publish` and `ovsx publish *.vsix`. In CI from a tag such as `vscode-v0.1.0`, with `VSCE_PAT` and `OVSX_PAT` as secrets.
- **Version:** the same as the CLI, so that users have one number to think about. Without workspaces, a small script in the version step does that.
- **Can't be undone:** published extensions can only be hidden. Set `engines.vscode` no higher than needed. The first review takes a day or two.

## Risks

| Risk                                | Answer                                                                                                          |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Too big                             | Each slice can ship alone.                                                                                      |
| Extension and CLI drift apart       | Same version (see Publishing), and Q10.                                                                         |
| Wrong squigglies in framework files | Low severity where `is_entry_file` is 1, and every recipe can be switched off.                                  |
| Download size                       | A standalone archive brings its own Node and is about 50 MB packed. Prefer a codemap that is already installed. |
