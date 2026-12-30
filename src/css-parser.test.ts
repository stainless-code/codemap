import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { extractCssData, isThemeDeclaration } from "./css-parser";

describe("extractCssData importSources", () => {
  it("collects quoted and unquoted url() imports", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '@import "./a.css";\n@import url(./theme.css);\n',
      "styles.css",
    );
    expect(data.importSources.map((i) => i.source)).toContain("./a.css");
    expect(data.importSources.map((i) => i.source)).toContain("./theme.css");
  });

  it("records the real line of each @import instead of 0", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '/* header */\n\n@import "./reset.css";\n@layer base {\n  @import url(./theme.css);\n}\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([
      { source: "./reset.css", line_number: 3 },
      { source: "./theme.css", line_number: 5 },
    ]);
  });

  it("keeps one row per statement when the AST unescapes the URL", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '@import "./a\\.css";\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([{ source: "./a.css", line_number: 1 }]);
  });

  it("counts a lone CR as a line break, like Lightning CSS", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '\r@import "./a.css";\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([{ source: "./a.css", line_number: 2 }]);
  });

  it("counts CRLF, LF and form feed as one line break each", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '@import "./a.css";\r\n@import "./b.css";\f@import "./c.css";\n@import "./d.css";\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([
      { source: "./a.css", line_number: 1 },
      { source: "./b.css", line_number: 2 },
      { source: "./c.css", line_number: 3 },
      { source: "./d.css", line_number: 4 },
    ]);
  });

  it("keeps an import nested on an already-seen line", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '@import "./a.css"; @layer base { @import "./b.css"; }\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([
      { source: "./a.css", line_number: 1 },
      { source: "./b.css", line_number: 1 },
    ]);
  });

  it("emits two imports on one line once each", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '@import "./a.css"; @import url(b.css);\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([
      { source: "./a.css", line_number: 1 },
      { source: "b.css", line_number: 1 },
    ]);
  });

  it("emits a repeated import on one line once per statement", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '@import "./a.css"; @layer base { @import "./a.css"; }\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([
      { source: "./a.css", line_number: 1 },
      { source: "./a.css", line_number: 1 },
    ]);
  });

  it("emits an import Lightning CSS dropped, once at its real line", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '.a { color: red; }\n@import "./x.css";\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([{ source: "./x.css", line_number: 2 }]);
  });

  it("places the last of many imports on its own line", () => {
    const count = 2000;
    const source = Array.from(
      { length: count },
      (_, index) => `@import "./${index}.css";`,
    ).join("\r\n");
    const data = extractCssData("/proj/styles.css", source, "styles.css");
    expect(data.importSources).toHaveLength(count);
    expect(data.importSources[count - 1]).toEqual({
      source: `./${count - 1}.css`,
      line_number: count,
    });
  });
});

