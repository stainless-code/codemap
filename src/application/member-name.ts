import type { CodemapDatabase } from "../db";
import { placeOf } from "./impact-notes";
import { count } from "./name-paths";

const MEMBER_NAME =
  /^(?<holder>[\p{ID_Continue}$]+)(?<mark>\.#?|#)(?<name>[\p{ID_Continue}$]+)$/u;

const HOLDERS_NAMED = 3;

export interface MemberName {
  holder: string;
  name: string;
  asksPrivate: boolean;
}

export function splitMemberName(asked: string): MemberName | undefined {
  const { holder, mark, name } = MEMBER_NAME.exec(asked)?.groups ?? {};
  return holder === undefined || name === undefined
    ? undefined
    : { holder, name, asksPrivate: mark === ".#" };
}

export function whyNoMember(
  db: CodemapDatabase,
  asked: string,
): string | undefined {
  const member = splitMemberName(asked);
  if (member === undefined) return undefined;
  const { holder, name } = member;
  const isKnown = db.query(
    "SELECT 1 FROM symbols WHERE name = ? AND parent_name = ?",
  );
  if (isKnown.get(name, holder) != null) return undefined;
  const holders = db
    .query<{
      kind: string;
      file_path: string;
      line_start: number;
      has_namesake: number;
      bases: string | null;
    }>(
      `SELECT kind, file_path, line_start, EXISTS (
         SELECT 1 FROM symbols m WHERE m.name = ? AND m.file_path = s.file_path
       ) AS has_namesake, (
         SELECT GROUP_CONCAT(h.base_simple_name, ', ') FROM type_heritage h
         WHERE h.child_name = s.name AND h.child_file_path = s.file_path
       ) AS bases
       FROM symbols s WHERE name = ? AND kind != 'param'
       ORDER BY file_path, line_start`,
    )
    .all(name, holder);
  const classes = holders.filter(({ kind }) =>
    ["class", "interface"].includes(kind),
  );
  if (classes.length > 0) {
    const places = classes.slice(0, HOLDERS_NAMED).map(placeOf).join(", ");
    const more = classes.length - HOLDERS_NAMED;
    const bases = classes.find((one) => one.bases !== null)?.bases;
    const where = `${places}${more > 0 ? ` and ${count(more, "more place")}` : ""}`;
    return [
      `\`${holder}\` has no member \`${name}\` of its own (${where}).`,
      ...(bases ? [`Look in what it extends or implements: ${bases}.`] : []),
    ].join(" ");
  }
  const object = holders.find(({ has_namesake }) => has_namesake === 1);
  return (
    object &&
    `Codemap knows the members of classes, not those of \`${holder}\`. ${object.file_path} defines a \`${name}\`: ask for \`${name}\` alone.`
  );
}
