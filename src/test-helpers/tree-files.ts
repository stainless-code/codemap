import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export function treeFiles(root: string): Record<string, string> {
  const files = readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((path) => join(root, path))
    .filter((file) => statSync(file).isFile())
    .map((file) => [
      relative(root, file).split(sep).join("/"),
      readFileSync(file, "utf8"),
    ]);
  return Object.fromEntries(files.sort()) as Record<string, string>;
}
