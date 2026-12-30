import { describe, expect, it } from "bun:test";

import {
  HOSTILE_NAMES,
  HOSTILE_TEXT,
  textOutsideCode,
} from "../test-helpers/hostile-names";
import { formatGateSarif } from "./output-formatters";
import { renderGateComment, renderReports } from "./pr-comment-engine";

const renderReport = (report: unknown) => renderReports([report]);

const NO_CHANGE = {
  base: { ref: "main", commit: "0123456789abcdef" },
  files: {
    changed: 0,
    compared: 0,
    tests: 0,
    without_changed_declarations: [],
  },
  declarations: {
    changed: 0,
    added: 0,
    removed: 0,
    moved: 0,
    only_comments: 0,
  },
  changed_settings: [],
  package_names: [],
  removed_exports_in_use: [],
  import_cycles: [],
  grown_cycles: [],
  declared_packages: [],
  lost_last_use: [],
  list: [],
  left_out: 0,
  removed_without_use_outside: [],
  unknown: {
    settings: null,
    without_code: [],
    not_indexed: [],
    not_parsed: [],
    not_in_base_index: [],
    outside_project: 0,
    unresolved_imports: [],
    is_coverage_measured: false,
  },
};
const CHANGE = {
  ...NO_CHANGE,
  import_cycles: [{ kind: "value", files: 2, path: "src/a.ts → src/b.ts" }],
};
const GROWN = {
  grown_cycles: [{ files_before: 2, files: 3, joined: ["src/c.ts"] }],
};
const gate = (status: "pass" | "fail") => ({
  name: "New files",
  status,
  level: "error" as const,
  max: 0,
  count: status === "fail" ? 1 : 0,
  rows: status === "fail" ? [{ path: "src/new.ts" }] : [],
});
const NO_GATES = { status: "pass" as const, gates: [] };
const NO_GATE_CHANGE = { gates: [], settings: [], left_out: 0 };

