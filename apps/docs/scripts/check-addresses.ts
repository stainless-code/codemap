/**
 * Checks the addresses of the built site: each one in the sitemap has a page whose
 * canonical link is the same address, moved pages lead to a page, and every address of
 * the live site still has a page or a redirect.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SITE = "https://stainless-code.com";
const HOME = `${SITE}/codemap/`;
const dist = join(import.meta.dirname, "../dist");
const read = (file: string): string => readFileSync(join(dist, file), "utf8");

const addressesIn = (sitemap: string): string[] =>
  [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]!);
const pageFile = (address: string): string =>
  join(address.slice(HOME.length), "index.html");

const problems: string[] = [];
const moved: { from: string; to: string }[] = JSON.parse(
  read("blume-redirects.json"),
);
const movedFrom = new Set(moved.map(({ from }) => SITE + from));

for (const { from, to } of moved) {
  const file = /\.mdx?$/.test(to)
    ? to.slice("/codemap/".length)
    : pageFile(SITE + to);
  if (!existsSync(join(dist, file)) || movedFrom.has(SITE + to)) {
    problems.push(`${from} redirects to ${to}, which is not a page`);
  }
}

const addresses = addressesIn(read("sitemap.xml"));
for (const address of addresses) {
  const file = pageFile(address);
  if (!existsSync(join(dist, file))) {
    problems.push(`${address} is in the sitemap and has no page`);
    continue;
  }
  const link = read(file).match(/<link[^>]*rel="canonical"[^>]*>/)?.[0];
  if (!link?.includes(`href="${address}"`)) {
    problems.push(`${address} has another canonical link: ${link ?? "none"}`);
  }
}

const live = await fetch(`${HOME}sitemap.xml`, {
  signal: AbortSignal.timeout(20_000),
})
  .then((response) => (response.ok ? response.text() : ""))
  .catch(() => "");
const liveAddresses = addressesIn(live);
if (liveAddresses.length === 0) {
  console.warn(
    "check-addresses: the live sitemap can't be read, so removed pages were not checked",
  );
}
const known = new Set([...addresses, ...movedFrom]);
for (const address of liveAddresses) {
  if (!known.has(address) && address !== HOME.slice(0, -1)) {
    problems.push(
      `${address} is on the live site, and has no page now: add it to redirects.ts`,
    );
  }
}

if (problems.length > 0) {
  console.error(problems.map((line) => `check-addresses: ${line}`).join("\n"));
  process.exit(1);
}
console.log(
  `check-addresses: ${addresses.length} pages, ${moved.length} redirects, ${liveAddresses.length} live addresses`,
);
