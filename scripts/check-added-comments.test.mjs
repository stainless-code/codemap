import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const SCRIPT = join(import.meta.dirname, "check-added-comments.mjs");

let repo = "";

function git(...args) {
  const result = spawnSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
    { cwd: repo, encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(result.stderr);
}

function write(files) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  }
}

function commit(files) {
  write(files);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "files");
}

function check(base = "main") {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [SCRIPT, "--base", base],
    { cwd: repo, encoding: "utf8" },
  );
  return { status, output: stdout + stderr };
}

function checkChange(before, after) {
  commit({ "src/index.ts": "export {};\n", ...before });
  git("checkout", "-q", "-b", "change");
  commit(after);
  return check();
}

function expectPass({ status, output }) {
  expect(output).toStartWith("No unwanted new comments");
  expect(status).toBe(0);
}

function expectFlags({ status, output }, ...places) {
  expect(output.match(/^(?:src|scripts)\/\S+:\d+(?=: )/gm) ?? []).toEqual(
    places,
  );
  expect(status).toBe(1);
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "codemap-added-comments-"));
  git("init", "-q", "-b", "main");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("new comments", () => {
  it("names the place, the text and what to do instead", () => {
    const result = checkChange(
      {},
      { "src/a.ts": "const a = 1;\n\n// Adds one.\nconst b = a + 1;\n" },
    );
    expectFlags(result, "src/a.ts:3");
    expect(result.output).toContain("src/a.ts:3: Adds one.\n  Say it with a");
  });

  it("covers all four extensions, tests too", () => {
    const text = "// Adds one.\n";
    expectFlags(
      checkChange(
        {},
        {
          "scripts/a.test.mjs": text,
          "scripts/b.js": text,
          "src/c.test.ts": text,
          "src/d.mts": text,
        },
      ),
      "scripts/a.test.mjs:1",
      "scripts/b.js:1",
      "src/c.test.ts:1",
      "src/d.mts:1",
    );
  });

  it("leaves other folders and file types alone", () => {
    expectPass(
      checkChange(
        {},
        { "apps/a.ts": "// Adds one.\n", "src/a.css": "/* Adds one. */\n" },
      ),
    );
  });

  it("sees changes that are not committed", () => {
    commit({ "src/a.ts": "const a = 1;\n" });
    write({ "src/a.ts": "// Adds one.\nconst a = 1;\n" });
    expectFlags(check(), "src/a.ts:1");
  });

  it("ignores what the base branch added since", () => {
    commit({ "src/a.ts": "// Old words.\n", "src/b.ts": "const b = 1;\n" });
    git("checkout", "-q", "-b", "change");
    commit({ "src/b.ts": "const b = 2;\n" });
    git("checkout", "-q", "main");
    commit({ "src/a.ts": "const a = 1;\n" });
    git("checkout", "-q", "change");
    expectPass(check());
  });

  it("does not read strings, templates and JSX text as comments", () => {
    expectPass(
      checkChange(
        {},
        {
          "src/a.ts":
            'const a = "// one"; const b = `\n// two\n/* three */ ${a}`;\n',
          "src/b.js": "const c = <p>// four /* five */</p>;\n",
        },
      ),
    );
  });

  it("judges the comment below a hashbang on its own", () => {
    const hashbang = "#!/usr/bin/env -S bun --smol\n";
    const result = checkChange(
      {},
      {
        "scripts/a.mjs": hashbang,
        "scripts/b.mjs": `${hashbang}// Adds one.\n`,
      },
    );
    expectFlags(result, "scripts/b.mjs:2");
    expect(result.output).toContain("scripts/b.mjs:2: Adds one.\n");
  });

  it("finds a comment inside a template expression", () => {
    expectFlags(
      checkChange({}, { "src/a.ts": "const a = `${/* Adds one. */ 1}`;\n" }),
      "src/a.ts:1",
    );
  });
});

