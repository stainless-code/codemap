# GitHub Marketplace Action — plan

> **Status:** the Action is in the repository and works; **open is the listing**: version tags, `MARKETPLACE.md`, the Marketplace entry and a smoke test from outside. Ticket: [#321](https://github.com/stainless-code/codemap/issues/321).
>
> **Motivator:** the Marketplace is where people look for CI tools. Until the Action has a tag, consumers can only pin a commit or use `@main`, as the [guide](../../apps/docs/content/guides/github-action.mdx) shows.
>
> **Roadmap:** [§ Core substrate & platform](../roadmap.md#core-substrate--platform)

---

## Decisions

They hold for every change to the Action. Inputs and defaults live in [`action.yml`](../../action.yml).

| #   | Decision                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L.1 | **Composite action**, not Docker: it uses the runner's Node and caches, and there is no image to maintain.                                                                                        |
| L.2 | **Same repository, same tag** as the CLI. In a repository of its own, an old Action could call a flag that a newer CLI no longer has, and nobody would notice.                                    |
| L.3 | **Everything it reports comes from `query`, `audit` or `gate`** through a formatter ([Moat A](../roadmap.md#moats-load-bearing)).                                                                 |
| L.4 | **No telemetry** ([Floor](../roadmap.md#floors-v1-product-shape)).                                                                                                                                |
| L.5 | **By default it changes nothing in the repository.** The pull request comment is opt-in.                                                                                                          |
| L.6 | **Audit verdicts and thresholds stay deferred** until their trigger fires ([roadmap](../roadmap.md#core-substrate--platform)); the listing may fire it.                                           |
| Q2  | The package manager is detected with `package-manager-detector` ([`scripts/detect-pm.mjs`](../../scripts/detect-pm.mjs)); the `package-manager` input overrides it.                               |
| Q3  | Which CLI runs: the `version` input, the project's pin, the installed one, the version in `package.json`, `@latest`, in this order.                                                               |
| Q4  | The comment is one summary ([`cmd-pr-comment.ts`](../../src/cli/cmd-pr-comment.ts)). Inline review comments are deferred until someone asks for them, and then need a `max-comments` limit first. |
| Q6  | `mode: aggregate` (several recipes in one SARIF file) is reserved and rejected. First check that Code Scanning accepts several recipes in one file.                                               |
| Q7  | **The Action's version is not the CLI's version.** The Action starts at `v1.0.0` while the CLI is still `0.x`. Only the newest major is supported.                                                |

## Runbook for the listing

1. Check that the npm release has what `action.yml` calls: `audit --ci`, `query --ci` and `gate --format sarif`.
2. Write `MARKETPLACE.md`. A draft from May 2026 is on the branch `docs/marketplace-readme`; check it against today's CLI. No comparisons with other tools ([`plan-pr-inspiration-discipline`](../../.agents/rules/plan-pr-inspiration-discipline.md)); same message as [`why-codemap.md`](../why-codemap.md).
3. Tag the commit `v1.0.0` and the floating `v1`:

   ```bash
   git tag -a v1.0.0 -m "GitHub Marketplace Action v1"
   git push origin v1.0.0
   git tag -f v1 v1.0.0
   git push --force origin v1
   ```

   The tags `v0.1.0` to `v0.9.5` are old CLI releases. CLI releases use `@stainless-code/codemap@<version>` now, so the two don't collide.

4. Marketplace page: categories and tags `code-quality`, `static-analysis`, `code-search`, `code-intelligence`, but not `linter` (no opinionated rule engine). Name, description, icon and color come from `action.yml`.
5. In a public test repository, open a pull request with `- uses: stainless-code/codemap@v1` and check that the findings show up in Code Scanning.
6. Follow-up pull request:
   - Change `@main` to `@v1` in the guide, and name the Action in the root README.
   - Moving `v1` after each release is a step of [`release.yml`](../../.github/workflows/release.yml), not done by hand. The step doesn't exist yet and is part of [#321](https://github.com/stainless-code/codemap/issues/321).
   - Delete this plan and its roadmap entry. Move Q4 and Q6 to the roadmap.
