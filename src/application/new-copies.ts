import { isCloneMarkerToken } from "./clone-detection";
import type { CloneStream } from "./clone-detection";

export const NEW_COPIES_RECIPE_ID = "new-copies";

export interface NewCopyRow {
  file_path: string;
  line_start: number;
  line_end: number;
  another_file_path: string;
  another_line_start: number;
  another_line_end: number;
  copied_tokens: number;
}

interface EncodedStream {
  path: string;
  ids: Int32Array;
  lines: Int32Array | null;
}

interface Occurrence {
  path: string;
  start: number;
  lineStart: number;
  lineEnd: number;
}

function encodeStreams(
  streams: Iterable<CloneStream>,
  ids: Map<string, number>,
  keepLines: boolean,
  collectPaths?: Set<string>,
): EncodedStream[] {
  const encoded: EncodedStream[] = [];
  for (const stream of streams) {
    collectPaths?.add(stream.filePath);
    const codes: number[] = [];
    const lines: number[] = [];
    for (let i = 0; i < stream.tokens.length; i++) {
      const token = stream.tokens[i]!;
      if (isCloneMarkerToken(token)) continue;
      let id = ids.get(token);
      if (id === undefined) {
        id = ids.size + 1;
        ids.set(token, id);
      }
      codes.push(id);
      if (keepLines) lines.push(stream.lines[i]!);
    }
    encoded.push({
      path: stream.filePath,
      ids: Int32Array.from(codes),
      lines: keepLines ? Int32Array.from(lines) : null,
    });
  }
  encoded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return encoded;
}

function windowCount(
  encoded: readonly EncodedStream[],
  minTokens: number,
): number {
  let total = 0;
  for (const stream of encoded)
    total += Math.max(0, stream.ids.length - minTokens + 1);
  return total;
}

function forEachWindow(
  encoded: readonly EncodedStream[],
  minTokens: number,
  visit: (stream: EncodedStream, start: number, hash: bigint) => void,
): void {
  const pow1 = power(131, minTokens - 1);
  const pow2 = power(137, minTokens - 1);
  for (const stream of encoded) {
    const { ids } = stream;
    if (ids.length < minTokens) continue;
    let h1 = 0;
    let h2 = 0;
    for (let i = 0; i < minTokens; i++) {
      const term = Math.imul(ids[i]!, 2654435761);
      h1 = Math.imul(h1, 131) + term;
      h2 = Math.imul(h2, 137) + term;
    }
    visit(stream, 0, combine(h1, h2));
    for (let start = 1; start + minTokens <= ids.length; start++) {
      const out = Math.imul(ids[start - 1]!, 2654435761);
      const inn = Math.imul(ids[start + minTokens - 1]!, 2654435761);
      h1 = Math.imul(h1 - Math.imul(out, pow1), 131) + inn;
      h2 = Math.imul(h2 - Math.imul(out, pow2), 137) + inn;
      visit(stream, start, combine(h1, h2));
    }
  }
}

function power(base: number, exponent: number): number {
  let result = 1;
  for (let i = 0; i < exponent; i++) result = Math.imul(result, base);
  return result;
}

function combine(h1: number, h2: number): bigint {
  return (BigInt(h1 >>> 0) << 32n) | BigInt(h2 >>> 0);
}

function sortedWindowHashes(
  encoded: readonly EncodedStream[],
  minTokens: number,
): BigUint64Array {
  const hashes = new BigUint64Array(windowCount(encoded, minTokens));
  let at = 0;
  forEachWindow(encoded, minTokens, (_stream, _start, hash) => {
    hashes[at++] = hash;
  });
  hashes.sort();
  return hashes;
}

function encodeAndHash(
  streams: Iterable<CloneStream>,
  ids: Map<string, number>,
  minTokens: number,
  keepLines: boolean,
  collectPaths?: Set<string>,
): { hashes: BigUint64Array; encoded: EncodedStream[] | null } {
  const encoded = encodeStreams(streams, ids, keepLines, collectPaths);
  const hashes = sortedWindowHashes(encoded, minTokens);
  return { hashes, encoded: keepLines ? encoded : null };
}

function runLength(sorted: BigUint64Array, from: number): number {
  const key = sorted[from]!;
  let to = from + 1;
  while (to < sorted.length && sorted[to] === key) to++;
  return to - from;
}

