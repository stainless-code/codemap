import { describe, expect, it } from "bun:test";

import {
  claimProblems,
  commandProblems,
  fieldProblems,
  guideWords,
  headProblems,
  linksIn,
  nextVersion,
  optionProblems,
  proseProblems,
  referenceProblems,
  runnerProblems,
  textsInSource,
  versionProblems,
} from "../apps/docs/scripts/content-rules.ts";

const page = (parts) => ({
  route: "/start/example",
  title: "Install it and ask a question",
  description:
    "Try it on your project without installing it, then install it and ask who uses one of your functions.",
  body: "",
  ...parts,
});

const cli = {
  help: "codemap [--full] [--files <paths>]",
  commands: new Map([
    ["impact", "--direction <d> --depth <N>"],
    ["query", "--recipe <id> --params <k=v> --json --print-sql"],
    ["query batch", "--file <path>"],
    ["apply", "--dry-run --yes"],
    ["rename", "--kind <k>"],
    ["deprecated", ""],
  ]),
  recipes: [{ id: "find-call-sites", params: ["callee", "row_limit"] }],
};
const commands = (...lines) =>
  commandProblems(page({ body: ["```bash", ...lines, "```"].join("\n") }), cli);

describe("titles and descriptions", () => {
  it("accepts a page that fits", () => {
    expect(headProblems(page())).toEqual([]);
  });

  it("finds a length that doesn't fit, also in the title for search engines", () => {
    expect(headProblems(page({ title: "CLI" }))).toHaveLength(1);
    expect(headProblems(page({ seoTitle: "CLI" }))).toHaveLength(1);
    expect(headProblems(page({ description: "Short." }))).toHaveLength(1);
  });

  it("finds a title that names one language", () => {
    const title = "Find all callers of a TypeScript function";
    expect(headProblems(page({ title }))).toEqual([
      "title or description names TypeScript: Codemap isn't made for one language",
    ]);
  });
});

describe("wording", () => {
  const prose = (body) => proseProblems(page({ body }));

  it("finds dashes, arrows and unclear words", () => {
    expect(prose("One — two → three.")).toEqual([
      "1 long dashes in the text",
      "1 arrows (→) in the text",
    ]);
    expect(prose("The blast radius of a Surface.")).toEqual([
      "words that need an explanation: blast radius, surface",
    ]);
  });

  it("doesn't read code, link targets and table rows as sentences", () => {
    expect(
      prose(
        `Run \`a — b\` or [this](/blast-radius).\n\n\`\`\`bash\na → b — c\n\`\`\`\n\n| ${"word ".repeat(50)} |`,
      ),
    ).toEqual([]);
  });

  it("counts the words of a sentence and of a paragraph", () => {
    expect(prose(`${"word ".repeat(35)}.`)).toEqual([]);
    expect(prose(`${"word ".repeat(36)}.`)).toHaveLength(1);
    expect(prose("Five words are in here. ".repeat(18))).toEqual([]);
    expect(prose("Five words are in here. ".repeat(19))).toHaveLength(1);
    expect(prose("- Five words are in here.\n".repeat(19))).toEqual([]);
    expect(guideWords(page({ body: "Two words.\n\n## And three" }))).toBe(4);
  });
});

describe("commands", () => {
  it("accepts what the program has", () => {
    expect(
      commands(
        "$ npx codemap impact save --direction up --depth 1  # --who",
        "codemap query --recipe find-call-sites --params callee=save,row_limit=5 | jq --raw",
        "codemap query batch --file a.json",
        "codemap rename a b --dry-run",
        "codemap deprecated --json",
        "codemap --full --root app",
        "codemap <command> --help",
        "codemap: this project pins 0.16.0",
      ),
    ).toEqual([]);
  });

  it("finds a command, an option, a recipe or a parameter that doesn't exist", () => {
    expect(commands("codemap audit")).toEqual([
      'no command "audit": codemap audit',
    ]);
    expect(commands("codemap impact a \\", "  --level 1")).toEqual([
      '"impact" has no --level: codemap impact a --level 1',
    ]);
    expect(commands("codemap query --recipe callers")).toEqual([
      'no recipe "callers": codemap query --recipe callers',
    ]);
    expect(
      commands("codemap query --recipe find-call-sites --params name=a"),
    ).toEqual([
      'the recipe "find-call-sites" has no parameter "name": codemap query --recipe find-call-sites --params name=a',
    ]);
  });

  it("reads commands in the text and in tables too", () => {
    const body = "| Who? | `codemap impakt <name>` |";
    expect(commandProblems(page({ body }), cli)).toHaveLength(1);
  });

  it("wants npx after an install into the project", () => {
    const install =
      "```package-install\nnpm i -D @stainless-code/codemap\n```\n";
    const use = (line) => `\n\`\`\`bash\n${line}\n\`\`\`\n`;
    const problems = (body) => runnerProblems(page({ body }));
    for (const command of [
      "npm install --save-dev",
      "pnpm add -D",
      "yarn add -D",
      "bun add -d",
    ]) {
      const body = `\`\`\`bash\n${command} @stainless-code/codemap\n\`\`\`\n`;
      expect(problems(body + use("codemap impact a"))).toHaveLength(1);
    }
    const global = "```bash\nnpm i -g @stainless-code/codemap\n```\n";
    expect(problems(global + use("codemap impact a"))).toEqual([]);
    expect(problems(install + use("npx codemap impact a"))).toEqual([]);
    expect(problems(use("codemap impact a") + install)).toEqual([]);
    expect(problems(install + use("codemap impact a"))).toHaveLength(1);
  });
});