describe("comments that the base has already", () => {
  const LONG = "// The first half of it\n// and the second half. More.\n";

  it("lets a comment move to another file", () => {
    expectPass(
      checkChange(
        { "src/a.ts": `${LONG}const a = 1;\n` },
        { "src/a.ts": "const a = 1;\n", "src/b.ts": `${LONG}const b = 1;\n` },
      ),
    );
  });

  it("lets a file get another name", () => {
    commit({ "src/a.ts": `${LONG}const a = 1;\n` });
    git("checkout", "-q", "-b", "change");
    git("mv", "src/a.ts", "src/renamed.ts");
    commit({});
    expectPass(check());
  });

  it("lets a comment change its line breaks and its kind", () => {
    expectPass(
      checkChange(
        { "src/a.ts": `${LONG}const a = 1;\n` },
        {
          "src/a.ts":
            "/**\n * The first\n * half of it and the second\n * half. More.\n */\nconst a = 1;\n",
        },
      ),
    );
  });

  it("lets a comment lose a sentence", () => {
    expectPass(
      checkChange(
        { "src/a.ts": `${LONG}const a = 1;\n` },
        {
          "src/a.ts":
            "// The first half of it and the second half.\nconst a = 1;\n",
        },
      ),
    );
  });

  describe("a sentence that got shorter", () => {
    const shorten = (text, file = "src/a.ts") =>
      checkChange(
        { "src/a.ts": "// Reads the old rows, then the new ones.\n" },
        { [file]: `// ${text}\n` },
      );

    it("passes when it only lost words", () => {
      expectPass(shorten("Reads the rows, then the new ones."));
    });

    it("passes in a file that got another name", () => {
      const code = "export const rows = [1, 2, 3];\n".repeat(5);
      commit({
        "src/a.ts": `// Reads the old rows, then the new ones.\n${code}`,
      });
      git("checkout", "-q", "-b", "change");
      git("mv", "src/a.ts", "src/renamed.ts");
      commit({
        "src/renamed.ts": `// Reads the rows, then the new ones.\n${code}`,
      });
      expectPass(check());
    });

    it("is flagged with one word replaced", () => {
      expectFlags(
        shorten("Reads the old rows, then the new lines."),
        "src/a.ts:1",
      );
    });

    it("is flagged with its words in another order", () => {
      expectFlags(shorten("Reads the new rows."), "src/a.ts:1");
    });

    it("is flagged in another file", () => {
      expectFlags(
        shorten("Reads the rows, then the new ones.", "src/b.ts"),
        "src/b.ts:1",
      );
    });
  });

  it("flags only the sentence with other words", () => {
    const result = checkChange(
      { "src/a.ts": `${LONG}const a = 1;\n` },
      { "src/a.ts": `${LONG.replace("More", "Less")}const a = 1;\n` },
    );
    expectFlags(result, "src/a.ts:1");
    expect(result.output).toContain("src/a.ts:1: Less.\n");
  });

  it("does not count the same words in code or a string", () => {
    expectFlags(
      checkChange(
        { "src/a.ts": 'const a = "Adds one.";\n' },
        { "src/a.ts": 'const a = "Adds one.";\n// Adds one.\n' },
      ),
      "src/a.ts:2",
    );
  });

  it("keeps a comment behind code apart from the line below", () => {
    expectPass(
      checkChange(
        { "src/a.ts": "const a = 1; // One\n\n// Two\nconst b = 2;\n" },
        { "src/a.ts": "const a = 1; // One\n// Two\nconst b = 2;\n" },
      ),
    );
  });
});

describe("comments that may be added", () => {
  const passes = (file, text) => expectPass(checkChange({}, { [file]: text }));
  const flags = (file, text, ...places) =>
    expectFlags(checkChange({}, { [file]: text }), ...places);

  it("a link or an issue number", () => {
    passes(
      "src/a.ts",
      "// Order matters: https://example.com/spec\nf();\n// Order matters (#12).\ng();\n",
    );
  });

  it("legal text", () => {
    passes(
      "src/a.ts",
      "// SPDX-License-Identifier: MIT\n\n/* Copyright Someone */\n\n// Licensed under MIT.\n",
    );
  });

  it("a surprise from outside that is named", () => {
    passes(
      "src/a.ts",
      "// External: Windows keeps the file open.\nf();\n/**\n * External: Git writes a lock.\n */\ng();\n",
    );
  });

  it("not External without a name, or further back", () => {
    flags(
      "src/a.ts",
      "// External:\nf();\n// It is External: Windows.\n",
      "src/a.ts:1",
      "src/a.ts:3",
    );
  });

  it("directives that need no reason", () => {
    passes(
      "src/a.ts",
      '// @ts-check\n/// <reference types="bun" />\n// prettier-ignore\nf();\n// oxfmt-ignore\nconst a = /* @__PURE__ */ f();\n/* eslint-enable no-console */\n',
    );
  });

  it("suppressions with a reason", () => {
    passes(
      "src/a.ts",
      "// eslint-disable-next-line no-console -- status goes to stderr\nf();\n// oxlint-disable-next-line no-console -- same\nf();\n// oxlint-disable-next-line no-console -- `log` is the output\nf();\n// @ts-expect-error: the types lack it\nf();\n",
    );
  });

  it("not suppressions without a reason", () => {
    const result = checkChange(
      {},
      {
        "src/a.ts":
          "// eslint-disable-next-line no-console\nf();\n// @ts-expect-error\nf();\n// @ts-ignore\nf();\n",
      },
    );
    expectFlags(result, "src/a.ts:1", "src/a.ts:3", "src/a.ts:5");
    expect(result.output.match(/Give the reason/g)).toHaveLength(3);
  });

  it("not the text around a directive", () => {
    flags(
      "src/a.ts",
      "// Adds one.\n// prettier-ignore\n// Adds two.\nf();\n",
      "src/a.ts:1",
      "src/a.ts:3",
    );
  });

  it("type tags in JavaScript, not in TypeScript", () => {
    const text = "/** @param {string} a */\nfunction f(a) {}\n";
    expectFlags(
      checkChange({}, { "scripts/a.mjs": text, "scripts/b.ts": text }),
      "scripts/b.ts:1",
    );
  });

  it("not a doc comment without type tags in JavaScript", () => {
    flags(
      "scripts/a.mjs",
      "/** Adds one. */\nfunction f() {}\n",
      "scripts/a.mjs:1",
    );
  });

  it("TODO and FIXME only with a link", () => {
    const result = checkChange(
      {},
      {
        "src/a.ts":
          "// TODO(#12): drop it\nf();\n// External: TODO: drop it\nf();\n// External: FIXME: drop it\n",
      },
    );
    expectFlags(result, "src/a.ts:3", "src/a.ts:5");
    expect(result.output).toContain("Open an issue");
  });
});

