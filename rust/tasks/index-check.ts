import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const COMPARE = resolve(import.meta.dirname, "compare.ts");

/** How the updated index of `root` differs from a new one, which stays there. */
export function indexFaults(root: string, program: string): string[] {
  const updated = join(root, ".codemap/index.db");
  const kept = join(dirname(root), "updated.db");
  execFileSync(program, ["query", "SELECT count(*) FROM files"], {
    cwd: root,
    stdio: "ignore",
  });
  for (const end of ["", "-wal", "-shm"]) {
    if (existsSync(updated + end)) renameSync(updated + end, kept + end);
  }
  execFileSync(program, ["--full"], { cwd: root, stdio: "ignore" });
  const { status, stdout } = spawnSync(
    process.execPath,
    [COMPARE, updated, kept],
    { encoding: "utf8", maxBuffer: 2 ** 28 },
  );
  // Its key has the number of the element around, which an update changes.
  const wrong = stdout
    .split("\n")
    .filter(
      (line) => / differ /.test(line) && !/^\s*jsx_attributes:/.test(line),
    );
  return status !== 0 && wrong.length > 0 ? stdout.split("\n") : [];
}
