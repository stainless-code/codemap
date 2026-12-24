import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyDiffPayload } from "./apply-engine";
import {
  buildBadgeSummary,
  buildCodeClimateFingerprint,
  buildMessageText,
  detectLocationColumn,
  escapeAnnotationData,
  escapeAnnotationProperty,
  formatAuditSarif,
  formatBadge,
  countLocatableFindings,
  formatBadgeJson,
  formatCodeClimate,
  formatDiff,
  formatDiffJson,
  formatAnnotations,
  formatGateAnnotations,
  formatGateSarif,
  formatMermaid,
  formatSarif,
  hasLocatableRows,
  MERMAID_MAX_EDGES,
  noLocatableFindingsWarning,
  unusableRowsWarning,
} from "./output-formatters";

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "output-formatters-"));
  mkdirSync(join(workDir, "src"), { recursive: true });
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe("detectLocationColumn", () => {
  it("prefers file_path over path/to_path/from_path", () => {
    expect(
      detectLocationColumn({
        file_path: "a.ts",
        path: "x.ts",
        to_path: "y.ts",
      }),
    ).toBe("file_path");
  });

  it("falls through to path", () => {
    expect(detectLocationColumn({ path: "a.ts" })).toBe("path");
  });

  it("falls through to to_path", () => {
    expect(detectLocationColumn({ to_path: "a.ts" })).toBe("to_path");
  });

  it("falls through to from_path", () => {
    expect(detectLocationColumn({ from_path: "a.ts" })).toBe("from_path");
  });

  it("returns null when no location column", () => {
    expect(detectLocationColumn({ kind: "TODO", count: 5 })).toBeNull();
  });

  it("returns null on empty string", () => {
    expect(detectLocationColumn({ file_path: "" })).toBeNull();
  });
});

describe("noLocatableFindingsWarning", () => {
  it("returns undefined for locatable rows", () => {
    expect(
      noLocatableFindingsWarning("badge", [{ file_path: "a.ts" }]),
    ).toBeUndefined();
  });

  it("returns message for aggregate-only rows", () => {
    expect(noLocatableFindingsWarning("codeclimate", [{ count: 5 }])).toContain(
      "codeclimate",
    );
  });

  it("skips mermaid", () => {
    expect(
      noLocatableFindingsWarning("mermaid", [{ count: 5 }]),
    ).toBeUndefined();
  });

  it("suppresses warning when ci is true", () => {
    expect(
      noLocatableFindingsWarning("codeclimate", [{ count: 5 }], { ci: true }),
    ).toBeUndefined();
  });
});

describe("hasLocatableRows", () => {
  it("false on empty rows", () => {
    expect(hasLocatableRows([])).toBe(false);
  });

  it("true when any row has a location", () => {
    expect(hasLocatableRows([{ kind: "TODO" }, { file_path: "a.ts" }])).toBe(
      true,
    );
  });

  it("false when no row has a location", () => {
    expect(hasLocatableRows([{ kind: "TODO" }, { count: 5 }])).toBe(false);
  });
});

describe("buildMessageText", () => {
  it("leads with name when present", () => {
    expect(
      buildMessageText({
        name: "foo",
        file_path: "a.ts",
        line_start: 5,
      }),
    ).toBe("foo");
  });

  it("includes kind in parens when present", () => {
    expect(
      buildMessageText({ name: "foo", kind: "function", file_path: "a.ts" }),
    ).toBe("foo (function)");
  });

  it("appends extras as key=value", () => {
    expect(
      buildMessageText({
        name: "foo",
        kind: "function",
        file_path: "a.ts",
        signature: "foo(): void",
      }),
    ).toBe("foo (function): signature=foo(): void");
  });

  it("skips location columns + line_start/line_end", () => {
    expect(
      buildMessageText({
        file_path: "a.ts",
        path: "x.ts",
        to_path: "y.ts",
        from_path: "z.ts",
        line_start: 1,
        line_end: 5,
        extra: "v",
      }),
    ).toBe("extra=v");
  });

  it("falls back to (no message) when nothing usable", () => {
    expect(buildMessageText({ file_path: "a.ts" })).toBe("(no message)");
  });

  it("skips null / undefined extras", () => {
    expect(
      buildMessageText({
        name: "foo",
        file_path: "a.ts",
        nullCol: null,
        undefCol: undefined,
        ok: "v",
      }),
    ).toBe("foo: ok=v");
  });
});

