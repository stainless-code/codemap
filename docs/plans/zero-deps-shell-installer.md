# Zero-deps shell installer — plan

> **Status:** open · **Priority:** P3 · **Effort:** L (~3–4 weeks)
>
> **Motivator:** npm install requires a JS toolchain and pulls native addons (`better-sqlite3`, `oxc-parser`, `lightningcss`, `oxc-resolver`). Consumers without Node/Bun — or agents in minimal sandboxes — need **`curl | sh`** (and PowerShell) install paths that fetch a **prebuilt per-platform binary** (or a self-contained archive) and place `codemap` on `PATH`. Distribution complement to npm, not a replacement.
>
> **Roadmap:** [§ Distribution & evaluation depth](../roadmap.md#distribution--evaluation-depth) · see also [packaging.md](../packaging.md)

---

## Progress

- **Archive build: done** (#308, #310). `bun scripts/build-standalone.ts <out-dir>` makes the archive for the platform it runs on, plus `checksums.txt`; a second argument such as `darwin_arm64` builds for another platform. `scripts/standalone/smoke.sh <archive>` (`smoke.ps1` on Windows) checks it without Node or Bun on `PATH`.
- **Release upload: done** for every platform in the [target matrix](#target-matrix-v1) (#308, #310). No release has the archives until the first one after these changes, so user docs do not offer a download yet.
- **Shell installer: done** (#309). `scripts/install.sh` installs the four Unix archives (darwin/linux, arm64/amd64) into `~/.codemap-cli/` (override `CODEMAP_INSTALL`): version folders under `versions/<version>/` plus a `codemap` symlink that switches only after the receipt is written, the staged copy passes `codemap --version` and reports the version asked for, and the shell profile is updated — so a failed update keeps the old version working. The SHA-256 check against `checksums.txt` is mandatory before anything is unpacked, archive members are allowlisted to the contract's top-level names, and links or hard-linked files in the archive are refused. Shell profiles are replaced through a verified new file next to the old one (owner and mode kept, symlinks preserved), and `--uninstall` removes the marked `PATH` line even when the install folder is already gone, while refusing to delete a folder it did not install. Windows shells and musl Linux are refused with the npm install command. Hermetic tests are in `scripts/install-sh.test.mjs`; CI installs and uninstalls each Unix archive in the standalone workflow. No release has an archive yet, so user docs do not offer the curl command until the first release after #310 carries it.
- **PowerShell installer: done** (#310). `scripts/install.ps1` installs the Windows x64 archive (on Windows ARM64 the x64 build runs through emulation, with one line saying so) into `%LOCALAPPDATA%\codemap-cli` by default (override `CODEMAP_INSTALL`): version folders under `versions/<version>/` plus a small `codemap.cmd` shim in the install folder that is switched last by one atomic replace, after the staged copy passes `codemap --version` and reports the version asked for and the receipt is written — so a failed update keeps the old version working. The SHA-256 check against `checksums.txt` is mandatory before anything is unpacked, archive members are allowlisted to the contract's top-level names before unpacking, and the user `PATH` in `HKCU:\Environment` is read without expanding variables, written back with its value kind kept, and removed on uninstall only when the installer added it (the receipt records that) (tests use a `CODEMAP_TEST_USER_PATH_FILE` seam file instead of the real registry key, so they never change the real `PATH`). `-Uninstall` (also `CODEMAP_UNINSTALL=1` for `iex`) removes only what the installer made and refuses a foreign `codemap.cmd`. Hermetic tests are in `scripts/install-ps1.test.mjs`; CI runs them and installs, indexes with and uninstalls the real archive under both PowerShell 7 and Windows PowerShell 5.1. No release has an archive yet, so user docs do not offer the PowerShell command until the first release after #310 carries it.

[`release/contract.json`](../../release/contract.json) is the source of truth for archive names, members, tag prefix and URLs. The release tag is `@stainless-code/codemap@<version>`, not `v<version>`.

---

## Agent start here

One platform (linux-x64) goes end-to-end before the matrix: build artifact → upload to GitHub Release → `install.sh` curl-fetch + checksum verify → `codemap --version`. For the native dependencies, read [packaging.md § Node vs Bun](../packaging.md#node-vs-bun) and [§ Build & publish](../packaging.md#build--publish-surface).

### Key touchpoints

| File                                                                                                        | What to read                                    |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| [`package.json`](../../package.json)                                                                        | `bin`, `engines`, native deps                   |
| [`docs/packaging.md`](../packaging.md)                                                                      | tsdown build; no `bun compile` today            |
| [`tsdown.config.ts`](../../tsdown.config.ts)                                                                | Bundle entry / chunks                           |
| [`.github/workflows/release.yml`](../../.github/workflows/release.yml)                                      | Changesets publish — attach binaries here       |
| [`src/db.ts`](../../src/db.ts)                                                                              | Runtime split: `bun:sqlite` vs `better-sqlite3` |
| [`scripts/detect-pm.mjs`](../../scripts/detect-pm.mjs)                                                      | PM detection precedent for install scripts      |
| [`action.yml`](../../action.yml)                                                                            | Today's npm/dlx install path on CI runners      |
| [`src/sqlite-db.ts`](../../src/sqlite-db.ts) / [`src/parse-worker-node.ts`](../../src/parse-worker-node.ts) | Node runtime paths the archive must satisfy     |

### Architecture

```text
release.yml (push to main, only after the npm publish)
  → build per-target archive (launcher + lib/: Node, dist, templates, node_modules)
  → GitHub Release assets + checksums.txt
install.sh / install.ps1
  → detect OS/ARCH → curl asset → verify checksum → install codemap and lib/ side by side
consumer
  → codemap on PATH (no npm required)
```

### Tracer bullet (slice 1)

Linux x64 archive, attached by the release workflow, + `install.sh`. The other platforms in slice 2. PowerShell installer in slice 3.

### Out of scope (v1)

`apt` packages; auto-update daemon; musl Linux (the bundled Node needs glibc).

---

## Pre-locked decisions

| #   | Decision                                                                                                                                                                                                                                  | Source                                                               |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Z.1 | **Complement npm** — installer is an alternate distribution channel; `@stainless-code/codemap` remains canonical for JS projects.                                                                                                         | [packaging.md](../packaging.md)                                      |
| Z.2 | **No telemetry** — install script does not phone home; checksum verify only.                                                                                                                                                              | [Floor "No telemetry upload"](../roadmap.md#floors-v1-product-shape) |
| Z.3 | **GitHub Releases host assets** — same repo as source; version aligned with npm semver from Changesets (or explicit `CODEMAP_VERSION` pin in script).                                                                                     | Existing release workflow                                            |
| Z.4 | **Checksum gate** — `install.sh` refuses install without matching SHA256 from `checksums.txt`.                                                                                                                                            | Supply-chain hygiene                                                 |
| Z.5 | **Node inside the archive** — a launcher (`/bin/sh`, or `codemap.cmd` on Windows) starts the bundled official Node with the npm build and its production `node_modules`. The Node version and its SHA-256 are pinned in the build script. | #308 comparison below                                                |
| Z.6 | **Templates ship with binary** — `templates/` (recipes + agent-content paths the CLI expects) included in release archive; parity with npm `files` surface.                                                                               | `package.json` `files`                                               |

### Why Node and not `bun build --compile`

Measured on darwin-arm64 with codemap 0.11.7. Both routes gave the same row counts as the npm build on `fixtures/minimal`.

|                         | Node archive                   | Bun compile                                                                          |
| ----------------------- | ------------------------------ | ------------------------------------------------------------------------------------ |
| Changes needed          | none to `src/` or dependencies | rewrite `lightningcss` and `oxc-parser` source at build time; change template lookup |
| SQLite                  | `better-sqlite3`, same as npm  | `bun:sqlite`                                                                         |
| Failure without rewrite | —                              | does not start, or indexes with every TypeScript file as a parse error               |
| Size, packed / unpacked | 61 MB / 188 MB                 | 74 MB / 149 MB                                                                       |
| `codemap --version`     | about 0.08 s                   | about 0.05 s                                                                         |

### Archive layout

`codemap` (launcher), `LICENSE`, `README.md` and `lib/`. The launcher finds `lib/` next to its real path, so an installer must keep them together and may symlink `codemap` onto `PATH`. The archive has no symlinks. On Windows the launcher is `codemap.cmd`, which does not follow symlinks: put its folder on `PATH`.

The build leaves out native modules for other platforms and the C sources of `better-sqlite3`. Packed size with codemap 0.11.7, before and after that:

| Archive       | Before  | After   |
| ------------- | ------- | ------- |
| darwin_arm64  | 60.7 MB | 50.4 MB |
| darwin_amd64  | 62.7 MB | 52.5 MB |
| linux_amd64   | 72.2 MB | 56.7 MB |
| linux_arm64   | 71.1 MB | 55.9 MB |
| windows_amd64 | —       | 48.6 MB |

---

## Target matrix (v1)

| OS      | Arch  | Archive                                 |
| ------- | ----- | --------------------------------------- |
| darwin  | arm64 | `codemap_<version>_darwin_arm64.tar.gz` |
| darwin  | x64   | `codemap_<version>_darwin_amd64.tar.gz` |
| linux   | x64   | `codemap_<version>_linux_amd64.tar.gz`  |
| linux   | arm64 | `codemap_<version>_linux_arm64.tar.gz`  |
| windows | x64   | `codemap_<version>_windows_amd64.zip`   |

---

## Implementation steps

1. ~~**Archive build**~~ — done, see Progress.
2. ~~**`scripts/install.sh`**~~ — done (#309): OS/arch detect for the four Unix platforms (Rosetta picks the arm64 archive), `curl -fsSL`, mandatory checksum, member allowlist, staged folder install with the symlink switch last, marked `PATH` line edited safely, `--uninstall`, `--no-modify-path`, local-archive mode. Hermetic tests in `scripts/install-sh.test.mjs` (fake releases over a local HTTP server, fake `uname`, temporary `HOME`).
3. ~~**`scripts/install.ps1`**~~ — done (#310): Windows x64 (ARM64 emulated), mandatory checksum, member allowlist before unpacking, staged version folders with the `codemap.cmd` shim switched last by one atomic replace, receipt before the switch, user `PATH` kept as `REG_EXPAND_SZ`, `-Archive`/`-Version`/`-Install`/`-DownloadUrl`/`-NoModifyPath`/`-Uninstall`/`-Help` plus the `CODEMAP_*` env knobs for `iex`, rollback on failure before the switch, and hermetic tests in `scripts/install-ps1.test.mjs`.
4. ~~**Release workflow**~~ — done: after a publish, `release.yml` builds, smoke-tests and attaches every archive.
5. **Root `README.md`** — curl one-liner (consumer surface; no implementation paths).
6. **Smoke test** — fresh container runs `curl | sh` then `codemap --version` + `codemap query --recipe files-largest --json` on a tiny fixture.
7. **Docs** — `packaging.md` § Shell installer; `architecture.md` one line under Distribution if warranted.

---

### Verification

```bash
# Local archive smoke (before CI matrix)
bun scripts/build-standalone.ts /tmp/codemap-out
scripts/standalone/smoke.sh /tmp/codemap-out/codemap_*.tar.gz

# Install script
curl -fsSL ./scripts/install.sh | CODEMAP_INSTALL_DIR=~/.local sh
codemap --version
```

Use a clean Linux x64 container (or `docker run`) for end-to-end `curl | sh` — host dev machine may mask missing native `.node` deps. Use an x64 host: under `qemu` user emulation Node aborts after indexing with workers (`uv__io_poll` assertion), with or without this archive.

---

## Acceptance

- [ ] `curl -fsSL …/install.sh | sh` on linux-x64 installs working `codemap`
- [ ] Checksum mismatch aborts with clear error
- [ ] Installed binary runs index + query without prior `npm i`
- [ ] `templates/recipes/` available to installed binary
- [ ] Version string matches release tag / npm version for same commit

---

## Open decisions (impl PR)

| #   | Question                                                                                    |
| --- | ------------------------------------------------------------------------------------------- |
| Q1  | ~~Bun compile or Node archive?~~ Node archive (Z.5).                                        |
| Q2  | Install prefix default: `~/.local/bin` vs `/usr/local/bin` (sudo) vs `CODEMAP_INSTALL_DIR`? |
| Q3  | ~~Node major?~~ 24, the version the release job uses.                                       |
| Q4  | ~~Embedded Node runtime?~~ Yes, in every archive.                                           |

---

## Dependencies

- Shipped: tsdown build, Changesets release workflow, native addon prebuilds via npm
- Independent of [github-marketplace-action](./github-marketplace-action.md) (Action uses npm install on runner today)
- Synergy: Marketplace Action could later offer `install-method: curl|npm` input (defer)