it("finds a version that isn't released with the site", () => {
  const body = "It needs [Codemap](/start/quickstart) 0.17 or later.";
  expect(versionProblems(page({ body }), "0.16.0")).toEqual([
    "needs Codemap 0.17, but 0.16.0 comes next",
  ]);
  expect(versionProblems(page({ body }), "0.17.0")).toEqual([]);
  expect(versionProblems(page({ body }), "1.0.0")).toEqual([]);
});

it("collects the pages that a text links to", () => {
  const body =
    '[a](/guides/gates#start) <Card href="/agents">\n```\n[b](/not/this)\n```';
  expect(linksIn(body)).toEqual(["/guides/gates", "/agents"]);
});

it("works out the next version from the changesets", () => {
  const changeset = (bump) => `---\n"@stainless-code/codemap": ${bump}\n---\n`;
  const next = (...bumps) => nextVersion("0.15.2", bumps.map(changeset));
  expect(next()).toBe("0.15.2");
  expect(next("patch")).toBe("0.15.3");
  expect(next("patch", "minor")).toBe("0.16.0");
  expect(next("minor", "major")).toBe("1.0.0");
});

describe("queries", () => {
  it("finds an option after the SQL, where it has no effect", () => {
    expect(commands('codemap query --json "SELECT 1"')).toEqual([]);
    expect(commands('codemap query "SELECT 1" --json')).toEqual([
      '--json has no effect after the SQL: codemap query "SELECT 1" --json',
    ]);
  });
});

describe("the page of all commands", () => {
  const help = (...options) =>
    ["Usage: …", ...options.map((option) => `  ${option}  Text`)].join("\n");
  const problems = (body) =>
    referenceProblems(page({ body }), {
      help: help("--full"),
      commands: new Map([
        ["impact", help("--depth <N>", "--help, -h")],
        ["deprecated", help()],
        ["version", help()],
      ]),
      recipes: [],
    });
  const complete =
    "`codemap version`\n\n## codemap\n--full --with-clones\n\n## impact\n--depth\n\n## Others\n`codemap deprecated`";

  it("accepts a page with every command and option", () => {
    expect(problems(complete)).toEqual([]);
  });

  it("finds a missing option, command and short name", () => {
    expect(problems(complete.replace("--depth", "--deep"))).toEqual([
      "impact doesn't name --depth",
    ]);
    expect(problems(complete.replace("## impact", "## other"))).toEqual([
      "no heading for the command impact",
    ]);
    expect(problems(complete.replace("codemap deprecated", ""))).toHaveLength(
      1,
    );
  });
});

describe("options that no command has", () => {
  const table = (cell) =>
    `\`codemap deprecated\`\n\n## codemap\n--full --with-clones\n\n## impact\n\n| Option | Meaning |\n| --- | --- |\n| \`--depth <N>\` | Steps |\n| ${cell} | Text |\n`;
  const reference = {
    help: "  --full  Text",
    commands: new Map([
      ["impact", "  --depth <N>  Text"],
      ["deprecated", ""],
    ]),
    recipes: [],
  };

  it("finds one in the table of a command", () => {
    const problems = (cell) =>
      referenceProblems(page({ body: table(cell) }), reference);
    expect(problems("`--depth 0`")).toEqual([]);
    expect(problems("`--frobnicate <N>`")).toEqual([
      "impact has no --frobnicate",
    ]);
    expect(problems("`--full`")).toEqual(["impact has no --full"]);
  });

  it("finds one in the text of any page, and leaves those of Git alone", () => {
    const problems = (body) => optionProblems(page({ body }), reference);
    expect(problems("Use `--depth 1`, or `git clone --filter=x`.")).toEqual([]);
    expect(problems("Use `--frobnicate`.")).toEqual([
      "no command has --frobnicate",
    ]);
  });
});

describe("fields of a JSON answer", () => {
  const answers = [{ summary: { tests: 1, coverage: { coverage: "full" } } }];
  const problems = (field, text) =>
    fieldProblems(
      page({
        body: `## affected\n\n| Field | Meaning |\n| --- | --- |\n| \`${field}\` | ${text} |\n`,
      }),
      { heading: "affected", at: ["summary"], answers },
    );

  it("accepts fields that an answer has", () => {
    expect(problems("tests", "How many")).toEqual([]);
    expect(problems("coverage.coverage", "`full` or `partial`")).toEqual([]);
    expect(problems("coverage", "`coverage` is `full`")).toEqual([]);
  });

  it("finds a field that no answer has, and an object told as a value", () => {
    expect(problems("test_count", "How many")).toEqual([
      "no answer has the field test_count (affected)",
    ]);
    expect(problems("coverage", "`full` or `partial`")).toEqual([
      "coverage is an object with coverage, and the text names none of them (affected)",
    ]);
  });
});