describe("formatSarif", () => {
  it("emits a valid SARIF doc with results: [] for empty rows", () => {
    const out = formatSarif({
      rows: [],
      recipeId: "fan-in",
      recipeDescription: "Fan-in description",
    });
    const doc = JSON.parse(out);
    expect(doc.version).toBe("2.1.0");
    expect(doc.runs).toHaveLength(1);
    expect(doc.runs[0].tool.driver.name).toBe("codemap");
    expect(doc.runs[0].tool.driver.rules[0].id).toBe("codemap.fan-in");
    expect(doc.runs[0].results).toEqual([]);
  });

  it("uses codemap.adhoc rule id when no recipeId", () => {
    const out = formatSarif({ rows: [], recipeId: undefined });
    const doc = JSON.parse(out);
    expect(doc.runs[0].tool.driver.rules[0].id).toBe("codemap.adhoc");
    expect(doc.runs[0].tool.driver.rules[0].name).toBe("adhoc");
  });

  it("emits one result per row with file_path location", () => {
    const out = formatSarif({
      rows: [
        { file_path: "a.ts", line_start: 5, name: "foo" },
        { file_path: "b.ts", line_start: 10, name: "bar" },
      ],
      recipeId: "deprecated-symbols",
    });
    const doc = JSON.parse(out);
    expect(doc.runs[0].results).toHaveLength(2);
    expect(doc.runs[0].results[0]).toMatchObject({
      ruleId: "codemap.deprecated-symbols",
      level: "note",
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: "a.ts" },
            region: { startLine: 5 },
          },
        },
      ],
    });
  });

  it("includes endLine when line_end is present", () => {
    const out = formatSarif({
      rows: [{ file_path: "a.ts", line_start: 5, line_end: 10 }],
      recipeId: undefined,
    });
    const doc = JSON.parse(out);
    expect(doc.runs[0].results[0].locations[0].physicalLocation.region).toEqual(
      {
        startLine: 5,
        endLine: 10,
      },
    );
  });

  it("omits region when no line columns are present", () => {
    const out = formatSarif({
      rows: [{ file_path: "a.ts", fan_in: 17 }],
      recipeId: "fan-in",
    });
    const doc = JSON.parse(out);
    expect(doc.runs[0].results[0].locations[0].physicalLocation).toEqual({
      artifactLocation: { uri: "a.ts" },
    });
  });

  it("skips rows with no location column", () => {
    const out = formatSarif({
      rows: [
        { file_path: "a.ts", name: "foo" },
        { kind: "TODO", count: 5 },
        { file_path: "b.ts", name: "bar" },
      ],
      recipeId: "mixed",
    });
    const doc = JSON.parse(out);
    expect(doc.runs[0].results).toHaveLength(2);
  });

  it("attaches recipeBody as fullDescription", () => {
    const out = formatSarif({
      rows: [],
      recipeId: "x",
      recipeDescription: "short",
      recipeBody: "## Long form body",
    });
    const doc = JSON.parse(out);
    expect(doc.runs[0].tool.driver.rules[0].fullDescription).toEqual({
      text: "## Long form body",
    });
  });

  it("writes paths as valid URIs", () => {
    const paths = ["app/[slug]/page.tsx", "my dir/a#b%.ts", "src/a.ts"];
    const doc = JSON.parse(
      formatSarif({
        rows: paths.map((file_path) => ({ file_path, name: "x" })),
        recipeId: "r",
      }),
    );
    const uris = doc.runs[0].results.map(
      (result: any) =>
        result.locations[0].physicalLocation.artifactLocation.uri,
    );
    expect(uris).toEqual([
      "app/%5Bslug%5D/page.tsx",
      "my%20dir/a%23b%25.ts",
      "src/a.ts",
    ]);
  });
});

