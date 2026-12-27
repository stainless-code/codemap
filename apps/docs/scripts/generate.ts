/** Writes the generated parts of all pages. `docs:content` fails when one is old. */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { withGeneratedParts } from "./generated";

const content = join(import.meta.dirname, "../content");
for (const file of readdirSync(content, {
  recursive: true,
  encoding: "utf8",
})) {
  if (!file.endsWith(".mdx")) continue;
  const path = join(content, file);
  const text = readFileSync(path, "utf8");
  const now = withGeneratedParts(text);
  if (now === text) continue;
  writeFileSync(path, now);
  console.log(`wrote ${file}`);
}
