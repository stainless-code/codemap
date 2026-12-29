# Trial: do agents understand unknown code better with ranked functions?

Written and committed before the first run. The questions and answers are in [`understand-trial.json`](understand-trial.json), the runner is `understand-trial.ts`, the prototype is `understand-tool.ts`.

**What it decides:** whether codemap gets [an answer to a plain question](../../docs/roadmap.md#agent--indexing-ops). Today `codemap explore` needs names, and a person or an agent who doesn't know the code has none.

## The prototype

One MCP tool, `understand`, loaded from the start. It takes the question in plain words and 5 to 15 words that the agent thinks the code may use. The agent supplies the meaning, the tool only counts. No model, no embeddings.

- **Score of a function:** for each word, the sum of name 3, owner and file name 1.5, comment 1, code 1 (less for long functions), folder 0.5, times how rare the word is. Words of the question count half. Plus 0.3 · ln(1 + callers).
- **Neighbours:** a quarter of the score of the two best functions that it calls or that call it.
- **Answer:** 14 functions, at most 4 per file, the first 6 with up to 45 lines of code. Each says which words matched and where, who calls it and what it calls. Then the calls between them.
- Tests, examples and docs are left out.

The formula was tried on six questions that aren't in the trial and has been frozen since.

**Start text:** the server tells the agent in three sentences to call `understand` before it searches. Without it Haiku called the tool in 0 of 2 smoke runs, with it in 8 of 8. Those runs asked other questions and don't count.

## Set-up

- 27 questions on excalidraw, vite and medplum at pinned commits, with 92 functions to name. Three agents wrote them, one per project. They used text search only and knew nothing about the prototype or its ranking. The questions have no names from the code. I read them and never tried the prototype on them.
- Every question is asked once with `claude-sonnet-5-6` and twice with `claude-haiku-5-5`, in 3 arms: 243 sessions of `claude -p`, three at once, arms in turn.

| Arm | Set-up                                                                                                                           |
| --- | -------------------------------------------------------------------------------------------------------------------------------- |
| a   | Codemap of this branch, `codemap agents install --agent claude-code` with its MCP server, and the prototype as a second server   |
| b   | no code tool                                                                                                                     |
| c   | CodeGraph 1.6.7 as it installs itself: `codegraph install --target=claude --yes --init`, with its MCP server and its prompt hook |

- Every arm has Bash, Read, Grep, Glob, Skill and ToolSearch. No subagents, no web, no editing. Each arm has its own clones and can't see the other arms, the answers, the logs or the home folder.

## How an answer is judged

- The agent names one function for each role, as `path#function`. A script compares path and name with the key. It doesn't get the arm.
- **Right:** the function is in the key. Everything else, also no answer and more than 10 minutes, isn't.
- The script lists all answers that aren't in the key, without their arm. I read each in the code. If it fills the role as honestly as the key, it is added for all arms and written down below. The numbers with the first key are given too.

## Limits

Build it if 1, 2 and 3 hold. **Draws:** the 27 questions are drawn 10,000 times with replacement.

1. **Better than nothing, Haiku:** a names at least 8 percentage points more functions right than b, and is ahead of b in at least 90 % of the draws.
2. **No harm, Sonnet:** a names at most 2 functions fewer right than b, and its median of tokens is at most 10 % higher.
3. **Agents ask it:** at least two thirds of the runs of arm a call `understand`.
4. **Second way in:** if 1 fails, it still counts as held if a names at least as many right as b with both models, and its median of tokens is at least 20 % lower with both.

**Against CodeGraph:** a is "as good" if it names at least as many functions right as c with both models together, and its median of tokens isn't higher with either. This doesn't decide about building, but it says how far there is to go.

The runner stops at 20 US dollars at list prices.

## Result, 29 December 2026

**Limit 1 fails, and so does the second way in. The tool isn't built.** All 243 sessions ended with an answer, for 12.95 US dollars at list prices, with Claude Code 2.1.358.

| Haiku                 | a: prototype | b: no tool | c: CodeGraph |
| --------------------- | ------------ | ---------- | ------------ |
| Right functions       | 177 of 184   | 183 of 184 | 183 of 184   |
| Questions fully right | 48 of 54     | 53 of 54   | 53 of 54     |
| Tokens, median        | 138,994      | 171,346    | 212,581      |
| Calls, median         | 5            | 8          | 5            |
| Seconds, median       | 13           | 15         | 15           |
| US dollars, all       | 0.36         | 0.40       | 0.55         |

| Sonnet                | a: prototype | b: no tool | c: CodeGraph |
| --------------------- | ------------ | ---------- | ------------ |
| Right functions       | 92 of 92     | 92 of 92   | 92 of 92     |
| Questions fully right | 27 of 27     | 27 of 27   | 27 of 27     |
| Tokens, median        | 100,343      | 118,368    | 157,254      |
| Calls, median         | 3            | 5          | 3            |
| Seconds, median       | 13           | 14         | 14           |
| US dollars, all       | 2.98         | 3.66       | 4.99         |

| Limit                                                                     | Measured                                           |       |
| ------------------------------------------------------------------------- | -------------------------------------------------- | ----- |
| 1. Haiku: 8 points more right than b                                      | 3 points fewer, ahead in 0 % of the draws          | fails |
| 2. Sonnet: at most 2 fewer right than b, at most 10 % more tokens         | the same, 15 % fewer                               | holds |
| 3. Two thirds of the runs of a ask                                        | 81 of 81                                           | holds |
| 4. Second way in: as many right as b, 20 % fewer tokens, with both models | Haiku 6 fewer right, 19 % fewer; Sonnet 15 % fewer | fails |

**Against CodeGraph** the prototype isn't "as good": 269 functions right, not 275. It needs 35 % (Haiku) and 36 % (Sonnet) fewer tokens at the median.

I read all 9 answers that aren't in the key. None fills its role as well as the key, so the key stays as it was. A second script gave the same scores. No log names the answers or another arm.

### What it shows

- **The questions were too easy.** Without any tool Sonnet had everything right and Haiku all but one. So the trial can show harm, but no gain in right answers. The questions weren't tried without a tool first, and each role was described so closely that it helped the search.
- **A good list ends the search too early.** This was counted after the run. Where an answer of `understand` named the right function, Haiku gave it in 140 of 142 cases. Where it didn't, in 37 of 42. In the other five it gave a function nearby, or none. Six functions fewer than b can still be chance: that comes up in 6 % of 10,000 shuffles of the arms.
- **Fewer tokens than without a tool:** chance explains the gap at the median for Haiku in 2 % of the shuffles, for Sonnet in 12 %.
- **Three sentences at the start make agents ask,** in all 81 runs. That is worth trying for [#766](https://github.com/stainless-code/codemap/issues/766). Asking more often didn't make the answers better here, nor in [#790](https://github.com/stainless-code/codemap/issues/790).
- 13 of 101 calls failed, 12 of them from Haiku. All of them gave the words as one text and not as a list. A tool should take both.

**Not covered:** vague questions without described roles, larger projects, other hosts, and tasks that change code.
