import { main } from "./cli/index.js";

/**
 * The file behind the `codemap` command, built as `dist/index.mjs`. It stays
 * apart from the library entry (`src/index.ts`, `dist/library.mjs`), which loads
 * the whole API: a lookup would spend most of its time on that.
 */
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
