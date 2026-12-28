import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { gitSpawnEnv } from "../git-env";

const indexTs = join(import.meta.dir, "..", "index.ts");

export function createRenameProject() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-rename-")));

  async function run(args: string[]) {
    const proc = Bun.spawn([process.execPath, indexTs, ...args], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...gitSpawnEnv(), CODEMAP_ROOT: root },
    });
    const [out, err, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, out, err };
  }

  function write(files: Record<string, string>) {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), body);
    }
  }

  return {
    root,
    run,
    write,
    async index(files: Record<string, string>) {
      write(files);
      const index = await run(["--full"]);
      if (index.exitCode !== 0) throw new Error(index.err);
    },
    read(names: string[]): Record<string, string> {
      return Object.fromEntries(
        names.map((name) => [name, readFileSync(join(root, name), "utf8")]),
      );
    },
    remove() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
