import { describe, expect, it } from "bun:test";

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