describe("parts of a page that come from elsewhere", () => {
  it("leaves the tables of a generated part to the recipe files", () => {
    const table = "| `a` | a — b |";
    const part = `{/* generated: catalog */}\n${table}\n{/* end */}`;
    expect(proseProblems(page({ body: table }))).toHaveLength(1);
    expect(proseProblems(page({ body: part }))).toEqual([]);
    expect(
      proseProblems(page({ body: part.replace(table, "a — b") })),
    ).toHaveLength(1);
  });

  it("knows a recipe that the page itself shows", () => {
    const body = (file) =>
      `Save it as \`${file}\`:\n\n\`\`\`bash\ncodemap query --recipe long-files\n\`\`\``;
    const check = (file) => commandProblems(page({ body: body(file) }), cli);
    expect(check(".codemap/recipes/long-files.sql")).toEqual([]);
    expect(check(".codemap/recipes/other.sql")).toHaveLength(1);
  });
});

describe("claims", () => {
  const list = `# Claims

- [\`a.test.ts\`](../a.test.ts) checks "finds all callers"
  - It finds **every** caller.
  - | \`tool\` | 157 ms |
- [Measured](./numbers.md#in-short-2026)
  - \`rg\` is seven times faster.
`;
  const text =
    "It finds **every** caller. `rg` is seven times faster.\n\n| `tool` | 157 ms |\n";
  const files = {
    "../a.test.ts": 'it("finds all callers", () => {})',
    "./numbers.md": "## In short, 2026\n",
  };
  const problems = (body, rows = list, proofs = files) =>
    claimProblems(new Map([["README.md", body]]), rows, (path) => proofs[path]);

  it("accepts a text whose claims all have a row", () => {
    expect(problems(text)).toEqual([]);
  });

  it.each([
    "`exhausted` means that nothing was left out.",
    "In a new worktree of n8n it takes 8 s instead of almost 3 minutes.",
    "The first command in a new worktree takes a few seconds.",
    "`rg` is about twenty times faster.",
    "Questions in **one SQL round-trip** instead of 3–5 file reads.",
  ])("finds a claim without a row: %s", (claim) => {
    expect(problems(`${text}\n${claim}`)).toEqual([
      `README.md: no proof for "${claim.replaceAll("*", "")}". Add a row with its proof to docs/claims.md`,
    ]);
  });

  it("finds a changed number, in a sentence and in a table", () => {
    expect(problems(text.replace("seven", "nine"))).toEqual([
      'no text says this any more: "`rg` is seven times faster."',
      'README.md: no proof for "`rg` is nine times faster.". Add a row with its proof to docs/claims.md',
    ]);
    expect(problems(text.replace("157", "17"))).toHaveLength(2);
  });

  it("finds a claim in a comment of an example, not in its code", () => {
    const example = (comment) =>
      `${text}\n\`\`\`bash\nrun --all 3 # ${comment}\n\`\`\``;
    expect(problems(example("in memory"))).toEqual([]);
    expect(problems(example("writes nothing"))).toHaveLength(1);
  });

  it("leaves questions, commands and conditions alone", () => {
    const other =
      "Who calls every one? Run `codemap impact a --depth 1`. If you only need lines, use it.";
    expect(problems(`${text}\n${other}`)).toEqual([]);
  });

  it("finds a proof that is gone: the file, the test or the heading", () => {
    expect(
      problems(text, list, { ...files, "../a.test.ts": undefined }),
    ).toEqual(["a proof is gone: ../a.test.ts"]);
    expect(problems(text, list, { ...files, "../a.test.ts": "" })).toEqual([
      'a proof is gone: "finds all callers" in ../a.test.ts',
    ]);
    expect(problems(text, list, { ...files, "./numbers.md": "" })).toEqual([
      "a proof is gone: ./numbers.md#in-short-2026",
    ]);
  });

  it("wants a link in each row", () => {
    const rows = list.replace("[Measured](./numbers.md#in-short-2026)", "Sure");
    expect(problems(text, rows)).toEqual(["a row names no proof: Sure"]);
  });

  it("reads the texts of a page in its source, without its code", () => {
    const source = `---
/* All of 9 comments */
const text = \`of \${count(files)} files\`;
const facts = [{ text: "Uploads no code.", href: "/start" }];
---
<p class="lead">
  Reads your code. <b>Press one</b>
</p>
<style>a { width: 100% }</style>`;
    expect(
      textsInSource(source)
        .split("\n\n")
        .map((part) => part.trim()),
    ).toEqual([
      "of … files",
      "Uploads no code.",
      "Reads your code.",
      "Press one",
    ]);
  });
});