describe("formatCodeClimate", () => {
  it("emits [] for empty rows", () => {
    expect(formatCodeClimate({ rows: [], recipeId: "rule-violations" })).toBe(
      "[]",
    );
  });

  it("emits one issue per locatable row with flat minor severity", () => {
    const out = formatCodeClimate({
      rows: [
        {
          from_path: "src/ui/App.tsx",
          line_start: 3,
          rule_name: "ui-cant-touch-server",
        },
      ],
      recipeId: "rule-violations",
    });
    const issues = JSON.parse(out);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      check_name: "rule-violations",
      severity: "minor",
      location: {
        path: "src/ui/App.tsx",
        lines: { begin: 3 },
      },
      description: "rule_name=ui-cant-touch-server",
    });
    expect(issues[0].fingerprint).toBe(
      buildCodeClimateFingerprint(
        "rule-violations",
        "src/ui/App.tsx",
        3,
        "rule-violations",
        "rule_name=ui-cant-touch-server",
      ),
    );
  });

  it("skips rows without a location column", () => {
    const out = formatCodeClimate({
      rows: [
        { kind: "TODO", count: 5 },
        { file_path: "a.ts", name: "foo" },
      ],
      recipeId: "mixed",
    });
    expect(JSON.parse(out)).toHaveLength(1);
  });

  it("defaults location.lines.begin to 1 when line_start is absent", () => {
    const out = formatCodeClimate({
      rows: [{ file_path: "a.ts", fan_in: 17 }],
      recipeId: "fan-in",
    });
    const issues = JSON.parse(out);
    expect(issues[0].location).toEqual({
      path: "a.ts",
      lines: { begin: 1 },
    });
    expect(issues[0].fingerprint).toBe(
      buildCodeClimateFingerprint(
        "fan-in",
        "a.ts",
        undefined,
        "fan-in",
        issues[0].description,
      ),
    );
  });

  it("fingerprints differ when only line_start changes", () => {
    const base = { file_path: "a.ts", name: "foo" };
    const a = JSON.parse(
      formatCodeClimate({
        rows: [{ ...base, line_start: 1 }],
        recipeId: "r",
      }),
    )[0].fingerprint;
    const b = JSON.parse(
      formatCodeClimate({
        rows: [{ ...base, line_start: 2 }],
        recipeId: "r",
      }),
    )[0].fingerprint;
    expect(a).not.toBe(b);
  });

  it("treats line_start 0 as absent (begin and fingerprint use 1)", () => {
    const out = formatCodeClimate({
      rows: [{ file_path: "a.ts", line_start: 0, name: "foo" }],
      recipeId: "r",
    });
    const issues = JSON.parse(out);
    expect(issues[0].location.lines.begin).toBe(1);
  });

  it("emits begin for boundary-style rows without line_start", () => {
    const out = formatCodeClimate({
      rows: [
        {
          file_path: "src/ui/App.tsx",
          to_path: "src/server/db.ts",
          rule_name: "ui-cant-touch-server",
        },
      ],
      recipeId: "rule-violations",
    });
    const issues = JSON.parse(out);
    expect(issues[0].location.lines.begin).toBe(1);
  });

  it("keeps the fingerprints that GitLab stored for earlier releases", () => {
    expect(
      buildCodeClimateFingerprint(undefined, "a.ts", 1, "adhoc", "msg"),
    ).toBe("669fa5962a27fd54");
    expect(
      buildCodeClimateFingerprint("fan-in", "a.ts", 7, "fan-in", "msg"),
    ).toBe("9e713ac844c87a3d");
  });

  it("fingerprints differ for same-file boundary rows without line_start", () => {
    const rowA = {
      file_path: "src/ui/App.tsx",
      to_path: "src/server/a.ts",
      rule_name: "rule-a",
    };
    const rowB = {
      file_path: "src/ui/App.tsx",
      to_path: "src/server/b.ts",
      rule_name: "rule-b",
    };
    const fpA = JSON.parse(
      formatCodeClimate({ rows: [rowA], recipeId: "rule-violations" }),
    )[0].fingerprint;
    const fpB = JSON.parse(
      formatCodeClimate({ rows: [rowB], recipeId: "rule-violations" }),
    )[0].fingerprint;
    expect(fpA).not.toBe(fpB);
  });

  it("fingerprints are stable across identical inputs", () => {
    const row = { file_path: "a.ts", line_start: 1, name: "foo" };
    const a = JSON.parse(
      formatCodeClimate({ rows: [row], recipeId: "deprecated-symbols" }),
    )[0].fingerprint;
    const b = JSON.parse(
      formatCodeClimate({ rows: [row], recipeId: "deprecated-symbols" }),
    )[0].fingerprint;
    expect(a).toBe(b);
  });
});

describe("formatBadge", () => {
  it("markdown clean when no locatable rows", () => {
    expect(
      formatBadge({ rows: [{ kind: "TODO" }], recipeId: "index-summary" }),
    ).toBe("codemap: clean");
  });

  it("markdown pluralizes issue count from locatable rows only", () => {
    expect(
      formatBadge({
        rows: [
          { file_path: "a.ts", name: "foo" },
          { kind: "noise" },
          { file_path: "b.ts", name: "bar" },
        ],
        recipeId: "deprecated-symbols",
      }),
    ).toBe("codemap: 2 issues");
  });

  it("markdown singular for one issue", () => {
    expect(
      formatBadge({
        rows: [{ file_path: "a.ts", name: "foo" }],
        recipeId: "deprecated-symbols",
      }),
    ).toBe("codemap: 1 issue");
  });

  it("json emits codemap-badge/v1", () => {
    const doc = JSON.parse(
      formatBadgeJson({
        rows: [{ file_path: "a.ts", name: "foo" }],
        recipeId: "deprecated-symbols",
      }),
    );
    expect(doc).toEqual({
      schema: "codemap-badge/v1",
      label: "codemap",
      message: "1 issue",
      count: 1,
      status: "fail",
    });
  });

  it("json clean when no locatable rows", () => {
    const doc = JSON.parse(
      formatBadgeJson({ rows: [], recipeId: "index-summary" }),
    );
    expect(doc).toMatchObject({
      schema: "codemap-badge/v1",
      count: 0,
      status: "pass",
      message: "clean",
    });
  });

  it("countLocatableFindings matches locatable row semantics", () => {
    const rows = [{ kind: "TODO" }, { file_path: "a.ts" }];
    expect(countLocatableFindings(rows)).toBe(1);
    expect(hasLocatableRows(rows)).toBe(true);
  });

  it("buildBadgeSummary matches markdown/json count", () => {
    const rows = [{ file_path: "a.ts" }, { file_path: "b.ts" }];
    const summary = buildBadgeSummary({ rows, recipeId: "fan-in" });
    expect(summary).toMatchObject({
      count: 2,
      status: "fail",
      message: "2 issues",
    });
  });
});

