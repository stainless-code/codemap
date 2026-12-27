const CHARS_BEFORE = 40;

export interface CutLine {
  text: string;
  cut?: { column_start: number; line_length: number };
}

export function cutLine(line: string, at: number, maxChars: number): CutLine {
  if (line.trim().length <= maxChars) return { text: line };
  let start = Math.max(0, Math.min(at - CHARS_BEFORE, line.length - maxChars));
  if (isInsideCharacter(line, start)) start++;
  return {
    text: line.slice(start, endWithin(line, start + maxChars)),
    cut: { column_start: start, line_length: line.length },
  };
}

export const cutEnd = (line: string, maxChars: number): string =>
  line.length <= maxChars
    ? line
    : `${line.slice(0, endWithin(line, maxChars))}…`;

const endWithin = (line: string, end: number): number =>
  isInsideCharacter(line, end) ? end - 1 : end;

function isInsideCharacter(line: string, at: number): boolean {
  return at > 0 && (line.codePointAt(at - 1) ?? 0) > 0xffff;
}
