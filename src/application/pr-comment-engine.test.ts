import { describe, expect, it } from "bun:test";

import {
  HOSTILE_NAMES,
  HOSTILE_TEXT,
  textOutsideCode,
} from "../test-helpers/hostile-names";
import { formatGateSarif } from "./output-formatters";
import {
  detectCommentInputShape,
  renderAuditComment,
  renderGateComment,
  renderSarifComment,
} from "./pr-comment-engine";

describe("detectCommentInputShape", () => {
  it("identifies audit envelopes by the deltas field", () => {
    expect(detectCommentInputShape({ head: {}, deltas: {} })).toBe("audit");
  });

  it("identifies SARIF docs by the runs[] field", () => {
    expect(detectCommentInputShape({ version: "2.1.0", runs: [] })).toBe(
      "sarif",
    );
  });

  it("returns 'empty' for {}", () => {
    expect(detectCommentInputShape({})).toBe("empty");
  });

  it("returns 'unknown' for arbitrary objects", () => {
    expect(detectCommentInputShape({ something: "else" })).toBe("unknown");
  });

  it("returns 'unknown' for non-objects", () => {
    expect(detectCommentInputShape("hello")).toBe("unknown");
    expect(detectCommentInputShape(null)).toBe("unknown");
    expect(detectCommentInputShape(42)).toBe("unknown");
  });
});

describe("renderAuditComment", () => {
  it("emits ✅ when no drift across deltas", () => {
    const r = renderAuditComment({
      head: {},
      deltas: {
        files: { base: { source: "ref", ref: "main" }, added: [], removed: [] },
      },
    });
    expect(r.findings_count).toBe(0);
    expect(r.kind).toBe("audit");
    expect(r.markdown).toContain("✅");
    expect(r.markdown).toContain("No structural drift");
  });

  it("renders summary line + per-delta sections for added rows", () => {
    const r = renderAuditComment({
      head: { sha: "abc12345" },
      deltas: {
        files: {
          base: { source: "ref", ref: "origin/main", sha: "deadbeef0000" },
          added: [{ path: "src/new.ts" }],
          removed: [],
        },
        dependencies: {
          base: { source: "baseline", name: "base-dependencies" },
          added: [
            { from_path: "src/a.ts", to_path: "src/b.ts" },
            { from_path: "src/c.ts", to_path: "src/d.ts" },
          ],
          removed: [],
        },
      },
    });
    expect(r.findings_count).toBe(3);
    expect(r.markdown).toContain("**files**: +1 / -0");
    expect(r.markdown).toContain("**dependencies**: +2 / -0");
    expect(r.markdown).toContain("### files");
    expect(r.markdown).toContain("### dependencies");
    expect(r.markdown).toContain("`src/new.ts`");
    expect(r.markdown).toContain("`src/a.ts` → `src/b.ts`");
    expect(r.markdown).toContain("origin/main");
    expect(r.markdown).toContain("base-dependencies");
  });

  it("collapses lists >50 rows", () => {
    const added: Record<string, unknown>[] = [];
    for (let i = 0; i < 75; i++) added.push({ path: `src/f${i}.ts` });
    const r = renderAuditComment({
      head: {},
      deltas: {
        files: {
          base: { source: "ref", ref: "main", sha: "abc" },
          added,
          removed: [],
        },
      },
    });
    expect(r.findings_count).toBe(75);
    expect(r.markdown).toContain("… and 25 more");
  });

  it("includes removed rows in their own collapsed section", () => {
    const r = renderAuditComment({
      head: {},
      deltas: {
        deprecated: {
          base: { source: "ref", ref: "main", sha: "abc" },
          added: [],
          removed: [{ name: "oldFn", kind: "function", file_path: "src/x.ts" }],
        },
      },
    });
    expect(r.markdown).toContain("➖ 1 removed");
    expect(r.markdown).toContain("`oldFn`");
  });
});