function excessByWindow(
  baseSorted: BigUint64Array,
  headSorted: BigUint64Array,
): Map<bigint, number> {
  const excess = new Map<bigint, number>();
  let baseAt = 0;
  let headAt = 0;
  while (baseAt < baseSorted.length || headAt < headSorted.length) {
    const baseKey =
      baseAt < baseSorted.length ? baseSorted[baseAt]! : undefined;
    const headKey =
      headAt < headSorted.length ? headSorted[headAt]! : undefined;
    if (headKey === undefined || (baseKey !== undefined && baseKey < headKey)) {
      baseAt += runLength(baseSorted, baseAt);
      continue;
    }
    const headCount = runLength(headSorted, headAt);
    const baseCount = baseKey === headKey ? runLength(baseSorted, baseAt) : 0;
    if (headCount >= 2 && headCount > baseCount)
      excess.set(headKey, headCount - baseCount);
    headAt += headCount;
    if (baseKey === headKey) baseAt += baseCount;
  }
  return excess;
}

function compareOccurrences(a: Occurrence, b: Occurrence): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return a.start - b.start;
}

export function computeNewCopies(opts: {
  baseStreams: Iterable<CloneStream>;
  headStreams: Iterable<CloneStream>;
  changedFiles: ReadonlySet<string>;
  minTokens: number;
}): NewCopyRow[] {
  const { minTokens } = opts;
  if (!Number.isInteger(minTokens) || minTokens < 1) return [];
  const { excess, headEncoded, basePaths } = ((): {
    excess: Map<bigint, number>;
    headEncoded: EncodedStream[];
    basePaths: Set<string>;
  } => {
    const ids = new Map<string, number>();
    const paths = new Set<string>();
    const baseHashes = encodeAndHash(
      opts.baseStreams,
      ids,
      minTokens,
      false,
      paths,
    ).hashes;
    const head = encodeAndHash(opts.headStreams, ids, minTokens, true);
    return {
      excess: excessByWindow(baseHashes, head.hashes),
      headEncoded: head.encoded!,
      basePaths: paths,
    };
  })();
  if (excess.size === 0) return [];

  const occurrences = new Map<bigint, Occurrence[]>();
  forEachWindow(headEncoded, minTokens, (stream, start, hash) => {
    if (!excess.has(hash)) return;
    const occ: Occurrence = {
      path: stream.path,
      start,
      lineStart: stream.lines![start]!,
      lineEnd: stream.lines![start + minTokens - 1]!,
    };
    const list = occurrences.get(hash);
    if (list === undefined) occurrences.set(hash, [occ]);
    else list.push(occ);
  });

  interface ChosenWindow {
    occ: Occurrence;
    another: Occurrence;
  }
  const chosen: ChosenWindow[] = [];
  for (const [hash, count] of excess) {
    const occs = occurrences.get(hash) ?? [];
    const candidates = occs
      .filter((occ) => opts.changedFiles.has(occ.path))
      .sort((a, b) => {
        const tier = (occ: Occurrence) => (basePaths.has(occ.path) ? 1 : 0);
        if (tier(a) !== tier(b)) return tier(a) - tier(b);
        if (a.path !== b.path) return a.path < b.path ? -1 : 1;
        return b.start - a.start;
      });
    for (const occ of candidates.slice(0, count)) {
      const another = occs
        .filter((other) => other !== occ)
        .sort(
          (a, b) =>
            (a.path === occ.path ? 1 : 0) - (b.path === occ.path ? 1 : 0) ||
            compareOccurrences(a, b),
        )[0];
      if (another === undefined) continue;
      chosen.push({ occ, another });
    }
  }

  chosen.sort((a, b) => compareOccurrences(a.occ, b.occ));
  const rows: NewCopyRow[] = [];
  let span: { first: ChosenWindow; prev: ChosenWindow } | null = null;
  const flush = () => {
    if (span === null) return;
    rows.push({
      file_path: span.first.occ.path,
      line_start: span.first.occ.lineStart,
      line_end: span.prev.occ.lineEnd,
      another_file_path: span.first.another.path,
      another_line_start: span.first.another.lineStart,
      another_line_end: span.prev.another.lineEnd,
      copied_tokens: span.prev.occ.start + minTokens - span.first.occ.start,
    });
    span = null;
  };
  for (const window of chosen) {
    if (
      span !== null &&
      window.occ.path === span.prev.occ.path &&
      window.occ.start === span.prev.occ.start + 1 &&
      window.another.path === span.prev.another.path &&
      window.another.start === span.prev.another.start + 1
    ) {
      span.prev = window;
    } else {
      flush();
      span = { first: window, prev: window };
    }
  }
  flush();
  rows.sort(
    (a, b) =>
      (a.file_path < b.file_path ? -1 : a.file_path > b.file_path ? 1 : 0) ||
      a.line_start - b.line_start ||
      a.line_end - b.line_end ||
      (a.another_file_path < b.another_file_path
        ? -1
        : a.another_file_path > b.another_file_path
          ? 1
          : 0) ||
      a.another_line_start - b.another_line_start ||
      a.another_line_end - b.another_line_end,
  );
  return rows;
}
