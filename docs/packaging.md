# Packaging

How **@stainless-code/codemap** is built and published. **Doc index:** [README.md](./README.md). **Runtime comparison table:** [§ Node vs Bun](#node-vs-bun) — link from other docs; do not duplicate the table.

## Build & publish surface

- **`bun run build`** → **tsdown** (`tsdown.config.ts`) → **`dist/`** (main **`index.mjs`**, lazy CLI chunks from **`src/cli/main.ts`**, workers, shared chunks) + types. **`prepublishOnly`** runs **`check`** (build, format, lint, tests, typecheck, golden queries, agent-eval harness smoke); the release workflow runs it as its own step before, because `changeset publish` hides the output.
- **`package.json`**: **`bin`** → **`./dist/index.mjs`**, the command; **`exports`** → **`./dist/library.mjs`**, the API; **`files`**: **`CHANGELOG.md`**, **`dist/`**, **`templates/`** — no `src/` on npm.

The `templates/` directory holds the texts for agents and the bundled recipes:

- **`templates/starter-skill.md`**: the one small file that `codemap agents install` writes into a project.
- **`templates/agent-content/`** — server-side source assembled live by `codemap skill` (topic index, per-topic, `--full`) / `codemap rule` / `codemap://skill...` / `codemap://rule` / `codemap://mcp-instructions`. Section files in `agent-content/skill/` concatenate in lexical order; each skill section file is one topic and declares `topic:` + `when:` frontmatter; `*.gen.md` files are replaced at fetch time by renderers in `src/application/agent-content.ts`. Root-level `mcp-instructions.md` feeds MCP initialize `instructions`. See [agents.md](./agents.md#section-assembler-and-genmd) for how it is put together.
- **`templates/recipes/`** — bundled SQL recipe `.sql` + `.md` pairs shipped in the npm package; project-local recipes in `<state-dir>/recipes/` also appear in `recipes --json`.

## Consuming locally

Published tarballs match **`package.json` `files`**: **`CHANGELOG.md`**, **`dist/`**, **`templates/`** (no `src/`). **`bun run pack`**, then point the consumer at **`file:…/stainless-code-codemap-*.tgz`**, or use **`file:/path/to/repo`** after build, or **`bun link`**. If **`better-sqlite3`** fails in the consumer, **`npm rebuild better-sqlite3`** (native addon must match that Node).

**Engines** (`package.json`): **Node** `>=22.14.0` (**`better-sqlite3` 13** segfaults on Node 22.12/22.13, so codemap needs 22.14+ even though **`oxc-parser`**'s floor is 22.12). **Bun** `>=1.0.31`. **Native bindings:** `better-sqlite3`, `lightningcss`, `oxc-parser`, `oxc-resolver` (NAPI); **`tinyglobby`** and **`zod`** are JS-only. **`zod`** validates `<state-dir>/config.{ts,js,json}` at runtime (**`codemapUserConfigSchema`** in **`src/config-schema.ts`**); see [architecture.md § User config](./architecture.md#user-config).

## Node vs Bun

Same schema and CLI; implementation differs by runtime. Details: [architecture.md § Runtime and database](./architecture.md#runtime-and-database).

| Concern       | Bun                               | Node                                          |
| ------------- | --------------------------------- | --------------------------------------------- |
| SQLite        | **`bun:sqlite`** (`sqlite-db.ts`) | **`better-sqlite3`**                          |
| Workers       | **`Worker`** → `parse-worker.ts`  | **`worker_threads`** → `parse-worker-node.ts` |
| Include globs | **`tinyglobby`** (`glob-sync.ts`) | **`tinyglobby`** (`glob-sync.ts`)             |

**`db.ts`** does not import **`bun:sqlite`**. Upstream API: [Bun SQLite](https://bun.com/docs/api/sqlite). No **`bun build --compile`** shipping — see [§ Standalone archives](#standalone-archives).

**`runSql()`:** **`better-sqlite3`** is one statement per prepare; **`bun:sqlite`** accepts multiple. On Node only, **`runSql()`** splits on **`;`**. Do not put **`;`** inside **`--`** line comments in **`db.ts`** DDL.

## Standalone archives

For machines without Node or Bun, every release since 0.12 has an archive per platform with its own Node. It is an extra way to install, npm stays the main one. [`release/contract.json`](../release/contract.json) is the source of truth for platforms, file names, members and the release tag. A [version pin](https://stainless-code.com/codemap/reference/install#pin-a-version) downloads the same archives.

**Layout:** `codemap` (a `/bin/sh` launcher), `LICENSE`, `README.md` and `lib/` with the official Node, `dist/`, `templates/` and the production `node_modules` of that platform. The launcher finds `lib/` next to its real path: keep them together, a symlink to `codemap` is fine. On Windows the launcher is `codemap.cmd`, which doesn't follow symlinks, so its folder belongs on `PATH`. The version of Node and its checksums are pinned in [`scripts/build-standalone.ts`](../scripts/build-standalone.ts).

**Why Node and not `bun build --compile`:** Node runs the npm build unchanged, with the same SQLite. The Bun build needed rewritten sources of `lightningcss` and `oxc-parser`. Without them it did not start, or it gave a parse error for every TypeScript file. It was not smaller either: 74 MB packed on Apple Silicon, against 61 MB (now about 50 MB).

**Installers:** [`scripts/install.sh`](../scripts/install.sh) and [`scripts/install.ps1`](../scripts/install.ps1). What must stay true:

- Nothing is unpacked before its SHA-256 matches `checksums.txt`, and only the members named in the contract are accepted.
- The new version goes into its own folder and must report the right version. The switch to it is the last step, so a failed update keeps the old version working.
- `--uninstall` removes only what the installer made.
- They send no telemetry.

There is no archive for musl Linux, because the official Node needs glibc. There is no `apt` package and no automatic update.

**Try it locally:** `bun scripts/build-standalone.ts <out-dir>`, then `scripts/standalone/smoke.sh <archive>` (`smoke.ps1` on Windows). Test Linux x64 on an x64 machine: under `qemu`, Node aborts after indexing with workers, with or without the archive.

## The Rust version

> **Not published yet.** This is how the [Rust version](./plans/rust.md) will reach people. Until the switch, everything above and below stays as it is, and the two don't touch each other.

[`npm/platforms.json`](../npm/platforms.json) is the one list of platforms: what Rust and npm call each, on which machine it is built, how it is started for a test, and which one becomes an archive. Packages, archives, the formula and the matrix of the workflow come from it. A new platform is one entry there.

| Way           | What people get                                                                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| npm           | `@stainless-code/codemap` holds only a launcher. The program is in a package per platform, such as `@stainless-code/codemap-linux-x64-musl`, and the package manager installs the one that fits. |
| Archives      | The names and members of today, so today's installers take them. `codemap` is the program itself, and `lib/` has only the licences. On Windows `codemap.cmd` starts `lib/codemap.exe`.           |
| Homebrew      | The archive instead of the npm package, and no Node.                                                                                                                                             |
| GitHub Action | Nothing changes: it goes through npm.                                                                                                                                                            |

**The types.** The package has no code for scripts except `defineConfig`. It brings the types of every answer in JSON and of the settings, and the JSON schemas `@stainless-code/codemap/answers.schema.json` and `config.schema.json`. All of them come from the Rust program: [`codemap_types`](../rust/crates/codemap_types/README.md).

**The launcher** ([`codemap.js`](../npm/codemap/bin/codemap.js)) gives its process to the program, so Node doesn't stay in between. Windows, Bun and Node before 22.15 can't do that. There it waits, and passes signals and the exit code on. There is no install script, because pnpm and Bun don't run them without being asked. If the program is missing, the launcher says why: left out with `--omit=optional`, not in the registry yet, installed for another machine or under Rosetta, no glibc, or a platform that we don't build. It also says when the program isn't allowed to run.

**Linux.** The programs for glibc need 2.17 or newer, on RISC-V 2.27 and on PowerPC 2.32, because Zig builds with the newer `long double` there. Those for musl need nothing from the system, so they also run where there is glibc. That is why the archives hold them: one file for Debian, Alpine and NixOS.

**The release profile** stays as it is: nothing that we tried was faster. Measured on 30 December 2026 with a first index of cal.com, macOS arm64, median of three. The machine was busy, so these are processor cycles, and a few percent are noise:

| Change                          | Program | Cycles                          |
| ------------------------------- | ------- | ------------------------------- |
| As it is                        | 10.3 MB | 21.2 billion                    |
| `lto = "thin"`                  | 11.0 MB | 5 % more                        |
| `codegen-units = 16`            | 10.7 MB | 6 % more                        |
| No LTO, `codegen-units = 16`    | 12.8 MB | 8 % more                        |
| `opt-level = 2`                 | 9.9 MB  | 9 % more                        |
| `opt-level = "s"`               | 7.9 MB  | 5 % more                        |
| `strip = "none"`                | 12.3 MB | not measured                    |
| With mimalloc, not in a profile | 10.5 MB | 11 % more, and 12 % more memory |

The table is from the day when the program could only index. With the answers and the servers of the second wave it has 18.4 MB, 8.3 MB packed. No single library is behind that.

**Try it locally.** Zig and `cargo-zigbuild` build for Linux and FreeBSD on any machine:

```bash
npm/build.sh aarch64-unknown-linux-musl               # rust/target/<target>/release/codemap
npm/smoke.sh 0.0.0 <program>                          # starts it, indexes, asks. An emulator can stand before it
just pack <programs> <out> --partial --version 0.0.0  # in rust/, packages and archives of what is there
bun npm/try-install.ts <out>                          # npm, pnpm, yarn and Bun install it from a local registry
```

**A release** will be [`rust-release.yml`](../.github/workflows/rust-release.yml). Today it only builds, starts and keeps the files for a week. A platform without `required` that doesn't build or start gets no package in that release and holds nothing up. What a maintainer has to do before the first one:

1. **Create the packages on npm.** A package has to exist before [`npm trust`](https://docs.npmjs.com/cli/v12/commands/npm-trust/) can allow a workflow to publish it. So publish a first version of each platform package by hand, such as `0.0.0`, then run `npm trust github` for each. Do it right before the first release: a [new trust that isn't used within two days](https://docs.npmjs.com/trusted-publishers) expires.
2. **Add the step that publishes:** the platforms first, then wait until npm serves each of them, the main package last. Someone who installs in between would get a launcher without a program.
3. **Know what old versions do with a [version pin](https://stainless-code.com/codemap/reference/install#pin-a-version).** Up to 0.18.1 they look for Node in the archive. If a project pins a Rust version, they stop, name the npm command and change nothing.
4. **At the switch,** let `release.yml` call this workflow instead of `standalone.yml`, copy `codemap.rb` into the tap, and take the refusal of musl out of `install.sh`.

## Releases

Releases use [**Changesets**](https://github.com/changesets/changesets). Repo config: [`.changeset/config.json`](../.changeset/config.json) (`$schema` targets **`@changesets/config`** — resolved version in **`bun.lock`**). Upstream CLI docs: [`.changeset/README.md`](../.changeset/README.md).

| Step | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | **`bun run changeset`** — add a changeset file under **`.changeset/`**, commit, open PR to **`main`**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2    | **Merge** — on every push to **`main`**, [`.github/workflows/release.yml`](../.github/workflows/release.yml) runs [`changesets/action`](https://github.com/changesets/action) (v2): opens/updates the **Version packages** PR when pending changesets exist; **`version-script: bun run version`** runs **`changeset version`** then **`oxfmt`** on **`CHANGELOG.md`** so formatting matches **`bun run format:check`**; **`publish-script: bun run release`** runs **`changeset publish`**; **`create-github-releases: true`**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 3    | **Publishing** — publishes to npm via [trusted publishing](https://docs.npmjs.com/trusted-publishers) (GitHub OIDC; **no `NPM_TOKEN`**). Requires the workflow’s **`id-token: write`** permission, a **`release`** [environment](https://docs.github.com/en/actions/deployment/targeting-different-environments/using-environments-for-deployment), and an npm trusted-publisher binding for **`@stainless-code/codemap`** (workflow file + repo + environment). Sigstore provenance is auto-generated. A dedicated **Node 24** step puts npm ≥ 11 in `PATH` (setup-bun leaves npm 10.x, which can’t detect OIDC → `ENEEDAUTH`). If the Release job fails, read the step log — common causes are OIDC/trusted-publishing misconfig, registry/network errors, or a real publish failure — don’t assume the cause from the job name alone.                                                                                                                                                                                                                                                                                                                                                     |
| 4    | **Standalone archives** — only when step 3 published: [`standalone.yml`](../.github/workflows/standalone.yml) builds each archive of [`release/contract.json`](../release/contract.json) on its own platform with [`scripts/build-standalone.ts`](../scripts/build-standalone.ts) and smoke-tests it, without write access. The contract also names the runner of each platform. The Apple Silicon archive is `crossBuilt`: GitHub is often short of these machines, and nothing is compiled, so Linux builds it and checks its contents. A Mac runs it after the release, in its own workflow ([`mac-archive-check.yml`](../.github/workflows/mac-archive-check.yml)) that nothing waits for; before a release, run `scripts/standalone/smoke.sh` with it on a Mac. The upload job then runs `scripts/standalone/collect.sh`, which writes one `checksums.txt` and stops if an archive is missing or changed, and attaches everything to the GitHub release. If one of them fails, npm is already published: re-run the failed jobs. CI runs the same workflow: linux-x64 every time, all platforms when `package.json`, a standalone file or `bun.lock` changes.                           |
| 5    | **Homebrew tap** — when step 3 actually publishes (the release job’s **`published`** output), the separate **Update Homebrew tap** job runs [`scripts/update-homebrew-tap.sh`](../scripts/update-homebrew-tap.sh): it asks npm once a minute for the tarball, for up to 20 minutes, and stops at once for a missing version that isn't the one in this checkout's `package.json`; then it renders `Formula/codemap.rb` with [`scripts/generate-formula.mjs`](../scripts/generate-formula.mjs) (tarball URL plus the sha256 of the downloaded tarball — never a copied hash), and pushes it to [`stainless-code/homebrew-tap`](https://github.com/stainless-code/homebrew-tap) as `codemap <version>`. The formula is Node-based (`depends_on "node"`, installed with `std_npm_args`). The job needs the **`TAP_GITHUB_TOKEN`** secret (contents: write on the tap repo; this repo’s own token cannot push to another repo). Without the secret the script prints a notice and the release still succeeds. The job is separate with `continue-on-error: true`, so a tap failure never fails or repeats the npm publish, and running it twice for one version changes nothing the second time. |

**Before tagging / publishing:** run **`bun run check`** on the branch that will ship, and compare its speed and memory with the last release:

1. Start [**Speed against the last release**](../.github/workflows/speed.yml) by hand on that branch (`gh workflow run speed.yml --ref <branch>`). It checks the [limited jobs](./benchmark.md#the-check-for-time-and-memory) on n8n and vscode.
2. On a quiet machine, run the full set on all six repositories, with the version of the last release: `bun run measure --build <version> --build dist/index.mjs` for the full index and `bun run measure --everyday --build <version> --build dist/index.mjs` for [everything else](./benchmark.md#everyday-jobs-on-the-six-repositories): first lookups, searches, clones, updates, gates and the MCP server. Look also at the time of each phase and at [the budget of clone detection](./benchmark.md#clone-detection-cost): no automatic check covers them.

Then ask the [known answers](../scripts/known-answers/README.md) with `bun run known-answers`. A case that got worse blocks the release too. After the release, save its numbers with `bun run known-answers --package <version> --save`.

A job that got worse blocks the release like a bug, unless the slowdown is [accepted](./benchmark.md#limits). For a job without an automatic limit, write the reason in the pull request of the release. After the release, empty the list of accepted slowdowns.

Pending **`.changeset/*.md`** files are turned into **`CHANGELOG.md`** entries and a version bump by the **Version packages** PR (do not hand-edit **`package.json`** version for Changesets-driven releases). Merge that PR to **`main`** to run **`changeset publish`** via the workflow.

**Formatting:** **`@changesets/changelog-github`** output does not match **oxfmt**’s Markdown rules. The root **`version`** script in **`package.json`** runs **`changeset version`** then **`bun run format CHANGELOG.md`**. Use **`bun run version`** locally instead of **`changeset version`** alone so CI and your machine stay aligned.

## Related

- [architecture.md](./architecture.md) — schema, layering, API, user config.
- [agents.md](./agents.md) — **`codemap agents install`** (CLI flags and file behavior documented there), published **`files`** surface above.
- [benchmark.md](./benchmark.md) — external roots, **`CODEMAP_ROOT`**, time and memory.