describe("renderSarifComment", () => {
  it("emits ✅ when no findings", () => {
    const r = renderSarifComment({
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "codemap", rules: [] } },
          results: [],
        },
      ],
    });
    expect(r.findings_count).toBe(0);
    expect(r.markdown).toContain("✅");
  });

  it("keeps a SARIF path with a lone % whole", () => {
    const r = renderSarifComment({
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "codemap", rules: [] } },
          results: [
            {
              ruleId: "codemap.deprecated-symbols",
              message: { text: "oldFn is deprecated" },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: "src/100%.ts" },
                    region: { startLine: 3 },
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(r.findings_count).toBe(1);
    expect(r.markdown).toContain("src/100%.ts");
  });

  it("groups results by ruleId in summary + sections", () => {
    const r = renderSarifComment({
      version: "2.1.0",
      runs: [
        {
          tool: {
            driver: {
              name: "codemap",
              rules: [
                {
                  id: "codemap.deprecated-symbols",
                  name: "deprecated-symbols",
                },
                {
                  id: "codemap.exported-functions-without-callers",
                  name: "exported-functions-without-callers",
                },
              ],
            },
          },
          results: [
            {
              ruleId: "codemap.deprecated-symbols",
              message: { text: "oldFn is deprecated" },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: "src/a.ts" },
                    region: { startLine: 12 },
                  },
                },
              ],
            },
            {
              ruleId: "codemap.deprecated-symbols",
              message: { text: "anotherFn is deprecated" },
            },
            {
              ruleId: "codemap.exported-functions-without-callers",
              message: { text: "deadFn never called" },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: "src/b.ts" },
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(r.findings_count).toBe(3);
    expect(r.markdown).toContain("`codemap.deprecated-symbols`: 2");
    expect(r.markdown).toContain(
      "`codemap.exported-functions-without-callers`: 1",
    );
    expect(r.markdown).toContain("### `codemap.deprecated-symbols` (2)");
    expect(r.markdown).toContain(
      "### `codemap.exported-functions-without-callers` (1)",
    );
    expect(r.markdown).toContain("`src/a.ts:12`");
    expect(r.markdown).toContain("`src/b.ts`");
    expect(r.markdown).toContain("anotherFn is deprecated");
  });

  it("collapses results lists >50 entries per rule", () => {
    const results = [];
    for (let i = 0; i < 75; i++) {
      results.push({
        ruleId: "codemap.bulk",
        message: { text: `finding ${i}` },
      });
    }
    const r = renderSarifComment({
      version: "2.1.0",
      runs: [
        {
          tool: {
            driver: {
              name: "codemap",
              rules: [{ id: "codemap.bulk", name: "bulk" }],
            },
          },
          results,
        },
      ],
    });
    expect(r.findings_count).toBe(75);
    expect(r.markdown).toContain("… and 25 more");
  });

  it("aggregates results across multi-run SARIF docs (not just runs[0])", () => {
    const r = renderSarifComment({
      version: "2.1.0",
      runs: [
        {
          tool: {
            driver: { name: "codemap", rules: [{ id: "rule.a", name: "a" }] },
          },
          results: [{ ruleId: "rule.a", message: { text: "from run 0" } }],
        },
        {
          tool: {
            driver: { name: "other", rules: [{ id: "rule.b", name: "b" }] },
          },
          results: [
            { ruleId: "rule.b", message: { text: "from run 1" } },
            { ruleId: "rule.b", message: { text: "another from run 1" } },
          ],
        },
      ],
    });
    expect(r.findings_count).toBe(3);
    expect(r.markdown).toContain("from run 0");
    expect(r.markdown).toContain("from run 1");
    expect(r.markdown).toContain("another from run 1");
  });
});

