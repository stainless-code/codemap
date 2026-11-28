import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import symlinkGolden from "../fixtures/golden/resolution/symlink-root.json";
import { createCodemap } from "./api";
import {
  resetRuntimeForTest,
  installCodemapTestTeardown,
} from "./test-helpers/runtime-reset";
import { canCreateSymlinks } from "./test/symlink-capable";

installCodemapTestTeardown();
const temporaryDirs: string[] = [];
afterEach(() => {
  for (const dir of temporaryDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function temporaryDirectory(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codemap-resolution-")));
  temporaryDirs.push(dir);
  return dir;
}
async function indexGraph(root: string) {
  resetRuntimeForTest();
  const cm = await createCodemap({ root });
  await cm.index({ mode: "full", quiet: true });
  return {
    imports: cm.query(
      "SELECT file_path, source, resolved_path FROM imports ORDER BY file_path, line_number",
    ),
    dependencies: cm.query(
      "SELECT from_path, to_path FROM dependencies ORDER BY from_path, to_path",
    ),
  };
}

test.skipIf(!canCreateSymlinks())(
  "symlinked and real roots match the import graph golden and reject escapes",
  async () => {
    const base = temporaryDirectory();
    const root = join(base, "project");
    mkdirSync(root);
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "index.ts"), "export const value = 1;\n");
    writeFileSync(
      join(root, "consumer.ts"),
      'import { value } from "./index";\nimport { secret } from "./escape";\nexport const result = value + secret;\n',
    );
    writeFileSync(join(base, "outside.ts"), "export const secret = 2;\n");
    symlinkSync(join(base, "outside.ts"), join(root, "escape.ts"));
    const linkedRoot = join(base, "linked-project");
    symlinkSync(root, linkedRoot, "dir");
    expect(await indexGraph(root)).toEqual(symlinkGolden);
    expect(await indexGraph(linkedRoot)).toEqual(symlinkGolden);
    const cm = await createCodemap({ root });
    expect(cm.root).toBe(realpathSync(root));
  },
);
