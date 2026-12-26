import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  commitProjectFiles,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const makeDir = tempDirs();
const CLI = join(import.meta.dir, "..", "index.ts");
const GITHUB_LIMIT = 65_536;

const numbers = (count: number) => Array.from({ length: count }, (_, i) => i);

function project(files: Record<string, string>): string {
  const root = makeDir("codemap-comment-");
  initGitRepository(root);
  commitProjectFiles(root, "base", files);
  return root;
}

function run(root: string, ...args: string[]): string {
  const { stdout, stderr } = Bun.spawnSync(
    [process.execPath, CLI, "--root", root, ...args],
    { cwd: root, env: { ...process.env } },
  );
  expect(stderr.toString()).not.toContain("rror");
  return stdout.toString();
}

const EMPTY = makeDir("codemap-comment-input-");

function comment(document: object): string {
  const input = join(EMPTY, "input.json");
  writeFileSync(input, JSON.stringify(document));
  return run(EMPTY, "pr-comment", input);
}

function expectFits(markdown: string): void {
  expect([...markdown].length).toBeLessThanOrEqual(GITHUB_LIMIT);
  const html = Bun.markdown.html(markdown);
  expect(html.replace(/<code>[^<]*<\/code>/g, "")).not.toContain("`");
  expect(markdown.split("<details>")).toHaveLength(
    markdown.split("</details>").length,
  );
}

interface Section {
  head: string;
  rows: string[];
  left: number;
  command: string | undefined;
}

function sectionsOf(markdown: string): Section[] {
  return markdown
    .split("\n### ")
    .slice(1)
    .map((section) => {
      const lines = section.split("\n");
      const items = lines.filter((line) => line.startsWith("- "));
      const [, left = "0", command] =
        /^- … and (\d+) more(?:: `(.+)` with the same options lists all)?$/.exec(
          items.at(-1) ?? "",
        ) ?? [];
      return {
        head: lines[0]!,
        rows: left === "0" ? items : items.slice(0, -1),
        left: Number(left),
        command,
      };
    });
}

const FOLDER = `src/${"a-long-folder-name/".repeat(4)}`;
const names = (count: number, name: (i: number) => string) =>
  `SELECT value AS name, '${FOLDER}' || value || '.ts' AS file_path FROM json_each('${JSON.stringify(numbers(count).map(name))}')`;

const failing = (name: string, sql: string) => ({ name, sql, level: "error" });
const manyGates = numbers(11).map((i) =>
  failing(
    `gate ${i}`,
    names(60 + i, (n) => `an_export_with_a_name_${n}`),
  ),
);

function gateComments(gates: object[]): [string, string] {
  const root = project({
    "src/a.ts": "export const a = 1;\n",
    ".codemap/config.json": JSON.stringify({ gates }),
  });
  const sarif = join(root, "gate.sarif");
  writeFileSync(sarif, run(root, "gate", "--format", "sarif"));
  return [
    run(root, "gate", "--format", "markdown"),
    run(root, "pr-comment", sarif),
  ];
}

