import { Worker } from "node:worker_threads";

import { refreshStaleIndex } from "./application/run-index";
import type { IndexChildReply } from "./application/server-indexing";
import type { ResolvedCodemapConfig } from "./config";
import { configureResolver } from "./resolver";
import { getProjectRoot, getTsconfigPath, initCodemap } from "./runtime";

/**
 * Ends this process within half a second after the server is gone, also after
 * `kill -9`. "disconnect" is not enough: after parsing, a rebuild keeps the main
 * thread busy until its end. The open transaction is rolled back.
 */
const END_WITH_SERVER = `
const { workerData: serverPid } = require("node:worker_threads");
setInterval(() => {
  let gone = process.ppid !== serverPid;
  try { process.kill(serverPid, 0); } catch { gone = true; }
  if (gone) process.kill(process.pid, "SIGKILL");
}, 500);`;

/** Entry of the process that rebuilds the index for `codemap mcp` / `serve`. */
new Worker(END_WITH_SERVER, {
  eval: true,
  workerData: Number(process.argv[2]),
}).unref();

process.once("message", async (config: ResolvedCodemapConfig) => {
  initCodemap(config);
  configureResolver(getProjectRoot(), getTsconfigPath());
  const reply: IndexChildReply = await refreshStaleIndex().then(
    (result) => ({ ok: true, result }),
    (error: unknown) => ({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.send!(reply, () => process.disconnect!());
});
