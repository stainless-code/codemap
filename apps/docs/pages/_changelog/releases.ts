import { NOTES } from "./notes";
import type { Note } from "./notes";

/** A release as Blume has it. */
interface Entry {
  id: string;
  body?: string;
  data: { title?: string; type?: string; date?: Date | string };
}

export interface Release extends Note {
  version: string;
  date: Date;
  href: string;
  /** Only fixes: the last number of the version moved. */
  small: boolean;
  /** Most commands in the notes before 0.12 are gone. */
  old: boolean;
  /** How many changes its notes list. */
  changes: number;
}

const plain = (text: string): string =>
  text.replaceAll(/\[([^\]]+)\]\([^)]+\)/gu, "$1").replaceAll("**", "");

/** The first sentence of the first change. */
const firstSentence = (body: string): string => {
  const first = /^- (.+)$/mu.exec(body)?.[1] ?? "";
  return plain(/^.+?[.!?](?=\s|\*|$)/u.exec(first)?.[0] ?? first).replace(
    /\.$/u,
    "",
  );
};

/** The list at the end of the notes. Above it, the same changes are told in short. */
const countChanges = (body: string): number => {
  const all = body.split(/^#+ All changes$/mu).at(-1)!;
  return Math.max(all.match(/^- /gmu)?.length ?? 0, 1);
};

/** Major, minor and patch, to sort by and to tell a fix from more. */
const numbers = (version: string): [number, number, number] => {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  return [major, minor, patch];
};

/** Every release, newest first. */
export const toReleases = (
  entries: readonly Entry[],
  hrefOf: (id: string) => string,
): Release[] =>
  entries
    .filter((entry) => entry.data.type === "changelog")
    .map((entry) => {
      const version = (entry.data.title ?? "").replace(/^Release /u, "");
      const note = NOTES[version] ?? {
        headline: firstSentence(entry.body ?? "") || "Small fixes",
      };
      return {
        ...note,
        version,
        date: new Date(entry.data.date ?? 0),
        href: hrefOf(entry.id),
        small: numbers(version)[2] !== 0,
        old: numbers(version)[0] === 0 && numbers(version)[1] < 12,
        changes: countChanges(entry.body ?? ""),
      };
    })
    .toSorted((a, b) => {
      const [x, y] = [numbers(a.version), numbers(b.version)];
      return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
    });
