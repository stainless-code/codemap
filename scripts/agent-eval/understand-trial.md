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
