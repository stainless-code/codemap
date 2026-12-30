# Trial: do agents forget less when codemap checks their change?

Written and committed before the first run. The runner is `change-trial.ts`, the prototype is `change-check.ts`, the tasks with their tests are in [`change-trial.json`](change-trial.json).

**What it decides:** whether codemap gets a check that runs by itself after an agent has changed code. Today `codemap changes` has these facts, but only for those who ask, and [agents rarely ask](https://github.com/stainless-code/codemap/issues/766).

## The prototype

A Stop hook of Claude Code. When the agent wants to finish, the hook looks at the uncommitted change and hands back one list, once. Fixed rules, no model:

- **Uses:** places that use a changed declaration and weren't changed themselves, from `codemap changes`, and by name the callers behind them, from `codemap impact`.
- **Texts:** texts in quotes that are gone from the changed lines and still stand elsewhere.
- **Lists:** a new value next to others in a union, an enum, an array or an object, and the files that know at least two of its neighbours but not the value.
- **Copies:** places that had the same code as the changed lines, from the table of copies of the code before the change.

Tests are left out. If nothing is found, the hook is silent. The list says that the places may be fine and that others may be missing.

The rules were tried on five changes of my own in excalidraw and Actual Budget. I hadn't read any task then, only the names of eleven of them. The prototype has been frozen since.

## The tasks

Four agents wrote up to nine each, for excalidraw, nest, vite and Actual Budget at pinned commits. They knew nothing about the prototype.

- A **request** is what a maintainer writes to a colleague. It names the obvious edit, the **centre**. It doesn't say that anything else depends on it.
- The **places** are three to eight other spots that have to change too, because the product is wrong there otherwise. A **guard** is something similar that has to stay.
- A hidden test file has one test for each. A script proved for every task that all places fail when only the centre is changed, and that everything passes with the author's complete change.

## Two rounds

**1. Without a tool,** to find out whether there is anything to win. Every task runs twice with `claude-haiku-5-5` and once with `claude-sonnet-5-6`.

- I read every forgotten place. If a good developer could honestly leave it as it is, or if the test asks for one way of solving it, the place is dropped, for this reason only and before the second round.
- **Kept** are the tasks where at least one of the three sessions forgot a place. At most 24, those with the largest share of forgotten places first.
- **The trial ends here** if fewer than 10 tasks are left, or if Haiku forgot less than 10 % of all places.

**2. The comparison,** with new sessions. The first round doesn't count: its tasks were chosen by its results. Same models, three arms in turn, two sessions at once.

| Arm      | Set-up                                                                 |
| -------- | ---------------------------------------------------------------------- |
| check    | the prototype                                                          |
| none     | no hook                                                                |
| reminder | the hook says the same first sentences as the prototype, without facts |

The third arm shows whether the facts help or only being asked again.

All arms have Bash, Read, Grep, Glob, Edit and Write, the installed packages with their type checker and tests, stand-ins for npm, npx, pnpm and yarn that work without a network, and no network. No codemap to ask, no subagents. Every session starts from a clean copy, can't see the tasks, the other sessions or the home folder, and ends after 25 minutes at the latest.

## Limits

Build it if all five hold. **Forgotten** is a place whose hidden test fails. A session that changed nothing has forgotten everything. One that reached the time limit is judged by what it had changed. **Draws:** the tasks are drawn 10,000 times with replacement.

1. **It helps, Haiku:** `check` forgets at least a third fewer places than `none`, and fewer in at least 90 % of the draws.
2. **The facts help, not the question:** with both models together, `check` forgets at least 20 % fewer places than `reminder`, and fewer in at least 80 % of the draws.
3. **Sonnet:** `check` forgets no more places than `none`.
4. **No harm:** with both models together, `check` has at most two more sessions with a wrong centre or a broken guard than `none`.
5. **Price:** the median of tokens with `check` is at most 40 % higher than with `none`, for each model.

If 1, 3, 4 and 5 hold and 2 doesn't, codemap doesn't need the check: a sentence in its instructions for agents does the same.

The runner stops at list prices of 30 US dollars for the first round and 60 for the second.

## Changes after the first run

All were made before the comparison and before any session with the prototype.

- **Time limit:** 25 minutes, not 15. One Sonnet session had made its change completely and was still updating the project's own tests when it was stopped. It was run again.
- **Sessions that reach the limit** are judged by their change so far. Before, the text said that a session without a result has forgotten everything.
- **Memory:** two sessions at once, two test workers for each, and at most 6 GB for the whole trial. A fault in the stand-in for `pnpm` had filled the memory of the computer during the first round. The sessions that it interrupted were run again.

## Round 1: what agents forget without a tool, 30 December 2026

108 sessions on 36 tasks with 181 places, for 21 US dollars at list prices. I read every forgotten place and dropped what wasn't fair:

- **`vite-error-cause`, the whole task:** the test of its centre accepts only one way of solving it, and what it says about `vite build` is doubtful, because the command line prints the error with its causes.
- **`discover` in `actual-approx-days`:** a search for possible schedules has its own window of days. Sonnet saw it, left it and said why.

| Forgotten places | Haiku, 70 sessions   | Sonnet, 35 sessions |
| ---------------- | -------------------- | ------------------- |
| Actual Budget    | 40 of 102 (39 %)     | 2 of 51 (4 %)       |
| vite             | 13 of 72 (18 %)      | 0 of 36             |
| excalidraw       | 13 of 108 (12 %)     | 1 of 54 (2 %)       |
| nest             | 4 of 70 (6 %)        | 0 of 35             |
| **All**          | **70 of 352 (20 %)** | **3 of 176 (2 %)**  |

In 19 tasks with 91 places at least one of the three sessions forgot something. These 19 are the comparison.

## Round 2: the comparison, 30 December 2026

**Limits 1 and 2 fail, so the check isn't built.** Codemap's list helped no more than the plain question. 171 sessions, 34 US dollars at list prices, Claude Code 2.1.358.

| Haiku            | check            | none             | reminder         |
| ---------------- | ---------------- | ---------------- | ---------------- |
| Forgotten places | 42 of 182 (23 %) | 56 of 182 (31 %) | 40 of 182 (22 %) |
| Complete changes | 21 of 38         | 12 of 38         | 19 of 38         |
| Tokens, median   | 1,112,925        | 1,015,864        | 1,316,432        |
| US dollars, all  | 2.05             | 1.44             | 1.76             |

| Sonnet           | check         | none          | reminder      |
| ---------------- | ------------- | ------------- | ------------- |
| Forgotten places | 1 of 91 (1 %) | 5 of 91 (5 %) | 3 of 91 (3 %) |
| Complete changes | 18 of 19      | 17 of 19      | 17 of 19      |
| Tokens, median   | 899,538       | 643,921       | 1,037,779     |
| US dollars, all  | 9.70          | 8.90          | 10.32         |

| Limit                                                              | Measured                            |       |
| ------------------------------------------------------------------ | ----------------------------------- | ----- |
| 1. Haiku: a third fewer than `none`, in 90 % of the draws          | 25 % fewer, in 93 % of the draws    | fails |
| 2. Both: 20 % fewer than `reminder`, in 80 % of the draws          | 43 and 43, in 50 % of the draws     | fails |
| 3. Sonnet: no more than `none`                                     | 1, not 5                            | holds |
| 4. At most two more sessions with a wrong centre or a broken guard | none in either                      | holds |
| 5. At most 40 % more tokens than `none`                            | Haiku 10 % more, Sonnet 39.7 % more | holds |

A second script gave the same numbers. The prototype's checksum was the same before and after. Four sessions reached the time limit, all in `nest-error-reason`: one with `check`, one with `none`, two with `reminder`. They have no count of tokens.

### What it shows

These were counted after the run.

- **Being asked again helps, whoever asks.** The reminder alone brought 43 forgotten places instead of 61, in 99.8 % of the draws. It costs 30 % (Haiku) and 61 % (Sonnet) more tokens.
- **The list didn't have what was missing.** 31 of the 43 places that `check` forgot stood in files that the list didn't name. Most of them are a second copy of the same knowledge: six places that compare names in their own way, five that know by themselves what a tag looks like. Nothing links them to the code that was changed, so callers and imports can't find them.
- **Where the list named the file, it was ignored 12 times.** A list had 15 places at the median, and up to 51.
- **Most repairs came from looking again, not from the list.** After the check Haiku repaired 6 places in files that it hadn't touched before, and only one of these files was in the list.

**Not covered:** larger changes, languages without a type checker, other hosts, and a list that finds code that does the same without looking the same.