describe("renderReports", () => {
  const headings = (reports: unknown[]) =>
    renderReports(reports).markdown.match(/^## .+$/gm);

  it("puts the reports in one comment, in their order", () => {
    const gates = { status: "fail", gates: [gate("fail")] };
    expect(headings([gates, CHANGE])).toEqual([
      "## codemap gates",
      "## Changes since `main` (01234567)",
    ]);
    expect(renderReports([gates, CHANGE]).markdown).toContain("`src/new.ts`");
  });

  it("puts a failed gate first, whatever the order", () => {
    const gates = { status: "fail", gates: [gate("pass"), gate("fail")] };
    expect(headings([CHANGE, gates])?.[0]).toBe("## codemap gates");
    expect(
      headings([CHANGE, { status: "pass", gates: [gate("pass")] }]),
    ).toEqual(["## Changes since `main` (01234567)", "## codemap gates"]);
  });

  it("leaves out the gates of a project that has none", () => {
    expect(headings([NO_GATES, CHANGE])).toEqual([
      "## Changes since `main` (01234567)",
    ]);
    expect(
      headings([{ ...NO_GATES, changes: NO_GATE_CHANGE }, CHANGE]),
    ).toHaveLength(1);
    expect(headings([NO_GATES])).toEqual(["## codemap gates"]);
  });

  it("keeps the gates when the change removes the last one", () => {
    const removed = {
      name: "New files",
      change: "removed",
      before: { max: 0, level: "error" },
    };
    const changes = { ...NO_GATE_CHANGE, gates: [removed] };
    const report = renderReports([{ ...NO_GATES, changes }, NO_CHANGE]);
    expect(report.markdown).toContain("## codemap gates");
    expect(report.is_empty).toBe(false);
  });

  it("names a changed setting once", () => {
    const changes = { ...NO_GATE_CHANGE, settings: ["include"] };
    const { markdown } = renderReports([
      { status: "pass", gates: [gate("pass")], changes },
      { ...NO_CHANGE, changed_settings: ["include", "clones"] },
    ]);
    expect(markdown.match(/include/g)).toHaveLength(1);
    expect(markdown).toContain("- Changed settings of Codemap: `clones`\n");
  });

  it("names a changed setting when the section of the gates is left out", () => {
    const changes = { ...NO_GATE_CHANGE, settings: ["include"] };
    const { markdown } = renderReports([
      { ...NO_GATES, changes },
      { ...NO_CHANGE, changed_settings: ["include"] },
    ]);
    expect(markdown).toContain("- Changed settings of Codemap: `include`\n");
  });

  it.each([
    ["nothing changed and no gates", [NO_GATES, NO_CHANGE], true],
    [
      "nothing changed and the gates pass",
      [{ status: "pass", gates: [gate("pass")] }, NO_CHANGE],
      true,
    ],
    [
      "a gate fails",
      [{ status: "fail", gates: [gate("fail")] }, NO_CHANGE],
      false,
    ],
    ["a file joined an old cycle", [{ ...NO_CHANGE, ...GROWN }], false],
    [
      "a file joined an old cycle, and the gates pass",
      [{ status: "pass", gates: [{ ...gate("pass"), ...GROWN }] }],
      false,
    ],
    ["code changed", [NO_GATES, CHANGE], false],
    [
      "a setting changed",
      [NO_GATES, { ...NO_CHANGE, changed_settings: ["include"] }],
      false,
    ],
    ["a command failed", [NO_GATES, { error: "no index" }], false],
    ["SARIF without results", [{ version: "2.1.0", runs: [] }], true],
  ])("knows whether it is empty: %s", (_, reports, isEmpty) => {
    expect(renderReports(reports).is_empty).toBe(isEmpty);
  });

  it("says why a command could not finish", () => {
    expect(
      renderReport({ error: "codemap: no `main` @someone" }).markdown,
    ).toBe("## codemap could not finish\n\n``codemap: no `main` @someone``");
  });

  it.each([[{}], [null], ["text"], [[]], [{ deltas: {} }]])(
    "refuses what is no report: %p",
    (report) => {
      expect(() => renderReport(report)).toThrow("a report must be the output");
    },
  );
});

describe("a SARIF report", () => {
  it("emits ✅ when no findings", () => {
    const r = renderReport({
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "codemap", rules: [] } },
          results: [],
        },
      ],
    });
    expect(r.markdown).toContain("✅");
  });

  it("keeps a SARIF path with a lone % whole", () => {
    const r = renderReport({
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
    expect(r.markdown).toContain("src/100%.ts");
  });

  it("groups results by ruleId in summary + sections", () => {
    const r = renderReport({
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
    const r = renderReport({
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
    expect(r.markdown).toContain("… and 25 more");
  });

  it("aggregates results across multi-run SARIF docs (not just runs[0])", () => {
    const r = renderReport({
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
    expect(r.markdown).toContain("from run 0");
    expect(r.markdown).toContain("from run 1");
    expect(r.markdown).toContain("another from run 1");
  });
});

describe("renderGateComment", () => {
  it("starts with the failed gate and its reason, then the notices and the gates that pass", () => {
    const cycle = (cycle_id: number, file_path: string, path: string) => ({
      cycle_id,
      cycle_size: 3,
      kind: "static",
      file_path,
      path,
    });
    const failed = {
      ...gate("fail"),
      name: "No cycles",
      message: "Move the shared part to a file of its own.",
      count: 2,
      counted: "2 cycles, 4 rows",
      rows: [
        cycle(1, "a.ts", "a.ts -> b.ts -> c.ts -> a.ts"),
        cycle(1, "b.ts", "b.ts -> c.ts -> a.ts -> b.ts"),
        cycle(1, "c.ts", "c.ts -> a.ts -> b.ts -> c.ts"),
        cycle(2, "x.ts", "x.ts -> y.ts -> x.ts"),
      ],
    };
    expect(
      renderGateComment({
        status: "fail",
        generalWarning: "Something to know.",
        gates: [gate("pass"), failed],
      }),
    ).toBe(`## codemap gates

Status: fail

### \`No cycles\`

fail (error): 2 cycles, 4 rows, your limit is 0

\`Move the shared part to a file of its own.\`

- import cycle (static, 3 files): \`a.ts -> b.ts -> c.ts -> a.ts\`
- import cycle (static, 3 files): \`x.ts -> y.ts -> x.ts\`

- \`Something to know.\`

### \`New files\`

pass (error): 0 found, your limit is 0`);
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
      ]),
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
    const md = renderGateComment(gateWith(rows));
    expect(md).toContain("… and 25 more");
    expect(md).toContain(rows[0]!.signal_id);
    expect(md).toContain(rows[49]!.signal_id);
    expect(md).not.toContain(rows[50]!.signal_id);
    expect(md).not.toMatch(/sig_[0-9a-f]{1,31}(?![0-9a-f])/);
  });

  it("carries SARIF fingerprint ids into the PR comment", () => {
    const r = renderReport({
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
    const r = renderReport({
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
        renderGateComment({
          status: "fail",
          gates: [gate],
          warnings: [name],
        } as never),
        renderReport(JSON.parse(formatGateSarif([gate as never], [name])))
          .markdown,
        renderReport({ error: name }).markdown,
      ];
      for (const comment of comments) {
        expect(textOutsideCode(comment)).not.toMatch(HOSTILE_TEXT);
      }
    }
  });
});
