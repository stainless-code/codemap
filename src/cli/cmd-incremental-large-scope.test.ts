import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const distEntry = join(repoRoot, "dist", "index.mjs");
// Only Node runs out of stack here, so the source run alone proves nothing.
const runtimes: [name: string, command: string[]][] = [
  ["bun source", [process.execPath, join(repoRoot, "src", "index.ts")]],
  ...(existsSync(distEntry)
    ? [["node dist", ["node", distEntry]] as [string, string[]]]
    : []),
];

it.each(runtimes)(
  "re-resolves 160,000 references after one edit (%s)",
  (_name, command) => {
    const root = mkdtempSync(join(tmpdir(), "codemap-large-scope-"));
    const index = (...args: string[]) => {
      const run = Bun.spawnSync([...command, "--root", root, ...args], {
        stdin: "ignore",
      });
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      const db = new Database(join(root, ".codemap", "index.db"));
      try {
        return [
          `SELECT r.file_path, r.line_start, r.column_start, b.resolution_kind, s.file_path, s.name
           FROM bindings b JOIN "references" r ON r.id = b.reference_id
           LEFT JOIN symbols s ON s.id = b.resolved_symbol_id ORDER BY 1, 2, 3`,
          `SELECT c.file_path, c.caller_scope, c.callee_name, s.file_path, s.name
           FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id ORDER BY 1, 2, 3`,
          `SELECT h.child_file_path, h.child_name, h.base_file_path, s.name
           FROM type_heritage h LEFT JOIN symbols s ON s.id = h.base_symbol_id ORDER BY 1, 2`,
        ].map((sql) => {
          const rows = db.query(sql).values();
          return { count: rows.length, hash: Bun.hash(JSON.stringify(rows)) };
        });
      } finally {
        db.close();
      }
    };
    try {
      writeFileSync(
        join(root, "shared.ts"),
        "export const x = 1;\nexport function run() {}\nexport class Base {}\n",
      );
      const uses = Array(400).fill("x").join(",");
      for (let i = 0; i < 400; i++) {
        writeFileSync(
          join(root, `f${i}.ts`),
          `import { Base, run, x } from "./shared";\nexport const a${i} = [${uses}];\nexport class C${i} extends Base {}\nrun();\n`,
        );
      }
      index("--full");
      appendFileSync(join(root, "shared.ts"), "// changed\n");
      const incremental = index();
      expect(incremental[0]!.count).toBeGreaterThan(160_000);
      expect(incremental[1]!.count).toBe(400);
      expect(incremental[2]!.count).toBe(400);
      expect(incremental).toEqual(index("--full"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);