describe("renderGateComment signal ids", () => {
  const ID = "sig_0123456789abcdef0123456789abcdef";

  function gateWith(rows: Record<string, unknown>[]) {
    return {
      status: "fail" as const,
      gates: [
        {
          name: "block",
          level: "error" as const,
          status: "fail" as const,
          count: rows.length,
          max: 0,
          rows,
        },
      ],
    };
  }

  it("shows the whole id on every listed finding", () => {
    const md = renderGateComment(
      "fail",
      gateWith([
        {
          file_path: "src/a.ts",
          name: "foo",
          kind: "function",
          line_start: 1,
          signal_id: ID,
        },
        { file_path: "src/b.ts", line_start: 2, signal_id: ID },
        { from_path: "src/c.ts", to_path: "src/d.ts", signal_id: ID },
      ]).gates,
      [],
    );
    expect(md).toContain(ID);
    expect(md.split(ID)).toHaveLength(4);
    expect(md).not.toMatch(/sig_[0-9a-f]{1,31}[^0-9a-f]/);
  });

  it("never shows a cut id when the comment slices past 50 rows", () => {
    const rows = Array.from({ length: 75 }, (_, i) => ({
      file_path: `src/f${i}.ts`,
      name: `f${i}`,
      line_start: 1,
      signal_id: `sig_${i.toString(16).padStart(32, "0")}`,
    }));
    const md = renderGateComment("fail", gateWith(rows).gates, []);
    expect(md).toContain("… and 25 more");
    expect(md).toContain(rows[0]!.signal_id);
    expect(md).toContain(rows[49]!.signal_id);
    expect(md).not.toContain(rows[50]!.signal_id);
    expect(md).not.toMatch(/sig_[0-9a-f]{1,31}(?![0-9a-f])/);
  });

  it("carries SARIF fingerprint ids into the PR comment", () => {
    const r = renderSarifComment({
      version: "2.1.0",
      runs: [
        {
          tool: {
            driver: {
              name: "codemap",
              rules: [{ id: "codemap.gate.r", name: "r" }],
            },
          },
          results: [
            {
              ruleId: "codemap.gate.r",
              message: { text: "finding" },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: "src/a.ts" },
                    region: { startLine: 1 },
                  },
                },
              ],
              partialFingerprints: { signal_id: ID },
            },
          ],
        },
      ],
    });
    expect(r.markdown).toContain(ID);
  });

  it("shows no id for a SARIF result that is not from a gate", () => {
    const r = renderSarifComment({
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "other", rules: [{ id: "r", name: "r" }] } },
          results: [
            {
              ruleId: "r",
              message: { text: "finding" },
              partialFingerprints: { signal_id: ID },
            },
          ],
        },
      ],
    });
    expect(r.markdown).not.toContain(ID);
  });

  it("shows no id for audit rows with a column of that name", () => {
    const row = { file_path: "src/a.ts", name: "foo", signal_id: ID };
    const r = renderAuditComment({
      deltas: {
        files: {
          base: { source: "ref", ref: "main", sha: "abc" },
          added: [row],
          removed: [],
        },
      },
    } as never);
    expect(r.markdown).not.toContain(ID);
  });
});

describe("names that come from a pull request", () => {
  it("can't break out of the comment", () => {
    for (const name of HOSTILE_NAMES) {
      const row = { file_path: name, name, kind: name, line_start: 1 };
      const gate = {
        name,
        status: "fail",
        level: "error",
        count: 1,
        max: 0,
        rows: [
          { ...row, signal_id: name },
          { from_path: name, path: name },
        ],
      } as const;
      const comments = [
        renderGateComment("fail", [gate as never], [name]),
        renderAuditComment({
          deltas: {
            files: {
              base: { source: "ref", ref: name, sha: "abc" },
              added: [row, { other: name }],
              removed: [],
            },
          },
        } as never).markdown,
        renderSarifComment(JSON.parse(formatGateSarif([gate as never], [name])))
          .markdown,
      ];
      for (const comment of comments) {
        expect(textOutsideCode(comment)).not.toMatch(HOSTILE_TEXT);
      }
    }
  });
});