describe("formatAnnotations", () => {
  it("emits ::notice file=…,line=…::msg per row", () => {
    const out = formatAnnotations({
      rows: [
        { file_path: "a.ts", line_start: 5, name: "foo" },
        { file_path: "b.ts", line_start: 10, name: "bar" },
      ],
    });
    expect(out.split("\n")).toEqual([
      "::notice file=a.ts,line=5::foo",
      "::notice file=b.ts,line=10::bar",
    ]);
  });

  it("omits line= when no line_start", () => {
    const out = formatAnnotations({
      rows: [{ file_path: "a.ts", fan_in: 17 }],
    });
    expect(out).toBe("::notice file=a.ts::fan_in=17");
  });

  it("returns empty string for empty rows", () => {
    expect(formatAnnotations({ rows: [] })).toBe("");
  });

  it("skips rows with no location", () => {
    const out = formatAnnotations({
      rows: [
        { file_path: "a.ts", name: "foo" },
        { kind: "TODO", count: 5 },
        { file_path: "b.ts", name: "bar" },
      ],
    });
    expect(out.split("\n")).toHaveLength(2);
  });

  it("collapses newlines in messages (GH parser stops at first one)", () => {
    const out = formatAnnotations({
      rows: [
        {
          file_path: "a.ts",
          line_start: 5,
          name: "foo",
          doc_comment: "line1\nline2\nline3",
        },
      ],
    });
    expect(out.includes("\n")).toBe(false);
    expect(out).toContain("line1 line2 line3");
  });

  it("respects level override", () => {
    const out = formatAnnotations({
      rows: [{ file_path: "a.ts", line_start: 1, name: "x" }],
      level: "error",
    });
    expect(out).toBe("::error file=a.ts,line=1::x");
  });

  it("escapes file path with comma + colon (Windows drive / SQL JSON)", () => {
    const out = formatAnnotations({
      rows: [{ file_path: "C:\\a,b.ts", line_start: 1, name: "x" }],
    });
    expect(out).toBe("::notice file=C%3A\\a%2Cb.ts,line=1::x");
  });

  it("escapes percent in the message payload", () => {
    const out = formatAnnotations({
      rows: [
        {
          file_path: "a.ts",
          line_start: 1,
          name: "loadAt50%",
        },
      ],
    });
    expect(out).toBe("::notice file=a.ts,line=1::loadAt50%25");
  });

  it("collapses CR/LF in the message before escaping (no %0A leaks)", () => {
    const out = formatAnnotations({
      rows: [
        {
          file_path: "a.ts",
          line_start: 1,
          name: "x",
          extra: "line1\rline2\nline3",
        },
      ],
    });
    expect(out).not.toContain("%0A");
    expect(out).not.toContain("%0D");
    expect(out).toContain("line1 line2 line3");
  });
});

describe("unusableRowsWarning", () => {
  it("names the missing edge columns for mermaid", () => {
    expect(
      unusableRowsWarning("mermaid", [{ name: "oldThing", file_path: "a.ts" }]),
    ).toBe(
      "codemap: --format mermaid: 1 row(s) have no from/to columns — these aren't edges, skipping. Mermaid needs rows shaped as {from, to, label?, kind?}.",
    );
    expect(
      unusableRowsWarning("mermaid", [{ from: "a", to: "b" }]),
    ).toBeUndefined();
    expect(unusableRowsWarning("mermaid", [])).toBeUndefined();
  });

  it("names the missing edit columns for diff", () => {
    expect(
      unusableRowsWarning("diff", [{ name: "oldThing", file_path: "a.ts" }]),
    ).toBe(
      "codemap: --format diff: 1 row(s) have no file_path/line_start/before_pattern/after_pattern columns — these aren't edits, skipping.",
    );
    expect(
      unusableRowsWarning("diff", [
        {
          file_path: "a.ts",
          line_start: 1,
          before_pattern: "x",
          after_pattern: "y",
        },
      ]),
    ).toBeUndefined();
  });
});

describe("formatMermaid", () => {
  it("renders a flowchart from {from, to} rows", () => {
    const out = formatMermaid({
      rows: [
        { from: "a.ts", to: "b.ts" },
        { from: "b.ts", to: "c.ts" },
      ],
      recipeId: "fan-out",
    });
    expect(out.startsWith("flowchart LR")).toBe(true);
    expect(out).toContain("a.ts");
    expect(out).toContain("b.ts");
    expect(out).toContain("c.ts");
    expect(out).toContain("-->");
  });

  it("supports optional label as edge text", () => {
    const out = formatMermaid({
      rows: [{ from: "a", to: "b", label: "calls" }],
      recipeId: "x",
    });
    expect(out).toContain('--> |"calls"|');
  });

  it("dedupes node declarations across edges", () => {
    const out = formatMermaid({
      rows: [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
      ],
      recipeId: "x",
    });
    const nodeDeclarations = out
      .split("\n")
      .filter((l) => l.match(/^\s+n\d+\["/));
    expect(nodeDeclarations).toHaveLength(3);
  });

  it("rejects unbounded inputs (> MERMAID_MAX_EDGES)", () => {
    const rows = Array.from({ length: MERMAID_MAX_EDGES + 1 }, (_, i) => ({
      from: `a${i}`,
      to: `b${i}`,
    }));
    expect(() => formatMermaid({ rows, recipeId: "fan-out" })).toThrow(
      /produced \d+ edges/,
    );
  });

  it("error message names recipe + scoping knobs", () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      from: `a${i}`,
      to: `b${i}`,
    }));
    expect(() => formatMermaid({ rows, recipeId: "fan-out" })).toThrow(
      /fan-out.*LIMIT.*--via.*WHERE/s,
    );
  });

  it("error message uses '(ad-hoc SQL)' when recipeId is undefined", () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      from: `a${i}`,
      to: `b${i}`,
    }));
    expect(() => formatMermaid({ rows, recipeId: undefined })).toThrow(
      /\(ad-hoc SQL\)/,
    );
  });

  it("escapes quotes in labels", () => {
    const out = formatMermaid({
      rows: [{ from: 'a"b', to: "c" }],
      recipeId: "x",
    });
    expect(out).toContain('\\"');
  });

  it("skips rows missing from / to", () => {
    const out = formatMermaid({
      rows: [{ from: "a", to: "b" }, { from: "c" }, { to: "e" }],
      recipeId: "x",
    });
    expect(out.split("\n")).toEqual([
      "flowchart LR",
      '  n0["a"]',
      '  n1["b"]',
      "  n0 -->  n1",
    ]);
  });
});

