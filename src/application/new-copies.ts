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
  block_hash: string;
}

interface EncodedStream {
  path: string;
  /** Per-token dual polynomial prefix hashes over token-string terms. */
  pref1: Uint32Array;
  pref2: Uint32Array;
  /** Per-position code-token prefix counts (optionally only added-line ones). */
  codePref: Int32Array;
  addedPref: Int32Array | null;
  lines: Int32Array | null;
  /** Full-stream indices of code tokens, in order. */
  codeStarts: Int32Array;
  /** Full index -> code ordinal, or -1 for markers. */
  codeOrdinal: Int32Array;
}

interface Occurrence {
  path: string;
  fullStart: number;
  fullEnd: number;
  codeStart: number;
  lineStart: number;
  lineEnd: number;
  addedTokens: number;
}

interface ChosenWindow {
  occ: Occurrence;
  fingerprint: bigint;
}

function tokenTerm(token: string, cache: Map<string, number>): number {
  let term = cache.get(token);
  if (term === undefined) {
    let h = 2166136261;
    for (let i = 0; i < token.length; i++) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    term = h >>> 0;
    cache.set(token, term);
  }
  return term;
}

const powers1: number[] = [1];
const powers2: number[] = [1];
function ensurePowers(upto: number): void {
  while (powers1.length <= upto) {
    powers1.push(Math.imul(powers1[powers1.length - 1]!, 131));
    powers2.push(Math.imul(powers2[powers2.length - 1]!, 137));
  }
}

function encodeStream(
  stream: CloneStream,
  terms: Map<string, number>,
  keepLines: boolean,
  isAddedLine: ((line: number) => boolean) | null,
): EncodedStream {
  const n = stream.tokens.length;
  const pref1 = new Uint32Array(n + 1);
  const pref2 = new Uint32Array(n + 1);
  const codePref = new Int32Array(n + 1);
  const addedPref = isAddedLine ? new Int32Array(n + 1) : null;
  const lines = keepLines ? new Int32Array(n) : null;
  const codeOrdinal = new Int32Array(n).fill(-1);
  const starts: number[] = [];
  let h1 = 0;
  let h2 = 0;
  let code = 0;
  let added = 0;
  for (let i = 0; i < n; i++) {
    const token = stream.tokens[i]!;
    const term = tokenTerm(token, terms);
    h1 = Math.imul(h1, 131) + term;
    h2 = Math.imul(h2, 137) + term;
    pref1[i + 1] = h1;
    pref2[i + 1] = h2;
    if (!isCloneMarkerToken(token)) {
      codeOrdinal[i] = starts.length;
      starts.push(i);
      code++;
    }
    codePref[i + 1] = code;
    if (addedPref) {
      if (codeOrdinal[i] >= 0 && isAddedLine!(stream.lines[i]!)) added++;
      addedPref[i + 1] = added;
    }
    if (lines) lines[i] = stream.lines[i]!;
  }
  ensurePowers(n);
  return {
    path: stream.filePath,
    pref1,
    pref2,
    codePref,
    addedPref,
    lines,
    codeStarts: Int32Array.from(starts),
    codeOrdinal,
  };
}

function encodeSide(
  streams: Iterable<CloneStream>,
  terms: Map<string, number>,
  keepLines: boolean,
  addedFor: ((path: string) => ((line: number) => boolean) | null) | null,
): EncodedStream[] {
  const encoded: EncodedStream[] = [];
  for (const stream of streams) {
    encoded.push(
      encodeStream(
        stream,
        terms,
        keepLines,
        addedFor ? addedFor(stream.filePath) : null,
      ),
    );
  }
  encoded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return encoded;
}

function windowHash(
  stream: EncodedStream,
  fullStart: number,
  fullEnd: number,
): bigint {
  const len = fullEnd - fullStart + 1;
  ensurePowers(len);
  const h1 =
    stream.pref1[fullEnd + 1]! -
    Math.imul(stream.pref1[fullStart]!, powers1[len]!);
  const h2 =
    stream.pref2[fullEnd + 1]! -
    Math.imul(stream.pref2[fullStart]!, powers2[len]!);
  return (BigInt(h1 >>> 0) << 32n) | BigInt(h2 >>> 0);
}

