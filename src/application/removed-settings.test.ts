import { expect, it } from "bun:test";

import { writeProjectFiles } from "../test-helpers/git-repo";
import { serverClients } from "../test-helpers/server-clients";
import { tempDirs } from "../test-helpers/temp-dirs";

const tempDir = tempDirs();
const { startMcp, startHttp } = serverClients();

const synthesis = '{ "synthesis": { "heuristicCalls": true } }';

it.each([
  ["mcp", startMcp, "config.json", synthesis],
  ["http", startHttp, "config.json", synthesis],
  ["mcp", startMcp, "config.ts", `export default ${synthesis};\n`],
])(
  "%s starts with a removed setting and names it once, case %#",
  async (_, start, name, text) => {
    const root = tempDir("codemap-removed-setting-");
    writeProjectFiles(root, {
      [`.codemap/${name}`]: text,
      "a.ts": "export const start = 1;\n",
    });
    const ask = await start(root);
    expect(await ask("show", { name: "start" })).toContain('"a.ts"');
    expect(ask.stderr().match(/"synthesis" has no effect/g)).toHaveLength(1);
  },
);
