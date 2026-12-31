# The preview: what you press

> **Status:** prepared, nothing published. Goes away when the preview is out: what stays true moves to [packaging.md § The Rust version](../packaging.md#the-rust-version). Why there is a preview: [rust.md § Decisions for the switch](./rust.md#decisions-for-the-switch).

A preview is a version on npm that only those get who ask for it: `npm install @stainless-code/codemap@next`. Everybody else still gets 0.18.1, also from Homebrew, the installers and the Action. The public docs stay as they are.

**You need:** your npm account with its second factor, your GitHub account, and a terminal with Bun and npm 11.15 or newer (`npm --version`). Nobody else presses anything here.

**Your time:** about 15 minutes for steps 1 to 3. Step 4 runs for about 40 minutes before it asks you. Step 3 needs step 1, because npm looks for the workflow.

## The five steps

### 1. Put the button on `main`

GitHub shows "Run workflow" only for a workflow that is on `main`. The branch `rust/preview-button` has only that: `rust-release.yml`, and a guard so that a preview never changes the public docs. No code of the Rust version comes along.

- **You press:** merge the pull request from that branch, like your others.
- **You see:** under [Actions](https://github.com/stainless-code/codemap/actions), "Rust release" in the list on the left.
- **Back:** revert the pull request.

### 2. Let GitHub ask you before anything goes out

- **You press:** [Settings → Environments](https://github.com/stainless-code/codemap/settings/environments) → New environment → `npm` → tick "Required reviewers" → add yourself → Save. Leave "Prevent self-review" off.
- **You see:** `npm` in the list, with "1 protection rule".
- **Back:** delete the environment.

Without this, step 4 stops at once and says so.

Don't add this to the environment `release`. Today's releases use it on every push to `main`, and each of them would then wait for you.

### 3. Reserve the names, once

Each platform has a package of its own, and npm lets a workflow publish only into packages that exist. So you make eight empty ones and allow the workflow to fill them.

```bash
git fetch origin
git switch --detach origin/feat/any-codebase   # works in every checkout, also if the branch is open elsewhere
npm login
bun npm/claim-names.ts              # shows the commands, changes nothing
bun npm/claim-names.ts --for-real   # runs them
```

- **You see:** npm asks for your second factor. Its page has a box that skips the question for five minutes: tick it, or you confirm up to 17 times. At the end stands "Done. Start the workflow within two days."
- **If packages failed:** start it again. It makes only those that aren't there yet. npm may refuse a permission that is there already: `npm trust list <package>` shows it, and with `rust-release.yml` in it, that package is ready.
- **If only `@stainless-code/codemap` itself fails:** it has a permission for today's releases, with `release.yml`, and npm's own pages disagree on whether a second one is possible from the command line. **Don't remove the first one.** Add the second on the website: [the package](https://www.npmjs.com/package/@stainless-code/codemap/access) → Trusted publishing → add GitHub Actions with `stainless-code`, `codemap`, `rust-release.yml`, the environment `npm`, and allow `npm publish`. If the website refuses it too, stop here and tell us. Nothing is broken then.
- **Back:** the names stay taken for good, but nothing leads to them. `npm trust list <package>` and `npm trust revoke <package> --id <id>` take the permission away.

**The two days are real:** after that, npm forgets a permission that was never used, and you do this step again.

### 4. Press the button

- **You press:** [Actions → Rust release](https://github.com/stainless-code/codemap/actions/workflows/rust-release.yml) → Run workflow. First choose the branch `feat/any-codebase` under "Use workflow from": only then the three fields are there. Version `0.19.0-next.0`, tick "Publish it to npm …", leave "Also those that are optional …" empty.
- **You see:** the programs are built and started, which takes about half an hour, then installed on six machines with npm, pnpm, Yarn and Bun, over 0.18.1 and back, with the installers, Homebrew and the Action, in about ten minutes. GitHub usually sends you a mail when it waits for you. Only if all of that is green, the run stops at "Publish it to npm as `next`" and waits.
- **You press:** Review deployments → `npm` → Approve and deploy. **This is the moment in which it goes out.**
- **You see:** the eight packages go to npm, then the main one, then a pre-release on GitHub. At the end, six machines install the preview from npm itself.
- **If "Install it on macos-latest" is red** after 15 minutes of waiting: GitHub had no free Mac with Apple Silicon. That happens often at the moment. "Re-run failed jobs" repeats only this one.
- **If it fails before you approve:** nothing has happened. If it fails after that: "Re-run failed jobs". It goes on where it stopped, and the main package always comes last, so nobody gets half of it.

### 5. Look at it

```bash
npm view @stainless-code/codemap dist-tags   # latest is still 0.18.1, next is 0.19.0-next.0
npx @stainless-code/codemap@next --version
```

Then use it in your own projects for a while. The next preview is step 4 again with `0.19.0-next.1`. Steps 1 to 3 are done for good.

## How to take it back

| What                             | How                                                                       | What stays                                              |
| -------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------- |
| Nobody new should get it         | `npm dist-tag rm @stainless-code/codemap next`                            | Whoever has it keeps it                                 |
| Warn those who have it           | `npm deprecate @stainless-code/codemap@0.19.0-next.0 "Use 0.18.1"`        | They see it at the next install                         |
| Remove it from npm               | `npm unpublish @stainless-code/codemap@0.19.0-next.0`, within 72 hours    | The number is used up for good. The eight packages stay |
| Remove the pre-release on GitHub | `gh release delete '@stainless-code/codemap@0.19.0-next.0' --cleanup-tag` | Nothing                                                 |
| Go back in a project             | `npm install @stainless-code/codemap@0.18.1`                              | Its first command builds the index anew, baselines stay |

`latest` was never touched, so nothing has to be repaired for everybody else.

## Which platforms

**Recommended: the eight that pass all tests on GitHub.** macOS, Linux and Windows, each on x64 and ARM, and Linux also for Alpine. Whoever uses another system reads "there is no program for … yet" and where to ask for one. Nothing is lost by waiting: each can be added to any later version.

**With the release after it, the other eleven follow.** That costs step 3 once more, with `--others`: eleven names that are then taken for good, and up to 22 questions of npm. Until then, every run builds and starts them anyway, so we see early if one breaks.

What we know about the eleven. Each run starts the program and asks it about a small project:

| System                                                 | Where it runs in our trial                                           |
| ------------------------------------------------------ | -------------------------------------------------------------------- |
| Windows on 32-bit x86                                  | On Windows itself                                                    |
| FreeBSD on x64                                         | On FreeBSD 15 in a virtual machine                                   |
| Android on ARM, 64-bit and 32-bit                      | In an emulator, with the system files of Android from Termux         |
| Linux on 32-bit ARM and on RISC-V, with glibc and musl | In an emulator                                                       |
| Linux on PowerPC and on IBM Z                          | In an emulator                                                       |
| OpenHarmony on ARM                                     | In an emulator, with the C library of Alpine. Never on a real system |
