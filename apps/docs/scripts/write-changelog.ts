/**
 * Writes `dist/changelog.md`, the changelog for agents. Blume makes one for its own
 * changelog page only, and that one is replaced by `pages/changelog.astro`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { NOTES } from "../pages/_changelog/notes";

const HOME = "https://stainless-code.com/codemap";
const dist = join(import.meta.dirname, "../dist");

const releases = [...new Bun.Glob("changelog/*.md").scanSync(dist)]
  .map((file) => {
    const [, data = ""] = readFileSync(join(dist, file), "utf8").split("\n");
    const { date, title } = JSON.parse(data) as { date: string; title: string };
    return {
      day: date.slice(0, 10),
      url: `${HOME}/${file.replace(/\.md$/u, "")}`,
      version: title.replace("Release ", ""),
    };
  })
  .toSorted((a, b) => Bun.semver.order(b.version, a.version));
if (releases.length === 0) {
  throw new Error("write-changelog: no releases in dist/changelog");
}

const text = releases.map(({ day, url, version }) => {
  const { before = [], headline, points = [] } = NOTES[version] ?? {};
  return [
    `## [${version}](${url}), ${day}`,
    "",
    ...(headline ? [`${headline}.`, ""] : []),
    ...points.map((point) => `- ${point}`),
    ...before.map((step) => `- Before you update: ${step}`),
  ]
    .join("\n")
    .trimEnd();
});
writeFileSync(
  join(dist, "changelog.md"),
  `# Codemap changelog\n\nEvery release, newest first.\n\n${text.join("\n\n")}\n`,
);
console.log(`write-changelog: ${releases.length} releases`);