describe("extractCssData line numbers", () => {
  it("reports a style-rule class on its 1-based line", () => {
    const data = extractCssData(
      "/proj/styles.css",
      ".alpha { color: red; }\n\n.beta { color: blue; }\n",
      "styles.css",
    );
    expect(data.classes).toEqual([
      {
        file_path: "styles.css",
        name: "alpha",
        is_module: 0,
        line_number: 1,
      },
      { file_path: "styles.css", name: "beta", is_module: 0, line_number: 3 },
    ]);
  });

  it("reports a keyframes block on its 1-based line", () => {
    const data = extractCssData(
      "/proj/styles.css",
      "\n\n@keyframes fadeIn { from { opacity: 0; } }\n",
      "styles.css",
    );
    expect(data.keyframes).toEqual([
      { file_path: "styles.css", name: "fadeIn", line_number: 3 },
    ]);
  });

  it("places each custom property on its declaration line", () => {
    const data = extractCssData(
      "/proj/theme.css",
      ":root {\n  --color-brand: #3366cc;\n  --spacing-md: 1rem;\n}\n",
      "theme.css",
    );
    expect(data.variables).toEqual([
      {
        file_path: "theme.css",
        name: "--color-brand",
        value: "rgb(51, 102, 204)",
        scope: ":root",
        line_number: 2,
      },
      {
        file_path: "theme.css",
        name: "--spacing-md",
        value: "1rem",
        scope: ":root",
        line_number: 3,
      },
    ]);
  });

  it("places a same-named property in a later rule at that rule's line", () => {
    const data = extractCssData(
      "/proj/styles.css",
      ":root {\n  --x: 1;\n}\n.a {\n  --x: 2;\n}\n",
      "styles.css",
    );
    expect(data.variables.map((v) => v.line_number)).toEqual([2, 5]);
  });

  it("keeps @theme and declaration rows on the shared declaration line", () => {
    const data = extractCssData(
      "/proj/styles.css",
      "@theme {\n  --pad: 1px;\n}\n\n.a {\n  --pad: 2px;\n}\n",
      "styles.css",
    );
    expect(data.variables).toEqual([
      {
        file_path: "styles.css",
        name: "--pad",
        value: "1px",
        scope: "@theme",
        line_number: 2,
      },
      {
        file_path: "styles.css",
        name: "--pad",
        value: "1px",
        scope: ":root",
        line_number: 2,
      },
      {
        file_path: "styles.css",
        name: "--pad",
        value: "2px",
        scope: ":root",
        line_number: 6,
      },
    ]);
  });

  it("reports a custom property on line 1 as 1, never 0", () => {
    const data = extractCssData(
      "/proj/styles.css",
      ":root { --width: 1px; }\n",
      "styles.css",
    );
    expect(data.variables).toEqual([
      {
        file_path: "styles.css",
        name: "--width",
        value: "1px",
        scope: ":root",
        line_number: 1,
      },
    ]);
  });
});

describe("extractCssData declaration-position lines", () => {
  it("ignores `--primary:` inside a selector, claiming the rule's real declaration", () => {
    const data = extractCssData(
      "/proj/styles.css",
      ".btn--primary:hover\n{\n  --primary: red;\n}\n",
      "styles.css",
    );
    expect(data.variables.map((v) => [v.name, v.line_number])).toEqual([
      ["--primary", 3],
    ]);
  });

  it("ignores `--x:` inside an @supports condition", () => {
    const data = extractCssData(
      "/proj/styles.css",
      "@supports (--x: 9) { :root {\n  --x: 1;\n}\n}\n",
      "styles.css",
    );
    expect(data.variables.map((v) => [v.name, v.line_number])).toEqual([
      ["--x", 2],
    ]);
  });

  it("ignores `--x:` inside an @media condition", () => {
    const data = extractCssData(
      "/proj/styles.css",
      "@media (--x: 9) { :root {\n  --x: 1;\n}\n}\n",
      "styles.css",
    );
    expect(data.variables.map((v) => [v.name, v.line_number])).toEqual([
      ["--x", 2],
    ]);
  });

  it("ignores `--x:` inside an @container style() condition", () => {
    const data = extractCssData(
      "/proj/styles.css",
      "@container style(--x: 9) { :root {\n  --x: 1;\n}\n}\n",
      "styles.css",
    );
    expect(data.variables.map((v) => [v.name, v.line_number])).toEqual([
      ["--x", 2],
    ]);
  });

  it("keeps string mode across an escaped newline so fakes inside a string are ignored", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '.a {\n  content: "a\\\n--x: fake";\n  --x: 1;\n}\n',
      "styles.css",
    );
    expect(
      data.variables
        .filter((v) => v.name === "--x")
        .map((v) => [v.name, v.line_number]),
    ).toEqual([["--x", 4]]);
  });
});

describe("extractCssData raw import scan", () => {
  it("ignores an @import written inside a comment", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '/* @import "./phantom.css"; */\n@import "./real.css";\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([
      { source: "./real.css", line_number: 2 },
    ]);
  });

  it("ignores an @import written inside a string", () => {
    const data = extractCssData(
      "/proj/styles.css",
      ".a { content: \"@import './phantom2.css'\"; }\n",
      "styles.css",
    );
    expect(data.importSources).toEqual([]);
  });

  it("records an import once even when its text repeats in a comment", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '@import "./x.css";\n/* @import "./x.css"; */\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([{ source: "./x.css", line_number: 1 }]);
  });

  it("decodes a hex escape in a nested import's source", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '@layer y {\n  @import "./\\61.css";\n}\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([{ source: "./a.css", line_number: 2 }]);
  });

  it("decodes an escape in a nested import's source", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '@layer y {\n  @import "./a\\.css";\n}\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([{ source: "./a.css", line_number: 2 }]);
  });

  it("does not confuse a hex-escaped import with a plain one", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '@import "./\\61.css";\n@import "./a.css";\n',
      "styles.css",
    );
    expect(data.importSources).toEqual([
      { source: "./a.css", line_number: 1 },
      { source: "./a.css", line_number: 2 },
    ]);
  });
});