describe("formatDiff / formatDiffJson", () => {
  it("emits a unified diff for one replacement", () => {
    writeFileSync(join(workDir, "src/a.ts"), "const oldName = 1;\n");
    const out = formatDiff({
      projectRoot: workDir,
      rows: [
        {
          file_path: "src/a.ts",
          line_start: 1,
          before_pattern: "oldName",
          after_pattern: "newName",
        },
      ],
    });
    expect(out).toContain("--- a/src/a.ts");
    expect(out).toContain("+++ b/src/a.ts");
    expect(out).toContain("@@ -1,1 +1,1 @@");
    expect(out).toContain("-const oldName = 1;");
    expect(out).toContain("+const newName = 1;");
  });

  it("groups multiple hunks under one file header", () => {
    writeFileSync(join(workDir, "src/a.ts"), "oldName();\noldName(1);\n");
    const out = formatDiff({
      projectRoot: workDir,
      rows: [
        {
          file_path: "src/a.ts",
          line_start: 1,
          before_pattern: "oldName",
          after_pattern: "newName",
        },
        {
          file_path: "src/a.ts",
          line_start: 2,
          before_pattern: "oldName",
          after_pattern: "newName",
        },
      ],
    });
    expect(out.match(/^--- a\/src\/a\.ts/gm)).toHaveLength(1);
    expect(out.match(/^@@/gm)).toHaveLength(2);
  });

  it("marks stale rows when before_pattern no longer matches the indexed line", () => {
    writeFileSync(join(workDir, "src/a.ts"), "const currentName = 1;\n");
    const payload = JSON.parse(
      formatDiffJson({
        projectRoot: workDir,
        rows: [
          {
            file_path: "src/a.ts",
            line_start: 1,
            before_pattern: "oldName",
            after_pattern: "newName",
          },
        ],
      }),
    );
    expect(payload.files[0].stale).toBe(true);
    expect(payload.summary.skipped).toBe(1);
  });

  it("treats `$` in after_pattern as a literal (no replacement-pattern leak)", () => {
    writeFileSync(
      join(workDir, "src/a.ts"),
      "const oldName = inject(token);\n",
    );
    const out = formatDiff({
      projectRoot: workDir,
      rows: [
        {
          file_path: "src/a.ts",
          line_start: 1,
          before_pattern: "oldName",
          after_pattern: "$inject",
        },
      ],
    });
    expect(out).toContain("+const $inject = inject(token);");
    expect(out).not.toContain("$&");
  });

  it("classifies missing files even when path contains the word 'stale'", () => {
    const payload = JSON.parse(
      formatDiffJson({
        projectRoot: workDir,
        rows: [
          {
            file_path: "src/stale-module.ts",
            line_start: 1,
            before_pattern: "oldName",
            after_pattern: "newName",
          },
        ],
      }),
    );
    expect(payload.files[0].missing).toBe(true);
    expect(payload.files[0].stale).toBeUndefined();
  });

  it("preserves every per-file warning across multiple stale rows", () => {
    writeFileSync(join(workDir, "src/a.ts"), "alpha\nbeta\n");
    const payload = JSON.parse(
      formatDiffJson({
        projectRoot: workDir,
        rows: [
          {
            file_path: "src/a.ts",
            line_start: 1,
            before_pattern: "oldName",
            after_pattern: "newName",
          },
          {
            file_path: "src/a.ts",
            line_start: 2,
            before_pattern: "oldName",
            after_pattern: "newName",
          },
        ],
      }),
    );
    expect(payload.files[0].warnings).toHaveLength(2);
    expect(payload.summary.skipped).toBe(1);
  });

  it("does not read files outside project root", () => {
    const root = join(workDir, "project");
    mkdirSync(root);
    const outsidePath = join(workDir, "outside.ts");
    writeFileSync(outsidePath, "const foo = 1;\n");
    const before = readFileSync(outsidePath, "utf8");

    const payload = JSON.parse(
      formatDiffJson({
        projectRoot: root,
        rows: [
          {
            file_path: "../outside.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "PWNED",
          },
        ],
      }),
    );

    expect(payload.files[0].missing).toBe(true);
    expect(payload.warnings[0]).toContain("path escapes project root");
    expect(readFileSync(outsidePath, "utf8")).toBe(before);
  });

  it("includes deletion rows with empty after_pattern", () => {
    writeFileSync(join(workDir, "src/a.ts"), "FIXME(team): todo\n");
    const payload = JSON.parse(
      formatDiffJson({
        projectRoot: workDir,
        rows: [
          {
            file_path: "src/a.ts",
            line_start: 1,
            before_pattern: "FIXME(team): ",
            after_pattern: "",
          },
        ],
      }),
    );
    expect(payload.summary.hunks).toBe(1);
    expect(payload.files[0].hunks).toHaveLength(1);
    const out = formatDiff({
      projectRoot: workDir,
      rows: [
        {
          file_path: "src/a.ts",
          line_start: 1,
          before_pattern: "FIXME(team): ",
          after_pattern: "",
        },
      ],
    });
    expect(out).toContain("-FIXME(team): todo");
    expect(out).toContain("+todo");
  });

  it("sets ambiguity_count when before_pattern appears more than once on the line", () => {
    writeFileSync(join(workDir, "src/ambig.ts"), "const foo = foo();\n");
    const payload = JSON.parse(
      formatDiffJson({
        projectRoot: workDir,
        rows: [
          {
            file_path: "src/ambig.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
      }),
    );
    expect(payload.files[0].hunks[0].ambiguity_count).toBe(1);
    expect(payload.warnings.some((w: string) => w.includes("2 times"))).toBe(
      true,
    );
  });

  it("collapses several rows on one line into a single hunk", () => {
    writeFileSync(
      join(workDir, "src/same-line.ts"),
      'import { foo } from "./m"; foo();\n',
    );
    const payload = JSON.parse(
      formatDiffJson({
        projectRoot: workDir,
        rows: [
          {
            file_path: "src/same-line.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "barbar",
          },
          {
            file_path: "src/same-line.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "barbar",
          },
        ],
      }),
    );
    expect(payload.files[0].hunks).toHaveLength(1);
    expect(payload.files[0].hunks[0].lines).toEqual([
      { type: "remove", text: 'import { foo } from "./m"; foo();' },
      { type: "add", text: 'import { barbar } from "./m"; barbar();' },
    ]);
    expect(payload.files[0].hunks[0].ambiguity_count).toBe(0);
    expect(payload.warnings).toEqual([]);
    expect(payload.summary.hunks).toBe(1);
  });

  it("uses column_start to preview the addressed occurrence", () => {
    writeFileSync(join(workDir, "src/cols.ts"), "mine.fn() + theirs.fn();\n");
    const payload = JSON.parse(
      formatDiffJson({
        projectRoot: workDir,
        rows: [
          {
            file_path: "src/cols.ts",
            line_start: 1,
            before_pattern: "fn",
            after_pattern: "run",
            column_start: 19,
          },
        ],
      }),
    );
    expect(payload.files[0].hunks[0].lines[1].text).toBe(
      "mine.fn() + theirs.run();",
    );
  });

  it("marks a stale column stale instead of previewing another occurrence", () => {
    writeFileSync(join(workDir, "src/stale.ts"), "baz(); bar();\n");
    const payload = JSON.parse(
      formatDiffJson({
        projectRoot: workDir,
        rows: [
          {
            file_path: "src/stale.ts",
            line_start: 1,
            before_pattern: "bar",
            after_pattern: "qux",
            column_start: 0,
          },
        ],
      }),
    );
    expect(payload.files[0].stale).toBe(true);
    expect(payload.files[0].hunks).toHaveLength(0);
    expect(payload.summary.skipped).toBe(1);
  });

  it.each([1.5, -1, "5"])(
    "does not scan the line for an invalid column_start (%p)",
    (column_start) => {
      writeFileSync(
        join(workDir, "src/cols-bad.ts"),
        "mine.fn() + theirs.fn();\n",
      );
      const payload = JSON.parse(
        formatDiffJson({
          projectRoot: workDir,
          rows: [
            {
              file_path: "src/cols-bad.ts",
              line_start: 1,
              before_pattern: "fn",
              after_pattern: "run",
              column_start,
            },
          ],
        }),
      );
      expect(payload.files[0].stale).toBe(true);
      expect(payload.files[0].hunks).toHaveLength(0);
      expect(payload.summary.skipped).toBe(1);
    },
  );

  it("warns about a row whose span another row on the line already owns", () => {
    writeFileSync(join(workDir, "src/dup.ts"), "const foo = 1;\n");
    const payload = JSON.parse(
      formatDiffJson({
        projectRoot: workDir,
        rows: [
          {
            file_path: "src/dup.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
          {
            file_path: "src/dup.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "baz",
          },
        ],
      }),
    );
    expect(payload.files[0].hunks).toHaveLength(1);
    expect(payload.files[0].hunks[0].lines[1].text).toBe("const bar = 1;");
    expect(
      payload.warnings.some((w: string) =>
        w.includes("duplicate edit on same line"),
      ),
    ).toBe(true);
    expect(payload.files[0].stale).toBe(true);
    expect(payload.summary.skipped).toBe(1);
  });

  it("claims column-hinted rows first, matching what apply writes", () => {
    writeFileSync(join(workDir, "src/order.ts"), "foo(foo);\nfoo(foo);\n");
    const rows = [1, 2].flatMap((line_start) => [
      {
        file_path: "src/order.ts",
        line_start,
        before_pattern: "foo",
        after_pattern: "unhinted",
      },
      {
        file_path: "src/order.ts",
        line_start,
        before_pattern: "foo",
        after_pattern: "hinted",
        column_start: 0,
      },
    ]);
    const payload = JSON.parse(formatDiffJson({ projectRoot: workDir, rows }));
    expect(payload.warnings).toEqual([]);
    expect(
      payload.files[0].hunks.map(
        (h: { old_start: number; lines: { text: string }[] }) => [
          h.old_start,
          h.lines[1]!.text,
        ],
      ),
    ).toEqual([
      [1, "hinted(unhinted);"],
      [2, "hinted(unhinted);"],
    ]);
    const applied = applyDiffPayload({
      rows,
      projectRoot: workDir,
      dryRun: false,
    });
    expect(applied.conflicts).toEqual([]);
    expect(readFileSync(join(workDir, "src/order.ts"), "utf8")).toBe(
      "hinted(unhinted);\nhinted(unhinted);\n",
    );
  });

  it("does not count an occurrence another pattern's row owns as ambiguous", () => {
    writeFileSync(join(workDir, "src/span.ts"), "L.fn(fn);\n");
    const payload = JSON.parse(
      formatDiffJson({
        projectRoot: workDir,
        rows: [
          {
            file_path: "src/span.ts",
            line_start: 1,
            before_pattern: "L.fn",
            after_pattern: "L.run",
            column_start: 0,
          },
          {
            file_path: "src/span.ts",
            line_start: 1,
            before_pattern: "fn",
            after_pattern: "run",
            column_start: 5,
          },
        ],
      }),
    );
    expect(payload.files[0].hunks[0].ambiguity_count).toBe(0);
    expect(payload.warnings).toEqual([]);
  });

  it("reports skipped rows in row order, not in claim order", () => {
    writeFileSync(join(workDir, "src/a.ts"), "const a = 1;\n");
    const row = {
      file_path: "src/a.ts",
      line_start: 1,
      after_pattern: "x",
    };
    const out = JSON.parse(
      formatDiffJson({
        rows: [
          { ...row, line_start: 9, before_pattern: "gone" },
          { ...row, before_pattern: "gone", column_start: 0 },
        ],
        projectRoot: workDir,
      }),
    );
    expect(out.warnings).toEqual([
      "src/a.ts:9: stale line range",
      "src/a.ts:1: stale line range",
    ]);
  });

  it("marks missing rows when source file is gone", () => {
    const payload = JSON.parse(
      formatDiffJson({
        projectRoot: workDir,
        rows: [
          {
            file_path: "src/missing.ts",
            line_start: 1,
            before_pattern: "oldName",
            after_pattern: "newName",
          },
        ],
      }),
    );
    expect(payload.files[0].missing).toBe(true);
    expect(payload.summary.skipped).toBe(1);
  });
});

describe("formatAuditSarif", () => {
  it("emits one rule per delta key + one result per added row", () => {
    const sarif = JSON.parse(
      formatAuditSarif([
        { key: "files", added: [{ path: "src/new.ts" }] },
        {
          key: "dependencies",
          added: [{ from_path: "src/a.ts", to_path: "src/b.ts" }],
        },
        {
          key: "deprecated",
          added: [{ name: "oldFn", kind: "function", file_path: "src/x.ts" }],
        },
      ]),
    );
    expect(sarif.version).toBe("2.1.0");
    const run = sarif.runs[0];
    expect(run.tool.driver.name).toBe("codemap");
    const ruleIds = run.tool.driver.rules.map((r: { id: string }) => r.id);
    expect(ruleIds).toEqual([
      "codemap.audit.files-added",
      "codemap.audit.dependencies-added",
      "codemap.audit.deprecated-added",
    ]);
    expect(run.results).toHaveLength(3);
    expect(
      run.results.every((r: { level: string }) => r.level === "warning"),
    ).toBe(true);
    expect(
      run.results[0].locations[0].physicalLocation.artifactLocation.uri,
    ).toBe("src/new.ts");
    expect(
      run.results[1].locations[0].physicalLocation.artifactLocation.uri,
    ).toBe("src/b.ts");
    expect(
      run.results[2].locations[0].physicalLocation.artifactLocation.uri,
    ).toBe("src/x.ts");
  });

  it("keeps every rule registered when all deltas are empty", () => {
    const sarif = JSON.parse(
      formatAuditSarif([
        { key: "files", added: [] },
        { key: "dependencies", added: [] },
      ]),
    );
    expect(sarif.runs[0].results).toEqual([]);
    expect(sarif.runs[0].tool.driver.rules).toHaveLength(2);
  });

  it("omits locations field for rows without a location column", () => {
    const sarif = JSON.parse(
      formatAuditSarif([
        { key: "files", added: [{ unrelated_column: "foo", count: 5 }] },
      ]),
    );
    const result = sarif.runs[0].results[0];
    expect(result.ruleId).toBe("codemap.audit.files-added");
    expect(result.locations).toBeUndefined();
    expect(result.message.text).toContain("count=5");
  });

  it("falls back to 'new <key>: <uri>' message for location-only rows (e.g. files-added)", () => {
    const sarif = JSON.parse(
      formatAuditSarif([{ key: "files", added: [{ path: "src/new.ts" }] }]),
    );
    expect(sarif.runs[0].results[0].message.text).toBe("new files: src/new.ts");
  });

  it("includes line_start / line_end region when present", () => {
    const sarif = JSON.parse(
      formatAuditSarif([
        {
          key: "deprecated",
          added: [
            {
              name: "oldFn",
              file_path: "src/x.ts",
              line_start: 12,
              line_end: 18,
            },
          ],
        },
      ]),
    );
    const region =
      sarif.runs[0].results[0].locations[0].physicalLocation.region;
    expect(region.startLine).toBe(12);
    expect(region.endLine).toBe(18);
  });
});

describe("escapeAnnotationData / escapeAnnotationProperty", () => {
  it("data: percent-encodes %, CR, LF only", () => {
    expect(escapeAnnotationData("a%b\rc\nd")).toBe("a%25b%0Dc%0Ad");
  });

  it("data: leaves : and , alone (only properties need those)", () => {
    expect(escapeAnnotationData("a:b,c")).toBe("a:b,c");
  });

  it("property: extends data escaping with : and ,", () => {
    expect(escapeAnnotationProperty("C:\\a,b")).toBe("C%3A\\a%2Cb");
  });

  it("property: percent escaping happens first (no double-encoding of %3A)", () => {
    expect(escapeAnnotationProperty(":")).toBe("%3A");
    expect(escapeAnnotationProperty("%")).toBe("%25");
  });

  it("both: empty string round-trips", () => {
    expect(escapeAnnotationData("")).toBe("");
    expect(escapeAnnotationProperty("")).toBe("");
  });
});

describe("gate signal ids in output formatters", () => {
  const ID = "sig_0123456789abcdef0123456789abcdef";
  const HASH = "a".repeat(64);

  it("leaves ordinary query output alone when a query has its own id columns", () => {
    const row = {
      file_path: "a.ts",
      line_start: 5,
      name: "foo",
      signal_id: "mine",
      evidence_hash: "h",
    };
    const message = "foo: signal_id=mine, evidence_hash=h";
    expect(buildMessageText(row)).toBe(message);
    const result = JSON.parse(formatSarif({ rows: [row], recipeId: "x" }))
      .runs[0].results[0];
    expect(result.message.text).toBe(message);
    expect(result.partialFingerprints).toBeUndefined();
    expect(formatAnnotations({ rows: [row] })).toBe(
      `::notice file=a.ts,line=5::${message}`,
    );
    const audit = JSON.parse(formatAuditSarif([{ key: "files", added: [row] }]))
      .runs[0].results[0];
    expect(audit.message.text).toBe(message);
    expect(audit.partialFingerprints).toBeUndefined();
  });

  it("puts both ids in partialFingerprints for formatGateSarif only when present", () => {
    const gateDoc = JSON.parse(
      formatGateSarif(
        [
          {
            name: "block",
            level: "error",
            count: 1,
            max: 0,
            rows: [
              {
                file_path: "a.ts",
                name: "foo",
                signal_id: ID,
                evidence_hash: HASH,
              },
            ],
          },
        ],
        [],
      ),
    );
    const gateResult = gateDoc.runs[0].results[0];
    expect(gateResult.ruleId).toBe("codemap.gate.block");
    expect(gateResult.level).toBe("error");
    expect(gateResult.message.text).toBe("block: foo");
    expect(gateResult.partialFingerprints).toEqual({
      signal_id: ID,
      evidence_hash: HASH,
    });

    const plainDoc = JSON.parse(
      formatGateSarif(
        [
          {
            name: "plain",
            level: "warning",
            count: 1,
            max: 0,
            rows: [{ file_path: "a.ts", name: "foo" }],
          },
        ],
        [],
      ),
    );
    expect(plainDoc.runs[0].results[0].partialFingerprints).toBeUndefined();
  });

  it("annotates a gate finding that has no file", () => {
    const rows = [{ name: "foo" }];
    expect(
      formatGateAnnotations(
        [{ name: "block", level: "error", count: 1, max: 0, rows }],
        [],
      ),
    ).toBe("::error::block: 1 found, your limit is 0\n::error::block: foo");
    expect(formatAnnotations({ rows })).toBe("");
  });

  it("appends the whole id in annotations and keeps percent escaping", () => {
    expect(
      formatAnnotations({
        rows: [{ file_path: "a.ts", line_start: 1, name: "x", signal_id: ID }],
        messagePrefix: "gate",
      }),
    ).toBe(`::notice file=a.ts,line=1::gate: x ${ID}`);
    expect(
      formatAnnotations({
        rows: [
          { file_path: "a.ts", line_start: 1, name: "50%", signal_id: ID },
        ],
        messagePrefix: "gate",
      }),
    ).toBe(`::notice file=a.ts,line=1::gate: 50%25 ${ID}`);
    expect(
      formatAnnotations({
        rows: [{ file_path: "a.ts", name: "x" }],
      }),
    ).toBe("::notice file=a.ts::x");
  });
});
