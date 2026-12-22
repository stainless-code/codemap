import { refreshStaleIndex } from "./application/run-index";
import type { IndexChildReply } from "./application/server-indexing";
import type { ResolvedCodemapConfig } from "./config";
import { configureResolver } from "./resolver";
import { getProjectRoot, getTsconfigPath, initCodemap } from "./runtime";

/** Entry of the process that rebuilds the index for `codemap mcp` / `serve`. */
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
