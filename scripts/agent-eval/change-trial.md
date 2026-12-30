# Trial: do agents forget less when codemap checks their change?

Written and committed before the first run. The runner is `change-trial.ts`, the prototype is `change-check.ts`.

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
