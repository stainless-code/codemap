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
