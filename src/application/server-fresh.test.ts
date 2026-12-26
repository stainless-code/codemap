import { expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { initGitRepository, writeProjectFiles } from "../test-helpers/git-repo";
import { serverClients } from "../test-helpers/server-clients";
import type { Ask } from "../test-helpers/server-clients";
import { tempDirs } from "../test-helpers/temp-dirs";

const ROUNDS = 50;

const tempDir = tempDirs();
const { startMcp, startHttp } = serverClients();

function project() {
  const root = tempDir("codemap-server-fresh-");
  initGitRepository(root);
  writeProjectFiles(root, { "src/a.ts": "export const start = 1;\n" });
  return root;
}

async function isFound(ask: Ask, name: string): Promise<boolean> {
  const answer = JSON.parse(await ask("show", { name })) as {
    matches?: unknown[];
    error?: string;
  };
  if (answer.matches !== undefined) return answer.matches.length > 0;
  expect(answer.error).toContain(`no symbol named "${name}"`);
  return false;
}

async function findOldAnswers(
  start: (root: string) => Promise<Ask>,
): Promise<string[]> {
  const root = project();
  const ask = await start(root);
  expect(await isFound(ask, "start")).toBe(true);

  const old: string[] = [];
  const expectFound = async (name: string, wanted: boolean) => {
    if ((await isFound(ask, name)) !== wanted) old.push(name);
  };
  for (let i = 1; i <= ROUNDS; i++) {
    const source = (name: string) => `export const ${name}${i} = 1;\n`;
    writeProjectFiles(root, { "src/a.ts": source("edited") });
    const edited = expectFound(`edited${i}`, true);

    writeProjectFiles(root, { [`src/new${i}/b.ts`]: source("created") });
    const created = expectFound(`created${i}`, true);

    rmSync(join(root, `src/new${i - 1}/b.ts`), { force: true });
    const deleted = expectFound(`created${i - 1}`, false);
    await Promise.all([edited, created, deleted]);
  }
  return old;
}

it.each([
  ["mcp", startMcp],
  ["http", startHttp],
])(
  "an audit over %s counts a file from just before it",
  async (_, start) => {
    const root = project();
    const ask = await start(root);
    await ask("save_baseline", {
      name: "before-files",
      sql: "SELECT path FROM files",
    });
    writeProjectFiles(root, { "src/new.ts": "export const added = 1;\n" });
    const audit = JSON.parse(
      await ask("audit", { baseline_prefix: "before" }),
    ) as { deltas: { files: { added: unknown[] } } };
    expect(audit.deltas.files.added).toEqual([{ path: "src/new.ts" }]);
  },
  30_000,
);

it("a server never answers from before an edit, a new or a deleted file", async () => {
  const [mcp, http] = await Promise.all(
    [startMcp, startHttp].map(findOldAnswers),
  );
  expect({ mcp, http }).toEqual({ mcp: [], http: [] });
}, 60_000);