/** Every window of exactly `minTokens` code tokens (markers between them included). */
function forEachWindow(
  encoded: readonly EncodedStream[],
  minTokens: number,
  visit: (stream: EncodedStream, codeStart: number, hash: bigint) => void,
): void {
  for (const stream of encoded) {
    const count = stream.codeStarts.length;
    for (let codeStart = 0; codeStart + minTokens <= count; codeStart++) {
      const fullStart = stream.codeStarts[codeStart]!;
      const fullEnd = stream.codeStarts[codeStart + minTokens - 1]!;
      visit(stream, codeStart, windowHash(stream, fullStart, fullEnd));
    }
  }
}

function sortedWindowHashes(
  encoded: readonly EncodedStream[],
  minTokens: number,
): BigUint64Array {
  let total = 0;
  for (const stream of encoded)
    total += Math.max(0, stream.codeStarts.length - minTokens + 1);
  const hashes = new BigUint64Array(total);
  let at = 0;
  forEachWindow(encoded, minTokens, (_stream, _start, hash) => {
    hashes[at++] = hash;
  });
  hashes.sort();
  return hashes;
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
  return a.codeStart - b.codeStart;
}

interface FingerprintInfo {
  occs: Occurrence[];
  firstPerPath: Occurrence[];
  byKey: Map<string, Occurrence>;
}

