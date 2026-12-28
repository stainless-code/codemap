/**
 * Finishes the addresses of the built site: Blume's list of moved pages becomes
 * Apache rules in `dist/.htaccess`, and the sitemap names the home page with the
 * slash that the server adds.
 *
 * It also corrects what the pages say to search engines. For Blume, a site is all of its
 * domain, so each page named stainless-code.com "Codemap". The domain has one name, and
 * that is the one of the main site.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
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

// Blume also writes a page for each redirect. For `guides/apply.md` that is a folder with
// this name, and where the server has a file with it, the upload stops. The rules do it all.
for (const { from } of moved) {
  if (!/\.mdx?$/.test(from)) continue;
  rmSync(join(dist, from.replace("/codemap/", "")), {
    force: true,
    recursive: true,
  });
}
replaceOnce("sitemap.xml", `<loc>${HOME}</loc>`, `<loc>${HOME}/</loc>`);

const JSON_LD =
  /(<script[^>]*type="application\/ld\+json"[^>]*>)(.*?)(<\/script>)/gs;
const COMPANY = "https://stainless-code.com";

interface Node {
  "@id"?: string;
  "@type": string;
  name?: string;
  url?: string;
}

function correct(json: string): string {
  const data = JSON.parse(json) as { "@graph": Node[] };
  for (const node of data["@graph"]) {
    if (node["@type"] === "WebSite") {
      node.name = "Stainless Code";
      node.url = COMPANY;
      continue;
    }
    if (node.url === HOME) node.url = `${HOME}/`;
    if (node["@type"] === "SoftwareApplication")
      node["@id"] = `${HOME}#software`;
  }
  return JSON.stringify(data).replaceAll("<", "\\u003c");
}

let corrected = 0;
for (const file of new Bun.Glob("**/*.html").scanSync(dist)) {
  const path = join(dist, file);
  const before = readFileSync(path, "utf8");
  const after = before
    .replace(JSON_LD, (_, open, json, close) => open + correct(json) + close)
    // "What is Codemap? … - Codemap": once is enough.
    .replace(/(<title>[^<]*Codemap[^<]*) - Codemap(?=<\/title>)/, "$1");
  if (after === before) continue;
  writeFileSync(path, after);
  corrected += 1;
}
if (corrected === 0) throw new Error("write-addresses: no page has JSON-LD");
console.log(
  `write-addresses: ${rules.length} redirect rules, ${corrected} pages corrected`,
);
