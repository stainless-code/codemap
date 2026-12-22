import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const distEntry = join(repoRoot, "dist", "index.mjs");
const runtimes: [name: string, command: string[]][] = [
  ["bun source", [process.execPath, join(repoRoot, "src", "index.ts")]],
  ...(existsSync(distEntry)
    ? [["node dist", ["node", distEntry]] as [string, string[]]]
    : []),
];
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const crashes: Record<string, string> = {
  "minify.css":
    ".x{grid-template-rows:1px;grid-template-columns:2px;grid-template-areas:}",
  "nesting.css": "@media x{".repeat(20_000) + "}".repeat(20_000),
};

function project(fillers: number): string {
  const root = mkdtempSync(join(tmpdir(), "codemap-css-crash-"));
  roots.push(root);
  const files: Record<string, string> = {
    ...crashes,
    "good.css": ".good { --size: 1px; }\n",
    "b.ts": "export const x = 1;\n",
  };
  for (let i = 0; i < fillers; i++) files[`f${i}.css`] = `.f${i} {}\n`;
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(root, path), content);
  }
  return root;
}

describe.each(runtimes)(
  "a stylesheet that crashes the CSS parser (%s)",
  (_name, command) => {
    function codemap(root: string, ...args: string[]) {
      const proc = Bun.spawnSync([...command, "--root", root, ...args], {
        cwd: root,
        env: process.env,
      });
      return {
        exitCode: proc.exitCode,
        out: proc.stdout.toString(),
        err: proc.stderr.toString(),
      };
    }
    function query<T>(root: string, sql: string): T[] {
      return JSON.parse(codemap(root, "query", "--json", sql).out) as T[];
    }

    it.each([
      ["a small project", 0],
      ["a project large enough for workers", 40],
    ])(
      "is reported while the rest of %s is indexed",
      (_size, fillers) => {
        const root = project(fillers);
        const run = codemap(root, "--full");
        expect(run.exitCode).toBe(0);
        expect(run.err).not.toContain("panicked");
        for (const path of Object.keys(crashes)) {
          expect(run.err).toContain(`Parse error in ${path}`);
        }
        expect(
          query(root, "SELECT file_path, message FROM parse_errors ORDER BY 1"),
        ).toEqual(
          Object.keys(crashes).map((file_path) => ({
            file_path,
            message: "parser threw: the CSS parser crashed on this file",
          })),
        );
        expect(
          query(
            root,
            "SELECT (SELECT COUNT(*) FROM files) AS files, (SELECT COUNT(*) FROM css_classes) AS classes, (SELECT COUNT(*) FROM symbols) AS symbols",
          ),
        ).toEqual([{ files: fillers + 4, classes: fillers + 1, symbols: 1 }]);
      },
      60_000,
    );

    it("is not parsed again until it changes", () => {
      const root = project(0);
      codemap(root, "--full");
      const again = codemap(root);
      expect(again.exitCode).toBe(0);
      expect(again.err).not.toContain("Parse error");

      for (const path of Object.keys(crashes)) {
        writeFileSync(join(root, path), ".fixed {}\n");
      }
      expect(codemap(root).exitCode).toBe(0);
      expect(query(root, "SELECT file_path FROM parse_errors")).toEqual([]);
    }, 60_000);
  },
);