export function computeNewCopies(opts: {
  baseStreams: Iterable<CloneStream>;
  headStreams: Iterable<CloneStream>;
  /** Head lines this change added, per file (rename-aware diff). */
  addedLines: ReadonlyMap<string, ReadonlySet<number>>;
  /** Files whose every line counts as added (untracked new files). */
  addedFiles?: ReadonlySet<string>;
  minTokens: number;
}): NewCopyRow[] {
  const { minTokens } = opts;
  if (!Number.isInteger(minTokens) || minTokens < 1) return [];
  const isAdded = (path: string, line: number): boolean =>
    opts.addedFiles?.has(path) === true ||
    opts.addedLines.get(path)?.has(line) === true;
  const { excess, headEncoded } = ((): {
    excess: Map<bigint, number>;
    headEncoded: EncodedStream[];
  } => {
    const terms = new Map<string, number>();
    const baseEncoded = encodeSide(opts.baseStreams, terms, false, null);
    const baseHashes = sortedWindowHashes(baseEncoded, minTokens);
    const headEncoded = encodeSide(opts.headStreams, terms, true, (path) =>
      opts.addedLines.has(path) || opts.addedFiles?.has(path)
        ? (line) => isAdded(path, line)
        : null,
    );
    return {
      excess: excessByWindow(
        baseHashes,
        sortedWindowHashes(headEncoded, minTokens),
      ),
      headEncoded,
    };
  })();
  if (excess.size === 0) return [];

  const streamByPath = new Map(headEncoded.map((s) => [s.path, s]));
  const occsByFingerprint = new Map<bigint, Occurrence[]>();
  forEachWindow(headEncoded, minTokens, (stream, codeStart, hash) => {
    if (!excess.has(hash)) return;
    const fullStart = stream.codeStarts[codeStart]!;
    const fullEnd = stream.codeStarts[codeStart + minTokens - 1]!;
    const occ: Occurrence = {
      path: stream.path,
      fullStart,
      fullEnd,
      codeStart,
      lineStart: stream.lines![fullStart]!,
      lineEnd: stream.lines![fullEnd]!,
      addedTokens: stream.addedPref
        ? stream.addedPref[fullEnd + 1]! - stream.addedPref[fullStart]!
        : 0,
    };
    const list = occsByFingerprint.get(hash);
    if (list === undefined) occsByFingerprint.set(hash, [occ]);
    else list.push(occ);
  });

  const chosen: ChosenWindow[] = [];
  for (const [hash, count] of excess) {
    const occs = occsByFingerprint.get(hash) ?? [];
    const addedOccs = occs.filter((occ) => occ.addedTokens > 0);
    const rest = occs.length - addedOccs.length;
    const wanted = Math.min(
      count,
      rest > 0 ? addedOccs.length : Math.max(0, addedOccs.length - 1),
    );
    const candidates = [...addedOccs].sort(
      (a, b) =>
        b.addedTokens - a.addedTokens ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
        b.codeStart - a.codeStart,
    );
    for (const occ of candidates.slice(0, wanted))
      chosen.push({ occ, fingerprint: hash });
  }
  if (chosen.length === 0) return [];

  const infoCache = new Map<bigint, FingerprintInfo>();
  const fingerprintInfo = (hash: bigint): FingerprintInfo => {
    const cached = infoCache.get(hash);
    if (cached) return cached;
    const occs = occsByFingerprint.get(hash) ?? [];
    const firstPerPath: Occurrence[] = [];
    const seenPaths = new Set<string>();
    const byKey = new Map<string, Occurrence>();
    for (const occ of occs) {
      byKey.set(`${occ.path}#${occ.fullStart}`, occ);
      if (!seenPaths.has(occ.path)) {
        seenPaths.add(occ.path);
        firstPerPath.push(occ);
      }
    }
    const info = { occs, firstPerPath, byKey };
    infoCache.set(hash, info);
    return info;
  };
  const partnerCandidates = (window: ChosenWindow): Occurrence[] => {
    const info = fingerprintInfo(window.fingerprint);
    const out: Occurrence[] = [];
    const seen = new Set<Occurrence>();
    // First occurrence per path first (the usual longest-match partners),
    // then every remaining occurrence: an aligning partner deep in a
    // repeated file must still be found. Callers stop at a full-length run,
    // so the common case stays linear.
    for (const occ of [...info.firstPerPath, ...info.occs]) {
      if (occ === window.occ || seen.has(occ)) continue;
      seen.add(occ);
      out.push(occ);
    }
    return out;
  };
  const successor = (occ: Occurrence, hash: bigint): Occurrence | undefined => {
    const stream = streamByPath.get(occ.path)!;
    const ordinal = stream.codeOrdinal[occ.fullStart]!;
    const nextFull = stream.codeStarts[ordinal + 1];
    if (nextFull === undefined) return undefined;
    return fingerprintInfo(hash).byKey.get(`${occ.path}#${nextFull}`);
  };

  chosen.sort((a, b) => compareOccurrences(a.occ, b.occ));
  const rows: NewCopyRow[] = [];
  let index = 0;
  while (index < chosen.length) {
    const first = chosen[index]!;
    let bestChain: Occurrence[] | null = null;
    let bestEnd = index;
    let maxRun = 1;
    while (
      index + maxRun < chosen.length &&
      chosen[index + maxRun]!.occ.path === first.occ.path &&
      chosen[index + maxRun]!.occ.codeStart ===
        chosen[index + maxRun - 1]!.occ.codeStart + 1
    )
      maxRun++;
    for (const candidate of partnerCandidates(first)) {
      const chain = [candidate];
      let partner = candidate;
      let end = index;
      while (
        end + 1 < chosen.length &&
        chosen[end + 1]!.occ.path === first.occ.path &&
        chosen[end + 1]!.occ.codeStart === chosen[end]!.occ.codeStart + 1
      ) {
        const next = successor(partner, chosen[end + 1]!.fingerprint);
        if (next === undefined) break;
        chain.push(next);
        partner = next;
        end++;
      }
      const better =
        bestChain === null ||
        chain.length > bestChain.length ||
        (chain.length === bestChain.length &&
        (chain[0]!.path !== first.occ.path) !==
          (bestChain[0]!.path !== first.occ.path)
          ? chain[0]!.path !== first.occ.path
          : chain.length === bestChain.length &&
            compareOccurrences(chain[0]!, bestChain[0]!) < 0);
      if (better) {
        bestChain = chain;
        bestEnd = end;
        if (chain.length >= maxRun) break;
      }
    }
    if (bestChain === null) {
      index++;
      continue;
    }
    const last = chosen[bestEnd]!;
    const stream = streamByPath.get(first.occ.path)!;
    const addedTokens = stream.addedPref
      ? stream.addedPref[last.occ.fullEnd + 1]! -
        stream.addedPref[first.occ.fullStart]!
      : 0;
    if (addedTokens >= minTokens) {
      const partnerFirst = bestChain[0]!;
      const partnerLast = bestChain[bestChain.length - 1]!;
      rows.push({
        file_path: first.occ.path,
        line_start: first.occ.lineStart,
        line_end: last.occ.lineEnd,
        another_file_path: partnerFirst.path,
        another_line_start: partnerFirst.lineStart,
        another_line_end: partnerLast.lineEnd,
        copied_tokens: last.occ.codeStart + minTokens - first.occ.codeStart,
        block_hash: windowHash(stream, first.occ.fullStart, last.occ.fullEnd)
          .toString(16)
          .padStart(16, "0"),
      });
    }
    index = bestEnd + 1;
  }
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
      a.another_line_end - b.another_line_end ||
      (a.block_hash < b.block_hash ? -1 : a.block_hash > b.block_hash ? 1 : 0),
  );
  return rows;
}
