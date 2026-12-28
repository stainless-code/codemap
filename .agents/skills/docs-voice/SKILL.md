---
name: docs-voice
description: How to write the public Codemap docs (`apps/docs`), the README and the npm description. Use when writing or changing a page, a title, a description, the home page, a comparison with another tool, or the navigation.
---

# Docs voice

The reader changes code for a living, has never heard of our words, and often reads English as a second language. An agent may read the page for them.

`bun run docs:content` checks what a script can check: lengths, word list, sentences, commands, recipes, navigation. Its rules are in [`content-rules.ts`](../../../apps/docs/scripts/content-rules.ts), and this page doesn't repeat them. General rules against machine prose are in [`unslop`](../unslop/SKILL.md). Two of them are for essays and not for docs: "Use I" and "Let some mess in".

## Every page

- **Start with the reader's question or problem,** in their words. Then the shortest command that answers it, then its real output, then what the output means.
- **One page, one job.** The title says what the reader gets. The name of a feature is not a title.
- **Short sentences, common words.** Explain a word of ours the first time, or do without it.
- **A real command with real output beats an adjective.** Run every command with the version you write about, in a project that readers can clone, and name project and commit.
- **Show the shortest way.** A command before a recipe, a recipe before SQL. SQL only where nothing shorter answers.
- **`seo.title` is for search results,** in the words that people search for. The title on the page stays the reader's question.
- **The description is an answer, not a list of topics.** It is the text in search results and in `llms.txt`. Don't repeat it in the first sentence, because the page shows it above.
- **Say what doesn't work,** where the reader needs it. Other tools belong on the comparison page and in Languages and limits, not in a guide.
- **Say once that Codemap measures and the reader decides,** in the tenets and the introduction. Don't end other pages with it.
- **Show what Codemap can do.** A new command or recipe that answers a question of its own needs a place in a guide, not only in the reference.

## Languages

Codemap is meant to support more languages.

- Headlines, titles, descriptions, addresses, navigation and share pictures don't tie it to one. A page that is about one language may name it.
- What works today stands as a plain fact in one clearly visible place on the home page, in the introduction and in Languages and limits, and starts with "Today:". Never hide it.
- No promise and no date for another language.

## Claims

- A sentence of the README, the home page or the comparison with a number, a comparison, or a word such as "all", "never" or "nothing" needs a row in [`docs/claims.md`](../../../docs/claims.md). Change a claim, change its row. `docs:content` checks it.
- Every number needs a line in [`docs/benchmark.md` § Numbers on the website](../../../docs/benchmark.md#numbers-on-the-website) with source, version and date. Without a line, it goes.
- Nothing that says or suggests that agents answer better, faster or cheaper with Codemap, and nothing about saved tokens or fewer tool calls. Our own trials with agents didn't show it.
- No popularity, no praise ("fast", "powerful", "production-grade"). Give the measured time of a whole command.
- What Codemap decides and what it leaves to the user: [`product-tenets`](../product-tenets/SKILL.md).

## Other tools

Say what each tool is made for, and where it is better than Codemap. Check it in the tool's source or docs, with version and date. Compare with tools that answer questions about code: linters for unused code, code indexes for agents, language servers, text search. Don't copy their texts.

## Fixed texts

| What                                        | Text                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Headline                                    | What breaks if I change this function?                                                          |
| Title of the home page in search results    | Codemap: code impact analysis for developers and AI agents                                      |
| Description of the site and the npm package | in [`blume.config.ts`](../../../apps/docs/blume.config.ts) and `package.json`, the same in both |
| Experimental                                | "The API may change between minor releases, so pin your version." Only in the quickstart        |
| Names                                       | Codemap in text, `codemap` for the command, `@stainless-code/codemap` for the package           |

## Structure

- [`navigation.ts`](../../../apps/docs/navigation.ts) is the one list of pages. A page is in it exactly once.
- A page that moves or goes gets a line in [`redirects.ts`](../../../apps/docs/redirects.ts). `guides/gates.mdx` and `guides/search.mdx` keep file and address, and `/install.sh` and `/install.ps1` never move: released versions and other sites point there.
- A new setting or variable needs a line in [`reference/config.mdx`](../../../apps/docs/content/reference/config.mdx), and a new MCP tool a text in [`tool-notes.ts`](../../../apps/docs/scripts/tool-notes.ts). `docs:content` compares both with the code.
- The recipe catalog, the tables for SQL and the MCP tools are generated, between `{/* generated: … */}` and `{/* end */}`. Change [`recipe-questions.ts`](../../../apps/docs/scripts/recipe-questions.ts), [`table-notes.ts`](../../../apps/docs/scripts/table-notes.ts) or the recipe file, then run `bun run docs:generate`. A new recipe or table without a text there fails `docs:content`.
- A table with the column `Field` or `JSON` in the pages about commands and the index is compared with real answers, in [`real-answers.ts`](../../../apps/docs/scripts/real-answers.ts). Write `coverage.coverage`, not `coverage`, when the value is inside of an object.
- A new command or option needs a heading or a line in [`reference/cli.mdx`](../../../apps/docs/content/reference/cli.mdx). `docs:content` compares the page with `--help`.
- No sidebar icon on a page, unless every page of its group has one.
- Nothing about how this repository works inside: [`consumer-surfaces`](../../rules/consumer-surfaces.md).

## Before you commit

```bash
bun run docs:api
bun run docs:content && bun run docs:validate -- --strict && bun run docs:check -- --isolated && bun run docs:build && bun run docs:audit
```

Then read the built page once as a stranger. `oxfmt` doesn't format `content/**`, because it breaks the `:::` notes.