describe("doc comments of the public API", () => {
  const ENTRY = `export * from "./api";
export { inner as outer } from "./inner.js";
import { Later } from "./folder";
export type { Later };
`;
  const flagsIn = (files, ...places) =>
    expectFlags(
      checkChange({}, { "src/index.ts": ENTRY, ...MODULES, ...files }),
      ...places,
    );
  const MODULES = {
    "src/api.ts": "export {};\n",
    "src/inner.ts": "export function inner() {}\n",
    "src/folder/index.ts": "export interface Later {}\n",
  };

  it("passes on what the entry exports, directly or through other files", () => {
    expectPass(
      checkChange(
        {},
        {
          "src/index.ts": ENTRY,
          "src/api.ts":
            "/** Adds one. */\nexport const add = 1;\n/** Type of it. */\ntype Kind = 1;\n/** Same again. */\nexport type { Kind };\n",
          "src/inner.ts":
            "/** Adds two. */\nfunction own() {}\nexport { own as inner };\n",
          "src/folder/index.ts":
            "/** Adds three. */\nexport interface Later {\n  /** Adds four. */\n  four: 4;\n}\n",
        },
      ),
    );
  });

  it("passes when the entry exports it from .mts and .mjs files", () => {
    expectPass(
      checkChange(
        {},
        {
          "src/index.ts":
            'export * from "./one.mjs";\nexport * from "./two.mjs";\n',
          "src/one.mts": "/** Adds one. */\nexport const one = 1;\n",
          "src/two.mjs": "/** Adds two. */\nexport const two = 2;\n",
        },
      ),
    );
  });

  it("flags what the entry does not export", () => {
    flagsIn(
      {
        "src/inner.ts":
          "export function inner() {}\n/** Adds one. */\nexport function other() {}\n",
        "src/api.ts": "/** Adds two. */\nfunction own() {}\n",
        "src/unused.ts": "/** Adds three. */\nexport function add() {}\n",
      },
      "src/api.ts:1",
      "src/inner.ts:2",
      "src/unused.ts:1",
    );
  });

  it("flags private members and what is inside a function", () => {
    flagsIn(
      {
        "src/api.ts": `export class Api {
  /** Adds one. */
  one = 1;
  /** Adds two. */
  private two = 2;
  /** Adds three. */
  #three = 3;
  /** Adds four. */
  static {}
  four() {
    /** Adds five. */
    const five = 5;
  }
}
`,
      },
      "src/api.ts:4",
      "src/api.ts:6",
      "src/api.ts:8",
      "src/api.ts:11",
    );
  });

  it("flags a line comment there", () => {
    flagsIn(
      { "src/api.ts": "// Adds one.\nexport const add = 1;\n" },
      "src/api.ts:1",
    );
  });
});

describe("what cannot be checked", () => {
  it("fails without a common commit", () => {
    commit({ "src/a.ts": "const a = 1;\n" });
    git("checkout", "-q", "--orphan", "change");
    commit({ "src/a.ts": "const a = 2;\n" });
    const { status, output } = check();
    expect(output).toStartWith("No common commit of main and HEAD.");
    expect(status).toBe(1);
  });

  it("fails without the base", () => {
    commit({ "src/a.ts": "const a = 1;\n" });
    const { status, output } = check("origin/main");
    expect(output).toStartWith("No common commit of origin/main and HEAD.");
    expect(status).toBe(1);
  });

  it("names a file that does not parse and still checks the others", () => {
    const { status, output } = checkChange(
      {},
      { "src/a.ts": "const = 1;\n", "src/b.ts": "// Adds one.\n" },
    );
    expect(output).toContain("src/a.ts: does not parse");
    expect(output).toContain("src/b.ts:1: Adds one.");
    expect(status).toBe(1);
  });
});
