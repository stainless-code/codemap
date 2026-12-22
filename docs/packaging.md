# Packaging

How **@stainless-code/codemap** is built and published. **Doc index:** [README.md](./README.md). **Runtime comparison table:** [§ Node vs Bun](#node-vs-bun) — link from other docs; do not duplicate the table.

## Build & publish surface

- **`bun run build`** → **tsdown** (`tsdown.config.ts`) → **`dist/`** (main **`index.mjs`**, lazy CLI chunks from **`src/cli/main.ts`**, workers, shared chunks) + types. **`prepublishOnly`** runs **`check`** (build, format, lint, tests, typecheck, golden queries, agent-eval harness smoke).
- **`package.json`**: **`bin`** and **`exports`** → **`./dist/index.mjs`**; **`files`**: **`CHANGELOG.md`**, **`dist/`**, **`templates/`** — no `src/` on npm.

The `templates/` directory ships three subtrees — two parallel agent trees plus bundled recipes:

- **`templates/agents/`** — consumer-disk targets copied by `codemap agents init` (thin pointer files: ~18-line SKILL.md + ~25-line rule).
- **`templates/agent-content/`** — server-side source assembled live by `codemap skill` (topic index, per-topic, `--full`) / `codemap rule` / `codemap://skill...` / `codemap://rule` / `codemap://mcp-instructions`. Section files in `agent-content/skill/` concatenate in lexical order; each skill section file is one topic and declares `topic:` + `when:` frontmatter; `*.gen.md` files are replaced at fetch time by renderers in `src/application/agent-content.ts`. Root-level `mcp-instructions.md` feeds MCP initialize `instructions`. See [agents.md](./agents.md#section-assembler-and-genmd) for the split rationale.
- **`templates/recipes/`** — bundled SQL recipe `.sql` + `.md` pairs shipped in the npm package; project-local recipes in `<state-dir>/recipes/` also appear in `--recipes-json`.

## Consuming locally

Published tarballs match **`package.json` `files`**: **`CHANGELOG.md`**, **`dist/`**, **`templates/`** (no `src/`). **`bun run pack`**, then point the consumer at **`file:…/stainless-code-codemap-*.tgz`**, or use **`file:/path/to/repo`** after build, or **`bun link`**. If **`better-sqlite3`** fails in the consumer, **`npm rebuild better-sqlite3`** (native addon must match that Node).

**Engines** (`package.json`): **Node** `>=22.12.0` (matches **`better-sqlite3` 13** `engines.node` `>=22` and **`oxc-parser`**'s 22.12 floor). **Bun** `>=1.0.31`. **Native bindings:** `better-sqlite3`, `lightningcss`, `oxc-parser`, `oxc-resolver` (NAPI); **`tinyglobby`** and **`zod`** are JS-only. **`zod`** validates `<state-dir>/config.{ts,js,json}` at runtime (**`codemapUserConfigSchema`** in **`src/config.ts`**); see [architecture.md § User config](./architecture.md#user-config).

## Node vs Bun

Same schema and CLI; implementation differs by runtime. Details: [architecture.md § Runtime and database](./architecture.md#runtime-and-database).

| Concern       | Bun                               | Node                                          |
| ------------- | --------------------------------- | --------------------------------------------- |
| SQLite        | **`bun:sqlite`** (`sqlite-db.ts`) | **`better-sqlite3`**                          |
| Workers       | **`Worker`** → `parse-worker.ts`  | **`worker_threads`** → `parse-worker-node.ts` |
| Include globs | **`tinyglobby`** (`glob-sync.ts`) | **`tinyglobby`** (`glob-sync.ts`)             |
| JSON config   | **`Bun.file(…).json()`**          | **`readFile` + `JSON.parse`** (`config.ts`)   |

**`db.ts`** does not import **`bun:sqlite`**. Upstream API: [Bun SQLite](https://bun.com/docs/api/sqlite). No **`bun build --compile`** shipping — see [Bun executables](https://bun.sh/docs/bundler/executables).

**`runSql()`:** **`better-sqlite3`** is one statement per prepare; **`bun:sqlite`** accepts multiple. On Node only, **`runSql()`** splits on **`;`**. Do not put **`;`** inside **`--`** line comments in **`db.ts`** DDL.

## Releases

Releases use [**Changesets**](https://github.com/changesets/changesets). Repo config: [`.changeset/config.json`](../.changeset/config.json) (`$schema` targets **`@changesets/config`** — resolved version in **`bun.lock`**). Upstream CLI docs: [`.changeset/README.md`](../.changeset/README.md).

| Step | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | **`bun run changeset`** — add a changeset file under **`.changeset/`**, commit, open PR to **`main`**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 2    | **Merge** — on every push to **`main`**, [`.github/workflows/release.yml`](../.github/workflows/release.yml) runs [`changesets/action`](https://github.com/changesets/action) (v2): opens/updates the **Version packages** PR when pending changesets exist; **`version-script: bun run version`** runs **`changeset version`** then **`oxfmt`** on **`CHANGELOG.md`** so formatting matches **`bun run format:check`**; **`publish-script: bun run release`** runs **`changeset publish`**; **`create-github-releases: true`**.                                                                                                                                                                                                                                                                                                         |
| 3    | **Publishing** — publishes to npm via [trusted publishing](https://docs.npmjs.com/trusted-publishers) (GitHub OIDC; **no `NPM_TOKEN`**). Requires the workflow’s **`id-token: write`** permission, a **`release`** [environment](https://docs.github.com/en/actions/deployment/targeting-different-environments/using-environments-for-deployment), and an npm trusted-publisher binding for **`@stainless-code/codemap`** (workflow file + repo + environment). Sigstore provenance is auto-generated. A dedicated **Node 24** step puts npm ≥ 11 in `PATH` (setup-bun leaves npm 10.x, which can’t detect OIDC → `ENEEDAUTH`). If the Release job fails, read the step log — common causes are OIDC/trusted-publishing misconfig, registry/network errors, or a real publish failure — don’t assume the cause from the job name alone. |
| 4    | **Standalone archives** — only when step 3 published: [`standalone.yml`](../.github/workflows/standalone.yml) builds each archive of [`release/contract.json`](../release/contract.json) on its own platform with [`scripts/build-standalone.ts`](../scripts/build-standalone.ts) and smoke-tests it, without write access. The contract also names the runner of each platform. The upload job then runs `scripts/standalone/collect.sh`, which writes one `checksums.txt` and stops if an archive is missing or changed, and attaches everything to the GitHub release. If one of them fails, npm is already published: re-run the failed jobs. CI runs the same workflow: linux-x64 every time, all platforms when a standalone file or `bun.lock` changes.                                                                           |

**Before tagging / publishing:** run **`bun run check`** on the branch that will ship. Pending **`.changeset/*.md`** files are turned into **`CHANGELOG.md`** entries and a version bump by the **Version packages** PR (do not hand-edit **`package.json`** version for Changesets-driven releases). Merge that PR to **`main`** to run **`changeset publish`** via the workflow.

**Formatting:** **`@changesets/changelog-github`** output does not match **oxfmt**’s Markdown rules. The root **`version`** script in **`package.json`** runs **`changeset version`** then **`bun run format CHANGELOG.md`**. Use **`bun run version`** locally instead of **`changeset version`** alone so CI and your machine stay aligned.

## Related

- [architecture.md](./architecture.md) — schema, layering, API, user config.
- [agents.md](./agents.md) — **`templates/agents`**, **`codemap agents init`** (CLI flags and file behavior documented there), published **`files`** surface above.
- [benchmark.md](./benchmark.md) — external roots, **`CODEMAP_ROOT`**, benchmark script.
