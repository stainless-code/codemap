import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { tempDirs } from "./test-helpers/temp-dirs";

const tempDir = tempDirs();

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a busy process ends after its parent was killed", async () => {
  const folder = tempDir("codemap-end-with-parent-");
  const child = join(folder, "child.ts");
  const parent = join(folder, "parent.ts");
  const module = JSON.stringify(join(import.meta.dir, "end-with-parent.ts"));
  writeFileSync(
    child,
    `import { endWithParent } from ${module};
endWithParent(Number(process.argv[2]));
const end = Date.now() + 15_000;
setTimeout(() => {
  console.log(process.pid);
  while (Date.now() < end) {}
}, 200);`,
  );
  writeFileSync(
    parent,
    `import { spawn } from "node:child_process";
spawn(process.execPath, [${JSON.stringify(child)}, String(process.pid)], { stdio: "inherit" });
setInterval(() => {}, 1_000);`,
  );
  const running = spawn(process.execPath, [parent], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [output] = await once(running.stdout, "data");
  const pid = Number(output);
  await wait(700);
  expect(isRunning(pid)).toBe(true);

  running.kill("SIGKILL");
  const limit = Date.now() + 5_000;
  while (isRunning(pid) && Date.now() < limit) await wait(50);
  expect(isRunning(pid)).toBe(false);
}, 20_000);