describe("extractCssData escapes and parentheses outside strings", () => {
  const parse = (source: string) =>
    extractCssData("/proj/styles.css", source, "styles.css");
  const variableLines = (source: string) =>
    parse(source).variables.map((v) => [v.name, v.line_number]);

  it.each([
    ["a quote in url()", ".a { background: url(foo\\'bar.svg); }"],
    ["a double quote in url()", '.a { background: url(foo\\"bar.svg); }'],
    ["a quote in a selector", ".a\\'b { color: red; }"],
    ["a slash before a star", ".a\\/* { color: red; }"],
    ["a quote inside an unquoted url()", ".a { background: url(a'b.svg); }"],
    ["a comment opener inside url()", ".a { background: url(//x/*); }"],
  ])("finds a later @import after %s", (_name, rule) => {
    expect(parse(`${rule} @import "./real.css";\n`).importSources).toEqual([
      { source: "./real.css", line_number: 1 },
    ]);
  });

  it("reads an escaped paren in the url() of a late @import", () => {
    expect(parse(".a {}\n@import url(./a\\).css);\n").importSources).toEqual([
      { source: "./a).css", line_number: 2 },
    ]);
  });

  it("reads a very long url() in a late @import", () => {
    const url = `data:text/css,${"a".repeat(10_000_000)}`;
    expect(
      parse(`.a {}\n@import url(${url});\n`).importSources.map(
        (row) => row.source.length,
      ),
    ).toEqual([url.length]);
  });

  it.each([
    ["an escaped paren in a selector", ".icon\\(small {\n  --x: 1;\n}\n", 2],
    [
      "an escaped paren in url()",
      ".a {\n  background: url(a\\(b);\n  --x: 1;\n}\n",
      3,
    ],
    [
      "an unbalanced paren in url()",
      ".a {\n  background: URL( a(b );\n  --x: 1;\n}\n",
      3,
    ],
  ])("keeps a variable on its own line after %s", (_name, source, line) => {
    expect(variableLines(source)).toEqual([["--x", line]]);
  });

  it("still reads a paren inside a quoted url() as text", () => {
    expect(
      variableLines('.a {\n  background: url("a)b(");\n  --x: 1;\n}\n'),
    ).toEqual([["--x", 3]]);
  });

  it("does not treat a function whose name ends in url as url()", () => {
    expect(
      variableLines("@supports myurl( (--x: 9) ) { .a {\n  --x: 1;\n} }\n"),
    ).toEqual([["--x", 2]]);
  });
});

describe("extractCssData escaped line breaks in strings", () => {
  it.each([
    ["CRLF", "\r\n"],
    ["form feed", "\f"],
  ])("keeps the string open across an escaped %s", (_name, br) => {
    const data = extractCssData(
      "/proj/styles.css",
      [
        ".a {",
        '  content: "a\\',
        "--x: fake; @import './phantom.css';\";",
        "  --x: 1;",
        "}",
      ].join(br),
      "styles.css",
    );
    expect(
      data.variables.filter((v) => v.name === "--x").map((v) => v.line_number),
    ).toEqual([4]);
    expect(data.importSources).toEqual([]);
  });
});

