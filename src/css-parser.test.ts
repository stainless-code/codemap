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
