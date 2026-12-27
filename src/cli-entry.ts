import module from "node:module";
import { join } from "node:path";

/**
 * The file behind the `codemap` command, built as `dist/index.mjs`. It stays
 * apart from the library entry (`src/index.ts`, `dist/library.mjs`), which loads
 * the whole API: a lookup would spend most of its time on that.
 */
async function start(): Promise<void> {
  await keepCompiledCode();
  const { main } = await import("./cli/index.js");
  await main();
}

async function keepCompiledCode(): Promise<void> {
  // External: a static import would make other chunks import this file, which starts the program.
  const { userCacheFolder } = await import("./user-cache.js");
  let folder: string;
  try {
    folder = join(userCacheFolder(), "compiled");
  } catch {
    // External: some containers have a user without a home folder. The cache is only for speed.
    return;
  }
  // https://nodejs.org/api/module.html#moduleenablecompilecacheoptions: older versions of Bun don't have it.
  module.enableCompileCache?.(folder);
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
