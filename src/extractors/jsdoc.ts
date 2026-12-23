/**
 * JSDoc machinery — block-comment doc index + visibility-tag extraction.
 * Tier 5 (`jsdoc_tags` table) will extend this surface with structured
 * tag extraction.
 */

export interface JsDocEntry {
  end: number;
  text: string;
}

export function buildJsDocIndex(
  comments: readonly { type: string; value: string; end: number }[],
): JsDocEntry[] {
  if (!comments?.length) return [];
  const docs: JsDocEntry[] = [];
  for (const c of comments) {
    if (c.type !== "Block" || !c.value.startsWith("*")) continue;
    docs.push({ end: c.end, text: cleanJsDoc(c.value) });
  }
  return docs;
}

export function cleanJsDoc(raw: string): string {
  return raw
    .split("\n")
    .map((line) => line.replace(/^\s*\*\s?/, ""))
    .join("\n")
    .trim();
}

// What may stand between a doc comment and the name it documents: blanks,
// comments, `export` and parameter modifiers. One token, matched in place.
const BEFORE_DECLARATION_RE =
  /\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/|(?:export|default|public|private|protected|readonly|override)\b|\.\.\./y;

/** The doc comment right before `nodeStart`, with or without semicolons. */
export function findJsDoc(
  docs: JsDocEntry[],
  nodeStart: number,
  source: string,
): string | null {
  if (!docs.length) return null;
  let lo = 0;
  let hi = docs.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (docs[mid].end <= nodeStart) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best < 0) return null;
  const doc = docs[best];
  let at = doc.end;
  while (at < nodeStart) {
    BEFORE_DECLARATION_RE.lastIndex = at;
    if (!BEFORE_DECLARATION_RE.test(source)) return null;
    at = BEFORE_DECLARATION_RE.lastIndex;
  }
  return doc.text || null;
}

// Anchored on line-start (after cleanJsDoc strips the `*` prefix) so
// backticked references inside prose (`Extract @public from …`) don't
// match. Trailing word-boundary keeps `@betaTwo` from matching `@beta`.
const VISIBILITY_TAG_RE =
  /(?:^|\n)\s*@(public|private|internal|alpha|beta)(?![A-Za-z0-9_])/;

export function extractVisibility(doc: string | null): string | null {
  if (doc === null || doc === "") return null;
  const m = VISIBILITY_TAG_RE.exec(doc);
  return m?.[1] ?? null;
}
