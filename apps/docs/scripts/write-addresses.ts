/**
 * Finishes the addresses of the built site: Blume's list of moved pages becomes
 * Apache rules in `dist/.htaccess`, and the sitemap names the home page with the
 * slash that the server adds.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HOME = "https://stainless-code.com/codemap";
const MARKER = "# @redirects";
const dist = join(import.meta.dirname, "../dist");

function replaceOnce(file: string, search: string, replacement: string): void {
  const path = join(dist, file);
  const parts = readFileSync(path, "utf8").split(search);
  if (parts.length !== 2) {
    throw new Error(
      `write-addresses: expected "${search}" once in dist/${file}, found it ${parts.length - 1} times`,
    );
  }
  writeFileSync(path, parts.join(replacement));
}

const moved: { from: string; to: string; status: number }[] = JSON.parse(
  readFileSync(join(dist, "blume-redirects.json"), "utf8"),
);
const rules = moved.map(({ from, to, status }) => {
  const path = from.replace("/codemap/", "").replaceAll(".", "\\.");
  return `RewriteRule ^${path}/?$ ${to} [R=${status},L]`;
});

replaceOnce(".htaccess", MARKER, rules.join("\n"));
replaceOnce("sitemap.xml", `<loc>${HOME}</loc>`, `<loc>${HOME}/</loc>`);
console.log(`write-addresses: ${rules.length} redirect rules`);