describe("unquoted @import url()", () => {
  const sources = (css: string) =>
    extractCssData("/proj/styles.css", css, "styles.css").importSources.map(
      ({ source }) => source,
    );

  it("reads a long run of unclosed url( in linear time", () => {
    const start = performance.now();
    expect(sources("@import url(".repeat(80_000))).toEqual([]);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("finds each closed one", () => {
    expect(
      sources(
        ".a { color: red; }\n@import url(./a.css);\n@import url( ./b\\).css );\n@import url(./open.css",
      ),
    ).toEqual(["./a.css", "./b).css"]);
  });
});

describe("codemap --full on a stylesheet with escapes", () => {
  it("indexes the later @import and the variable on its own line", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-css-escapes-"));
    try {
      writeFileSync(
        join(root, "styles.css"),
        [
          '.a { background: url(foo\\\'bar.svg); } @import "./real.css";',
          ".icon\\(small {",
          "  --x: 1;",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(join(root, "real.css"), ".b { color: red; }\n");
      const codemap = (...args: string[]) => {
        const result = Bun.spawnSync([
          process.execPath,
          join(import.meta.dir, "index.ts"),
          "--root",
          root,
          ...args,
        ]);
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        return result.stdout.toString();
      };
      codemap("--full");

      expect(
        JSON.parse(
          codemap(
            "query",
            "--json",
            "SELECT source, line_number FROM imports WHERE file_path = 'styles.css'",
          ),
        ),
      ).toEqual([{ source: "./real.css", line_number: 1 }]);
      expect(
        JSON.parse(
          codemap(
            "query",
            "--json",
            "SELECT name, line_number FROM css_variables",
          ),
        ),
      ).toEqual([{ name: "--x", line_number: 3 }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("theme declaration validation", () => {
  it("skips malformed custom declarations instead of recording them", () => {
    const malformed: unknown = {
      property: "custom",
      value: { name: 42, value: [] },
    };
    let inserted = 0;
    if (isThemeDeclaration(malformed)) inserted++;
    expect(inserted).toBe(0);
  });
});

it("joins an import source that goes on after an escaped line break", () => {
  const { importSources } = extractCssData(
    "/proj/a.css",
    '@layer base {\n  @import "./a\\\nb.css";\n}\n',
    "a.css",
  );
  expect(importSources).toEqual([{ source: "./ab.css", line_number: 2 }]);
});

describe("extractCssData custom property lines", () => {
  const linesOf = (source: string) =>
    extractCssData("/proj/a.css", source, "a.css").variables.map(
      ({ name, line_number }) => [name, line_number],
    );

  it("skips a nested condition and the pseudo-class after a similar name", () => {
    expect(
      linesOf(
        ".a {\n  @media (--x: 1) {\n    .btn--x:hover {\n      --x: 2;\n    }\n  }\n}\n",
      ),
    ).toEqual([["--x", 4]]);
  });

  it("skips the condition of a group inside the rule", () => {
    expect(
      linesOf(".a {\n  @container style(--x: 1) {\n    --x: 2;\n  }\n}\n"),
    ).toEqual([["--x", 3]]);
  });

  it("gives two declarations in one rule their own lines", () => {
    expect(linesOf(".a {\n  --x: 1;\n  --x: 2;\n}\n")).toEqual([
      ["--x", 2],
      ["--x", 3],
    ]);
  });

  it("skips a declaration in a rule that Lightning CSS does not visit", () => {
    expect(linesOf("@unknown {\n  --x: 1;\n}\n.a {\n  --x: 2;\n}\n")).toEqual([
      ["--x", 5],
    ]);
  });

  it("ends a string at an unescaped line break", () => {
    expect(linesOf('.a {\n  color: "open\n}\n.b {\n  --x: 1;\n}\n')).toEqual([
      ["--x", 5],
    ]);
  });
});

it("keeps a percentage as a fraction", () => {
  const { variables } = extractCssData(
    "/proj/a.css",
    ":root { --width: 50%; }",
    "a.css",
  );
  expect(variables.map(({ name, value }) => [name, value])).toEqual([
    ["--width", "0.5"],
  ]);
});

it("names the variable that a value refers to", () => {
  const { variables } = extractCssData(
    "/proj/styles.css",
    ":root { --a: var(--b, 1px); --c: env(safe-area-inset-top); --d: env(--e); --f: env(other); }",
    "styles.css",
  );
  expect(variables.map(({ value }) => value)).toEqual([
    "var(--b)",
    "env(safe-area-inset-top)",
    "env(--e)",
    "env(other)",
  ]);
});
