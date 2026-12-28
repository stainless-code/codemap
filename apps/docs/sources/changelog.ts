import { join } from "node:path";

import type { ContentSource, SourceContext } from "blume/sources";
import { githubReleasesSource } from "blume/sources/github-releases.ts";
import type { GithubReleasesSourceOptions } from "blume/sources/github-releases.ts";

/** The part of a release page's front matter that this file reads. */
type ReleaseData = Record<string, unknown> & {
  changelog: { version: string };
  seo?: { description: string };
};

/** `version` is the tag, such as `@stainless-code/codemap@0.12.0` or `0.11.3`. */
const versionOf = (data: ReleaseData): string =>
  data.changelog.version.replace(/^.*@/, "");

/** These notes stay readable, but most of their commands are gone. */
const isBefore012 = (version: string): boolean => {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major === 0 && minor < 12;
};

/** The page shows its title as the one H1. A `#` line in a code block is a comment and stays. */
const withoutSecondTitle = (notes: string): string =>
  notes
    .split(/(^```[\s\S]*?^```)/m)
    .map((part) =>
      part.startsWith("```") ? part : part.replace(/^# /gm, "## "),
    )
    .join("");

/** GitHub releases as pages. `llms.txt` leaves out all of them, search engines those before 0.12. */
export function changelogSource(
  options: GithubReleasesSourceOptions,
  context: SourceContext = {
    cacheDir: join(process.cwd(), ".blume/cache", options.name),
    mode: "build",
    projectRoot: process.cwd(),
  },
): ContentSource {
  const releases = githubReleasesSource(options, context);
  return {
    ...releases,
    withContext: (next) => changelogSource(options, next),
    load: async () => {
      const result = await releases.load();
      return {
        ...result,
        entries: result.entries.map((entry) => {
          const release = entry.data as ReleaseData;
          const version = versionOf(release);
          const data = {
            ...release,
            title: `Release ${version}`,
            ai: { exclude: true },
            seo: { ...release.seo, noindex: isBefore012(version) },
          };
          const text = withoutSecondTitle(entry.body.text);
          return {
            ...entry,
            data,
            body: { ...entry.body, text },
            raw: `---\n${JSON.stringify(data)}\n---\n\n${text}\n`,
          };
        }),
      };
    },
  };
}
