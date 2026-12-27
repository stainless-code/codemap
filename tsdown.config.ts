import { defineConfig } from "tsdown";

const outDir = "dist";

export default defineConfig({
  entry: {
    index: "src/cli-entry.ts",
    library: "src/index.ts",
    "index-child": "src/index-child.ts",
    "memory-sampler-worker": "src/memory-sampler-worker.ts",
    "parse-worker-node": "src/parse-worker-node.ts",
    "parse-worker": "src/parse-worker.ts",
    "text-search-child": "src/text-search-child.ts",
  },
  outDir,
  format: "esm",
  platform: "node",
  dts: true,
  /** CLI `codemap` runs `dist/index.mjs`; shebang only there. */
  banner: ({ fileName }) =>
    fileName === "index.mjs" ? { js: "#!/usr/bin/env node\n" } : undefined,
  deps: {
    alwaysBundle: ["zod"],
    dts: { alwaysBundle: [] },
    neverBundle: [
      "bun",
      "better-sqlite3",
      "tinyglobby",
      "lightningcss",
      "oxc-parser",
      "oxc-resolver",
      "bun:sqlite",
    ],
  },
  clean: true,
});
