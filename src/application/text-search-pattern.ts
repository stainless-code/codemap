import { escapeRegExpText } from "./git-tree";

export interface PatternRequest {
  texts: readonly string[];
  regex?: boolean | undefined;
  ignoreCase?: boolean | undefined;
  wholeWord?: boolean | undefined;
}

export interface TextPattern {
  isBeyondAscii: boolean;
  mayMatch(bytes: Buffer, decode: () => string): boolean;
  findIn(line: string): { start: number; end: number } | undefined;
}

const WORD = "[\\p{L}\\p{M}\\p{N}_]";

export function compilePattern({
  texts,
  regex = false,
  ignoreCase = false,
  wholeWord = false,
}: PatternRequest): TextPattern {
  const flags = ignoreCase ? "iu" : "u";
  const parts = texts.map((text) => {
    if (text === "") throw new Error("An empty text is on every line.");
    if (/[\r\n]/.test(text)) {
      throw new Error(
        "Search goes line by line: a text can't have line breaks.",
      );
    }
    const source = regex ? toUnicodeSource(text) : escapeRegExpText(text);
    const needed = regex ? findNeededText(source) : text;
    let expression = toExpression(source, flags, text);
    if (wholeWord) {
      expression = new RegExp(`(?<!${WORD})(?:${source})(?!${WORD})`, flags);
    }
    return {
      expression,
      bytes: ignoreCase ? undefined : Buffer.from(needed),
      needed: new RegExp(escapeRegExpText(needed), flags),
    };
  });
  return {
    isBeyondAscii: texts.some((text) =>
      regex ? /[^\0-\x7F]|\\[pPux]/.test(text) : /[^\0-\x7F]/.test(text),
    ),
    mayMatch: (bytes, decode) =>
      parts.some((part) =>
        part.bytes ? bytes.includes(part.bytes) : part.needed.test(decode()),
      ),
    findIn(line) {
      let first: { start: number; end: number } | undefined;
      for (const { needed, expression } of parts) {
        if (!needed.test(line)) continue;
        const match = expression.exec(line);
        if (match === null || (first && first.start <= match.index)) continue;
        first = { start: match.index, end: match.index + match[0].length };
      }
      return first;
    },
  };
}

function toExpression(source: string, flags: string, text: string): RegExp {
  try {
    return new RegExp(source, flags);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const reason = error.message.replace(/^Invalid regular expression: /, "");
    throw new Error(`Not a valid regular expression: ${text} (${reason})`);
  }
}

/** External: the `u` flag allows `\p{L}` and refuses `\-` and `\"`, which other tools accept. */
function toUnicodeSource(text: string): string {
  return text.replace(/\\([\s\S])/g, (escape, character: string) =>
    /[ !"#%&',\-:;=@_`~]/.test(character)
      ? `\\x${character.charCodeAt(0).toString(16)}`
      : escape,
  );
}

const TOKEN =
  /\\(?:[pP]\{[^}]*\}|u\{[^}]*\}|u[\da-f]{4}|x[\da-f]{2}|k<[^>]*>|c[a-z]|\d+|.)|\[(?:\\.|[^\\\]])*\]|\{[^}]*\}|./gisu;

/** External: without this look, `\w+Error` takes seconds on one line of base64. */
export function findNeededText(source: string): string {
  const runs = [""];
  let depth = 0;
  for (const [token] of source.matchAll(TOKEN)) {
    if (token === "(") depth++;
    else if (token === ")") depth--;
    else if (depth === 0) {
      if (token === "|") return "";
      if (/^[*?{]/.test(token)) {
        runs.push([...runs.pop()!].slice(0, -1).join(""));
      } else if (/^(?:[^\\[.^$+{}]|\\[^\p{L}\p{N}])$/u.test(token)) {
        runs[runs.length - 1] += token.replace("\\", "");
        continue;
      }
    }
    runs.push("");
  }
  return runs.reduce((longest, run) =>
    run.length > longest.length ? run : longest,
  );
}
