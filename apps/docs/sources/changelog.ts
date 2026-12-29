import { join } from "node:path";

import type { ContentSource, SourceContext } from "blume/sources";
import { githubReleasesSource } from "blume/sources/github-releases.ts";
import type { GithubReleasesSourceOptions } from "blume/sources/github-releases.ts";

import { NOTES } from "../pages/_changelog/notes";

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

const HEADINGS: Record<string, string> = {
  Major: "Before you update",
  Minor: "New",
  Patch: "Fixed and improved",
};

/** Thanking yourself reads odd. */
const MAINTAINER = "github.com/sutusebastian";

/** What changed comes first, the pull request last. Thanks only go to guests. */
const forReaders = (notes: string): string =>
  notes
    .replaceAll(
      /^(#{2,3}) (Major|Minor|Patch) Changes$/gm,
      (_, level: string, kind: string) => `${level} ${HEADINGS[kind]}`,
    )
    .replaceAll(
      /^- (\[#\d+\]\([^)]+\))?(?: ?\[`[0-9a-f]+`\]\([^)]+\))?(?: Thanks (.+?)!)? - +(\S.*)$/gm,
      (_, pull = "", guests = "", text: string) => {
        const thanks =
          guests && !guests.toLowerCase().includes(MAINTAINER)
            ? `thanks to ${guests}`
            : "";
        const end = [pull, thanks].filter(Boolean).join(", ");
        return end ? `- ${text} (${end})` : `- ${text}`;
      },
    );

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
          const headline = NOTES[version]?.headline.replace(/[^?]$/, "$&.");
          const data = {
            ...release,
            title: `Release ${version}`,
            mode: "center",
            ai: { exclude: true },
            ...(headline && { description: headline }),
            seo: {
              ...release.seo,
              ...(headline && {
                description: `Codemap ${version}: ${headline}`,
              }),
              noindex: isBefore012(version),
            },
          };
          const text = `${forReaders(withoutSecondTitle(entry.body.text))}\n\nEvery other release is in the [changelog](/changelog).`;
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
