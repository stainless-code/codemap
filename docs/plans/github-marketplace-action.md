# GitHub Marketplace Action — plan

> **Status:** the Action is in the repository and works; **open is the listing**: a try from another repository and the Marketplace entry. Ticket: [#321](https://github.com/stainless-code/codemap/issues/321).
>
> **Motivator:** the Marketplace is where people look for CI tools. The [guide](../../apps/docs/content/guides/github-action.mdx) starts with the workflow to copy.
>
> **Roadmap:** [§ Core substrate & platform](../roadmap.md#core-substrate--platform)

---

## Decisions

They hold for every change to the Action. Inputs and defaults live in [`action.yml`](../../action.yml).

| #   | Decision                                                                                                                                                                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L.1 | **Composite action**, not Docker: it uses the runner's Node and caches, and there is no image to maintain.                                                                                                                                                 |
| L.2 | **Same repository, same tag** as the CLI. In a repository of its own, an old Action could call a flag that a newer CLI no longer has, and nobody would notice.                                                                                             |
| L.3 | **Everything it reports comes from `query`, `changes` or `gate`** through a formatter ([Moat A](../roadmap.md#moats-load-bearing)).                                                                                                                        |
| L.4 | **No telemetry** ([Floor](../roadmap.md#floors-v1-product-shape)).                                                                                                                                                                                         |
| L.5 | **By default it writes one comment on the pull request and updates it**, and nothing else. Without the permission `pull-requests: write` the report is only in the job summary.                                                                            |
| L.6 | **Only a gate of the project fails a run**, or a Codemap that can't run. Facts never do.                                                                                                                                                                   |
| Q2  | The package manager is detected with `package-manager-detector` ([`scripts/detect-pm.mjs`](../../scripts/detect-pm.mjs)); the `package-manager` input overrides it.                                                                                        |
| Q3  | Which CLI runs: the `version` input, the project's pin, the installed one, the version in `package.json`, `@latest`, in this order.                                                                                                                        |
| Q4  | The comment is one summary ([`cmd-pr-comment.ts`](../../src/cli/cmd-pr-comment.ts)). Inline review comments are deferred until someone asks for them, and then need a `max-comments` limit first.                                                          |
| Q7  | **`v0` is the newest release.** [`release.yml`](../../.github/workflows/release.yml) moves the tag of the major version with every release, so Action and CLI have the same version. No `v1` before the CLI is 1.0: the Action still changes what it does. |

## Runbook for the listing

The owner of the organization does this once, after the first release that made the tag `v0`. Nobody has to repeat it for later releases: the page says `stainless-code/codemap@v0`, and the tag moves.

1. Try it in a public test repository: a pull request with `- uses: stainless-code/codemap@v0` gets one comment. With `mode: gate`, the findings show up in Code Scanning.
2. Open [`action.yml`](https://github.com/stainless-code/codemap/blob/main/action.yml) on GitHub and click **Draft a release**.
3. Choose the existing tag `v0`, title "Codemap Action". **Untick "Set as the latest release"**: the installers download from `releases/latest`, and this release has no archives.
4. Tick **Publish this Action to the GitHub Marketplace**. The first time, GitHub asks to accept the Marketplace Developer Agreement and for two-factor authentication. The name must be free; it comes from `action.yml`, like the description, the icon and the color.
5. Category **Code quality**, second category **Code review**. Not a linter: codemap has no rules of its own.
6. Afterwards, one pull request: name the Action in the root README, move L.1 to L.6 and Q2 to Q4 to [`architecture.md`](../architecture.md), delete this plan and its lines in both roadmaps.
