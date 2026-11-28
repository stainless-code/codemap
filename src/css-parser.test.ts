import { describe, expect, it } from "bun:test";

import { extractCssData, isThemeDeclaration } from "./css-parser";

describe("extractCssData importSources", () => {
  it("collects quoted and unquoted url() imports", () => {
    const data = extractCssData(
      "/proj/styles.css",
      '@import "./a.css";\n@import url(./theme.css);\n',
      "styles.css",
    );
    expect(data.importSources).toContain("./a.css");
    expect(data.importSources).toContain("./theme.css");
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
