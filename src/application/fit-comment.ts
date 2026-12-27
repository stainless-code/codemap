import { code } from "./markdown-code";

/** External: GitHub refuses a comment with more than 65,536 characters ("Body is too long"). The lines that the GitHub Action puts above the report count too. */
const MAX_LENGTH = 65_536 - 512;
const MAX_ROWS = 50;

export interface CommentRows {
  lines: readonly string[];
  total: number;
  command: string | undefined;
}

export type CommentParts = [heading: string, ...(string | CommentRows)[]];

export function firstRows<T>(
  rows: readonly T[],
  describe: (row: T) => string,
  command: string | undefined,
): CommentRows {
  return {
    lines: rows.slice(0, MAX_ROWS).map((row) => `- ${describe(row)}`),
    total: rows.length,
    command,
  };
}

export function fitComment(parts: CommentParts, command?: string): string {
  const render = (room: number): string =>
    parts
      .flatMap((part) => (typeof part === "string" ? part : fill(part, room)))
      .join("\n")
      .trim();
  const whole = render(Infinity);
  if (whole.length <= MAX_LENGTH) return whole;
  let comment = render(0);
  if (comment.length > MAX_LENGTH) {
    const where = command === undefined ? "" : ` ${listsAll(command)}.`;
    return `${parts[0]}\n\nThe rest is too long for a comment, even without rows.${where}`;
  }
  let fitting = 0;
  let tooLarge = MAX_LENGTH + 1;
  while (tooLarge - fitting > 1) {
    const room = Math.floor((fitting + tooLarge) / 2);
    const longer = render(room);
    if (longer.length > MAX_LENGTH) tooLarge = room;
    else {
      fitting = room;
      comment = longer;
    }
  }
  return comment;
}

function fill({ lines, total, command }: CommentRows, room: number): string[] {
  const shown: string[] = [];
  let used = 0;
  for (const line of lines) {
    used += line.length + 1;
    if (used > room) break;
    shown.push(line);
  }
  const left = total - shown.length;
  if (left > 0) {
    const where = command === undefined ? "" : `: ${listsAll(command)}`;
    shown.push(`- … and ${left} more${where}`);
  }
  return shown;
}

const listsAll = (command: string): string =>
  `${code(command)} with the same options lists all`;