describe("the comment of a gate", () => {
  it("leaves out rows of 11 gates evenly", () => {
    const passing = { ...manyGates[0], name: "passes", max: 100 };
    const comments = gateComments([...manyGates, passing]);
    for (const markdown of comments) {
      expectFits(markdown);
      expect(markdown.length).toBeGreaterThan(GITHUB_LIMIT - 3000);
      const sections = sectionsOf(markdown).filter(({ left }) => left > 0);
      expect(sections).toHaveLength(11);
      for (const [i, { head, rows, left, command }] of sections.entries()) {
        expect(head).toContain(`gate ${i}\``);
        expect(rows.length + left).toBe(60 + i);
        expect(rows.length).toBeWithin(20, 50);
        expect(command).toBe("codemap gate --json");
        expect(markdown).toContain(`${60 + i} found, your limit is 0`);
      }
      const shown = sections.map(({ rows }) => rows.length);
      expect(Math.max(...shown) - Math.min(...shown)).toBeLessThanOrEqual(1);
    }
    expect(comments[0]).toContain("pass (error): 60 found, your limit is 100");
  });

  it("keeps the rows of the others when one gate has very long names", () => {
    const long = failing(
      "long",
      names(60, (n) => `${n}_`.padEnd(5000, "x")),
    );
    for (const markdown of gateComments([long, ...manyGates.slice(0, 3)])) {
      expectFits(markdown);
      const [first, ...others] = sectionsOf(markdown);
      expect(first!.rows.length).toBeWithin(1, 12);
      expect(first!.rows.length + first!.left).toBe(60);
      for (const { rows } of others) expect(rows).toHaveLength(50);
    }
  });

  it("names a gate whose rows don't fit at all", () => {
    const huge = failing(
      "huge",
      names(2, (n) => `${n}`.padEnd(70_000, "x")),
    );
    for (const markdown of gateComments([huge, manyGates[0]!])) {
      expectFits(markdown);
      const [first, second] = sectionsOf(markdown);
      expect(first).toMatchObject({ rows: [], left: 2 });
      expect(second!.rows).toHaveLength(50);
    }
  });

  it("counts characters, not bytes", () => {
    const signs = "名".repeat(400);
    const wide = numbers(4).map((i) =>
      failing(
        `${signs} ${i}`,
        names(60, (n) => `${signs}${n}`),
      ),
    );
    for (const markdown of gateComments(wide)) {
      expectFits(markdown);
      expect(markdown.length).toBeGreaterThan(GITHUB_LIMIT - 5000);
      expect(Buffer.byteLength(markdown)).toBeGreaterThan(2 * GITHUB_LIMIT);
    }
    const emoji = failing(
      "🔥",
      names(60, (n) => "🔥".repeat(3000) + n),
    );
    for (const markdown of gateComments([emoji])) expectFits(markdown);
  });

  it("leaves nothing out when the whole report fits", () => {
    const gates = numbers(550).map((i) =>
      failing(`gate ${i}`, "SELECT 'a.ts' AS file_path"),
    );
    const [markdown] = gateComments(gates);
    expectFits(markdown!);
    expect(markdown).toContain("gate 549");
    expect(markdown).not.toContain("more");
  });

  it("says so when not even the names of the gates fit", () => {
    const gates = numbers(400).map((i) =>
      failing(`${"long ".repeat(40)}${i}`, "SELECT path FROM files LIMIT 1"),
    );
    const comments = gateComments(gates);
    for (const markdown of comments) {
      expectFits(markdown);
      expect(markdown).toContain("too long for a comment");
      expect(markdown).toContain("`codemap gate --json`");
    }
    expect(comments[0]).toContain("Status: fail");
  });

  it("says which command lists the rows beyond the first 50", () => {
    for (const markdown of gateComments([manyGates[0]!])) {
      expect(sectionsOf(markdown)).toMatchObject([
        { left: 10, command: "codemap gate --json" },
      ]);
    }
  });
});

const rowsFor = (name: string) =>
  numbers(70).map((i) => ({ file_path: `${FOLDER}${name}/${i}`.repeat(4) }));

it("fits the comment of an audit", () => {
  const delta = {
    base: { source: "ref", ref: "main", sha: "0123456789" },
    added: rowsFor("added"),
    removed: rowsFor("removed"),
  };
  const deltas = { files: delta, dependencies: delta, deprecated: delta };
  const markdown = comment({ head: {}, deltas });
  expectFits(markdown);
  expect(markdown).toContain("**deprecated**: +70 / -70");
  const left = markdown.match(/and \d+ more: `codemap audit --json`/g);
  expect(left).toHaveLength(6);
  expect(markdown.length).toBeGreaterThan(GITHUB_LIMIT - 3000);
});

it("names the command that fits the report", () => {
  const results = (ruleId: string) =>
    numbers(60).map((i) => ({ ruleId, message: { text: `finding ${i}` } }));
  const ids = [
    "codemap.audit.files-added",
    "codemap.fan-in",
    "codemap.adhoc",
    "other.rule",
  ];
  const markdown = comment({
    version: "2.1.0",
    runs: [{ tool: { driver: {} }, results: ids.flatMap(results) }],
  });
  expect(sectionsOf(markdown).map(({ command }) => command)).toEqual([
    "codemap audit --json",
    "codemap query --recipe fan-in --json",
    undefined,
    undefined,
  ]);
  expect(markdown.match(/and 10 more/g)).toHaveLength(4);
});

it("fits the comment about a change", () => {
  const exported = (kind: string) =>
    numbers(400)
      .map(
        (i) => `export const ${kind}_${"x".repeat(60)}${i} = ${kind.length};\n`,
      )
      .join("");
  const file = `${FOLDER}${FOLDER}changed.ts`;
  const root = project({ [file]: exported("old") });
  writeProjectFiles(root, {
    [file]: exported("old").replaceAll("= 3", "= 4") + exported("added"),
  });
  const markdown = run(root, "changes", "--limit", "-1");
  expectFits(markdown);
  expect(markdown.length).toBeGreaterThan(GITHUB_LIMIT - 3000);
  expect(markdown).toContain("400 changed, 400 added");
  const sections = sectionsOf(markdown);
  for (const { rows, left, command } of sections.slice(0, 2)) {
    expect(rows.length).toBeGreaterThan(50);
    expect(rows.length + left).toBe(400);
    expect(command).toBe("codemap changes --json");
  }
  expect(markdown).toContain("### Unknown");
});
