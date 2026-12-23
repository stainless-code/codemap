import { rmSync } from "node:fs";

const RETRYABLE = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"]);

/** Windows can hold files for a moment after the process that used them ended. */
export async function removeTree(root: string): Promise<void> {
  const deadline = Date.now() + (process.platform === "win32" ? 10_000 : 0);
  for (;;) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      const { code = "" } = error as NodeJS.ErrnoException;
      if (!RETRYABLE.has(code) || Date.now() >= deadline) throw error;
      await Bun.sleep(100);
    }
  }
}
