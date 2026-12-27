/** Answers of a small project, to compare them with the fields that the pages describe. */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import {
  commitProjectFiles,
  initGitRepository,
  writeProjectFiles,
} from "../../../src/test-helpers/git-repo";
import type { Described } from "./content-rules";

const LONG = `export const long = "${"needle ".repeat(60)}";\n`;
const BASE = {
  "package.json": JSON.stringify({
    name: "sample",
    exports: "./src/index.ts",
    dependencies: { "left-pad": "1.0.0" },
  }),
  "src/index.ts":
    'export { used } from "./used";\nexport { gone } from "./gone";\n',
  "src/used.ts": "export function used(a: number) {\n  return a;\n}\n",
  "src/gone.ts": "export const gone = 1;\n",
  "src/last.ts": "export const last = 1;\n",
  "src/user.ts":
    'import { used } from "./used";\nimport { last } from "./last";\nexport const user = () => used(last);\n',
  "src/used.test.ts":
    'import { it } from "vitest";\nimport { used } from "./used";\nit("works", () => used(1));\n',
};
const NOW = {
  "package.json": JSON.stringify({ name: "sample", exports: "./src/index.ts" }),
  "src/index.ts": 'export { used } from "./used";\n',
  "src/used.ts":
    "export function used(a: number, b = 1) {\n  return a + b;\n}\n",
  "src/user.ts":
    'import { used } from "./used";\nexport const user = () => used(2);\n',
  "src/long.ts": LONG,
  "src/nested.ts":
    "export function outer() {\n  return [1].map(function inner() {\n    return 'needle';\n  });\n}\n",
  "src/many.ts": `export function many() {\n${"  use('needle');\n".repeat(60)}}\n`,
  ".codemap/config.json": JSON.stringify({
    testReads: [{ test: "no/such.test.ts", globs: ["src/**"] }],
  }),
};

export async function readAnswers(): Promise<
  Record<"cli" | "lifecycle", Described[]>
> {
  const root = mkdtempSync(join(tmpdir(), "codemap-docs-"));
  const ask = async (...args: string[]): Promise<unknown> => {
    const child = spawn(
      "bun",
      [
        join(import.meta.dirname, "../../../src/index.ts"),
        "--root",
        root,
        ...args,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    return JSON.parse(await text(child.stdout));
  };
  try {
    initGitRepository(root);
    commitProjectFiles(root, "base", BASE);
    writeProjectFiles(root, NOW);
    rmSync(join(root, "src/gone.ts"));
    const context = await ask("context");
    const saved = join(root, "rows.json");
    const [hits, noHit, affected, changes] = await Promise.all([
      ask("search", "needle", "--json", "-C", "1"),
      ask("search", "NEEDLE", "--json"),
      ask("affected", "--json", "--with-summary"),
      ask("changes", "--json"),
      ask("query", "--recipe", "files-largest", "--surface", saved, "--json"),
    ]);
    const surface: unknown = await Bun.file(saved).json();
    return {
      cli: [
        { heading: "search", at: [""], answers: [hits, noHit] },
        { heading: "affected", at: ["summary"], answers: [affected] },
        { heading: "changes", at: ["", "list"], answers: [changes] },
        {
          heading: "Packages that came or went",
          at: ["declared_packages"],
          answers: [changes],
        },
        {
          heading: "What lost its last use",
          at: ["lost_last_use"],
          answers: [changes],
        },
        {
          heading: "The file of `--surface`",
          at: ["rows"],
          answers: [surface],
        },
      ],
      lifecycle: [
        {
          heading: "How current is it?",
          at: ["index_freshness"],
          answers: [context],
        },
      ],
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
