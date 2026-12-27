/**
 * Checks the addresses of the built site: each one in the sitemap has a page whose
 * canonical link is the same address, moved pages lead to a page, every page that this
 * branch removes has a redirect, and links to the site from the home page, the README and
 * the texts of the program lead to a page and a heading. An address that only the live
 * site has is a warning: main may have deployed it after this branch started.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { GENERATED_PAGE } from "./content-rules";

const SITE = "https://stainless-code.com";
const HOME = `${SITE}/codemap/`;
const dist = join(import.meta.dirname, "../dist");
const read = (file: string): string => readFileSync(join(dist, file), "utf8");

const addressesIn = (sitemap: string): string[] =>
  [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]!);
const pageFile = (address: string): string =>
  join(address.slice(HOME.length), "index.html");

const hasPage = (address: string): boolean =>
  existsSync(join(dist, pageFile(address)));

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
  if (!hasPage(address)) {
    problems.push(`${address} is in the sitemap and has no page`);
    continue;
  }
  const link = read(pageFile(address)).match(
    /<link[^>]*rel="canonical"[^>]*>/,
  )?.[0];
  if (!link?.includes(`href="${address}"`)) {
    problems.push(`${address} has another canonical link: ${link ?? "none"}`);
  }
}

const repository = join(import.meta.dirname, "../../..");
const git = (...args: string[]): string =>
  spawnSync("git", args, { cwd: repository, encoding: "utf8" }).stdout.trim();

const warnings: string[] = [];
const isGone = (address: string): boolean =>
  !hasPage(address) &&
  !movedFrom.has(address) &&
  address !== HOME.slice(0, -1) &&
  address !== HOME + GENERATED_PAGE.slice(1);

const CONTENT = "apps/docs/content/";
const start = git("merge-base", "HEAD", "origin/main");
if (start === "") {
  warnings.push("there is no origin/main, so removed pages were not checked");
}
const pagesAtStart = start
  ? git("ls-tree", "-r", "--name-only", start, CONTENT)
      .split("\n")
      .filter((file) => file.endsWith(".mdx"))
  : [];
for (const file of pagesAtStart) {
  const address =
    HOME + file.slice(CONTENT.length).replace(/(?:\/index)?\.mdx$/, "");
  if (isGone(address)) {
    problems.push(`${address} has no page any more: add it to redirects.ts`);
  }
}

const live = await fetch(`${HOME}sitemap.xml`, {
  signal: AbortSignal.timeout(20_000),
})
  .then((response) => (response.ok ? response.text() : ""))
  .catch(() => "");
const liveAddresses = addressesIn(live);
if (liveAddresses.length === 0) {
  warnings.push("the live sitemap can't be read, so it was not compared");
}
for (const address of liveAddresses.filter(isGone)) {
  warnings.push(`${address} is on the live site and has no page here`);
}

function checkLink(from: string, link: string): void {
  const [written = "", heading] = link.split("#");
  const target = moved.find((page) => SITE + page.from === written)?.to;
  const address = target ? SITE + target : written;
  const file = join(dist, address.slice(HOME.length));
  if (statSync(file, { throwIfNoEntry: false })?.isFile()) return;
  if (!hasPage(address)) {
    problems.push(`${from} links to ${link}, which is not a page`);
  } else if (heading && !read(pageFile(address)).includes(`id="${heading}"`)) {
    problems.push(`${from} links to ${link}, which has no such heading`);
  }
}

for (const page of ["index.html", "404.html"]) {
  for (const [, link] of read(page).matchAll(/href="(\/codemap\/[^"]*)"/g)) {
    checkLink(page, SITE + link);
  }
}

const inRepository = git(
  "grep",
  "-hoE",
  `${SITE}/codemap/[a-z][A-Za-z0-9/._#-]*`,
  "--",
  "README.md",
  "action.yml",
  "docs/*.md",
  "src",
  "templates",
  "scripts",
);
for (const link of new Set(inRepository.split("\n"))) {
  checkLink("the repository", link.replace(/[.]$/, ""));
}

const { description } = JSON.parse(
  readFileSync(join(repository, "package.json"), "utf8"),
) as { description: string };
if (
  !read("index.html").includes(
    `<meta content="${description}" name="description"`,
  )
) {
  problems.push("the home page and package.json have different descriptions");
}
if (description.length > 155) {
  problems.push(
    `the description has ${description.length} characters, not at most 155`,
  );
}

for (const line of warnings) console.warn(`check-addresses: warning: ${line}`);
if (problems.length > 0) {
  console.error(problems.map((line) => `check-addresses: ${line}`).join("\n"));
  process.exit(1);
}
console.log(
  `check-addresses: ${addresses.length} pages, ${moved.length} redirects, ${liveAddresses.length} live addresses`,
);
