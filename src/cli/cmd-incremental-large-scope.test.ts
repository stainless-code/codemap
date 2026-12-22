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
        return db
          .query(
            `SELECT COUNT(*) AS bindings, COUNT(s.id) AS resolved, COUNT(DISTINCT r.file_path) AS files
           FROM bindings b JOIN "references" r ON r.id = b.reference_id
           LEFT JOIN symbols s ON s.id = b.resolved_symbol_id AND s.name = r.name`,
          )
          .get() as { bindings: number; resolved: number; files: number };
      } finally {
        db.close();
      }
    };
    try {
      writeFileSync(join(root, "shared.ts"), "export const x = 1;\n");
      const uses = Array(400).fill("x").join(",");
      for (let i = 0; i < 400; i++) {
        writeFileSync(
          join(root, `f${i}.ts`),
          `import { x } from "./shared";\nexport const a${i} = [${uses}];\n`,
        );
      }
      index("--full");
      appendFileSync(join(root, "shared.ts"), "// changed\n");
      const incremental = index();
      expect(incremental.bindings).toBeGreaterThan(160_000);
      expect(incremental).toEqual(index("--full"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);
