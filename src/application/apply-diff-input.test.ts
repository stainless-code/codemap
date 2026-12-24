import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tempDirs } from "../test-helpers/temp-dirs";
import { parseUnifiedDiffToRows } from "./apply-diff-input";

describe("parseUnifiedDiffToRows", () => {
  it("pairs single-line -/+ hunks", () => {
    const diff = `diff --git a/src/foo.ts b/src/foo.ts
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -2,1 +2,1 @@
-oldName
+newName
`;
    const rows = parseUnifiedDiffToRows(diff);
    expect(rows).toEqual([
      {
        file_path: "src/foo.ts",
        line_start: 2,
        before_pattern: "oldName",
        after_pattern: "newName",
      },
    ]);
  });

  it("pairs consecutive - lines before multiple + lines", () => {
    const diff = `diff --git a/src/foo.ts b/src/foo.ts
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -1,2 +1,2 @@
-line1
-line2
+newline1
+newline2
`;
    const rows = parseUnifiedDiffToRows(diff);
    expect(rows).toEqual([
      {
        file_path: "src/foo.ts",
        line_start: 1,
        before_pattern: "line1",
        after_pattern: "newline1",
      },
      {
        file_path: "src/foo.ts",
        line_start: 2,
        before_pattern: "line2",
        after_pattern: "newline2",
      },
    ]);
  });
});

describe("parseUnifiedDiffToRows in a subfolder project", () => {
  const tempDir = tempDirs();
  let repo = "";
  let web = "";

  beforeEach(() => {
    repo = tempDir("codemap-diff-input-");
    web = join(repo, "apps", "web");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(web, "src"), { recursive: true });
    writeFileSync(join(web, "src", "main.ts"), "oldName\n");
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  const diffFor = (path: string) =>
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n-oldName\n+newName\n`;

  it("applies a repository-relative diff path to the project file", () => {
    const rows = parseUnifiedDiffToRows(diffFor("apps/web/src/main.ts"), web);
    expect(rows).toEqual([
      {
        file_path: "src/main.ts",
        line_start: 1,
        before_pattern: "oldName",
        after_pattern: "newName",
      },
    ]);
  });

  it("refuses when both spellings exist inside the project", () => {
    mkdirSync(join(web, "apps", "web", "src"), { recursive: true });
    writeFileSync(join(web, "apps", "web", "src", "main.ts"), "oldName\n");
    expect(() =>
      parseUnifiedDiffToRows(diffFor("apps/web/src/main.ts"), web),
    ).toThrow(/refusing to guess/);
  });
});
