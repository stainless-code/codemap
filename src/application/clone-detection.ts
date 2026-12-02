/**
 * Token-level clone detection — the derived pass behind `clones.enabled`.
 *
 * Pipeline: per-file normalised token streams (cached in
 * `clone_token_streams`, keyed by content hash) → one concatenated token
 * array with a unique separator per file → **suffix array** (prefix doubling)
 * + **LCP array** (Kasai) → maximal repeated runs of at least `minTokens`
 * code tokens → `clone_groups` / `clone_instances`. Detection compares the
 * full stream (markers included, so runs must match markers too);
 * `minTokens` and `token_length` count code tokens only, excluding `"/"`,
 * `f:*` and `hole`.
 *
 * The pass is derived, not incremental: it recomputes from the cached streams
 * on every index run while enabled, so recipes can never read a half-updated
 * clone snapshot (`docs/roadmap.md` § No split-brain incremental index).
 *
 * Determinism: streams are ordered by path, token ids by first appearance in
 * that order, groups by `(token_length desc, instance_count desc, first
 * instance)`, instances by `(file_path, token_start)`. Two runs over the same
 * tree produce byte-identical tables — goldens depend on it.
 */

import { DEFAULT_MIN_CLONE_TOKENS } from "../constants";
import {
  deleteCloneDetection,
  insertCloneGroups,
  insertCloneInstances,
  readCloneTokenStreams,
  pruneCloneTokenStreams,
  upsertCloneTokenStream,
} from "../db";
import type { CodemapDatabase, CloneGroupRow, CloneInstanceRow } from "../db";

/**
 * Matching mode, recorded on every group. Streams are always cached
 * strict-normalised; `renamed` / `loose` are projected from them in memory.
 */
export type CloneMode = "strict" | "renamed" | "loose";

export const CLONE_MODES = ["strict", "renamed", "loose"] as const;

/** Default minimum repeated run, in code tokens (~10–20 source lines). */
export { DEFAULT_MIN_CLONE_TOKENS };

/** Hard ceiling on stored groups, applied after ordering — bounds DB growth. */
export const MAX_CLONE_GROUPS = 500;

/**
 * Runs repeated more often than this are boilerplate (generated code, import
 * walls) rather than refactor candidates; skipping them also bounds the memory
 * a single candidate can hold.
 */
export const MAX_CLONE_INSTANCES_PER_GROUP = 100;

/**
 * Bare name of a name token, or `null` when `token` holds no name. Every
 * identifier (`id:<name>`, private `id:#<name>`, optional `id:<name>:optional`)
 * and every component JSX tag (`jsx:Foo`) names a binding; built-in JSX tags
 * (`jsx:div`, `jsx:my-el`) and every `jsx:` structure token are fixed — only
 * upper-case-first `jsx:` names can be components, mirroring React's own
 * host-vs-component split. The `:optional` suffix is dropped here, so `x` and
 * `x?` are one name for the one-to-one check (the projection keeps the
 * suffix, so `a` only still matches `b?` in the comparison itself).
 */
function cloneNameKey(token: string): string | null {
  if (token.startsWith("id:")) {
    const name = token.slice(3);
    return name.endsWith(":optional")
      ? name.slice(0, -":optional".length)
      : name;
  }
  if (token.startsWith("jsx:")) {
    const name = token.slice(4);
    if (/^[A-Z]/.test(name)) return name;
  }
  return null;
}

/**
 * Project one strict token to the shape `mode` compares on. `renamed`
 * drops every name to a single token — keeping the `:optional` suffix and
 * the `#` private family, so `a?` only renames with another optional name
 * and `#a` only with another private name; `loose` additionally drops every
 * literal to its kind (`lit:s:…` → `lit:s:*`, template parts and JSX text
 * included). Markers, keywords, operators, `ts:*` types and `:optional`
 * suffixes are never changed, so different operators, tree shapes or literal
 * kinds can never share a projected run. The projection is one-to-one per
 * token, so projected positions are original positions.
 */
export function projectCloneToken(token: string, mode: CloneMode): string {
  if (mode === "strict") return token;
  if (cloneNameKey(token) !== null) {
    if (token.startsWith("id:")) {
      const name = token.slice(3);
      const optional = name.endsWith(":optional") ? ":optional" : "";
      const privateFamily = name.startsWith("#") ? "#" : "";
      return `id:${privateFamily}*${optional}`;
    }
    return "jsx:*";
  }
  if (mode === "loose") {
    if (token.startsWith("lit:")) {
      const colon = token.indexOf(":", 4);
      return colon === -1 ? token : `${token.slice(0, colon + 1)}*`;
    }
    if (token.startsWith("tpl:")) return "tpl:*";
  }
  return token;
}

/** Field marker carrying a module path, whose literal must stay exact. */
const IMPORT_SOURCE_MARKER = "f:source";

/**
 * Project a whole stream for `mode`. Code naming a module is never
 * projected: an import source (the literal after `f:source`), an
 * `import = require()` target (after `ts:external-module`), a
 * `declare module '...'` name (a literal after `f:id`), an import
 * attribute's value (the literal after `f:value` inside
 * `import:attribute`), and the callee plus first literal argument of a bare
 * `require(...)` call stay exact — two different modules never match in any
 * mode, even though their literals would project to the same kind.
 */
function projectCloneStream(stream: CloneStream, mode: CloneMode): CloneStream {
  if (mode === "strict") return stream;
  const { tokens } = stream;
  const keep = new Set<number>();
  let inImportAttribute = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "import:attribute") inImportAttribute = true;
    const prev = i > 0 ? tokens[i - 1]! : "";
    if (prev === IMPORT_SOURCE_MARKER || prev === "ts:external-module") {
      keep.add(i);
    } else if (prev === "f:id" && token.startsWith("lit:")) {
      keep.add(i);
    } else if (
      prev === "f:value" &&
      inImportAttribute &&
      token.startsWith("lit:")
    ) {
      keep.add(i);
      inImportAttribute = false;
    }
    if (
      (token === "call" || token === "call:optional") &&
      tokens[i + 1] === "f:callee" &&
      tokens[i + 2] === "id:require" &&
      tokens[i + 3] === "/" &&
      tokens[i + 4] === "f:arguments" &&
      tokens[i + 5] !== undefined &&
      (tokens[i + 5]!.startsWith("lit:") || tokens[i + 5]!.startsWith("tpl:"))
    ) {
      keep.add(i + 2);
      keep.add(i + 5);
    }
  }
  const projected = tokens.map((token, i) =>
    keep.has(i) ? token : projectCloneToken(token, mode),
  );
  return { ...stream, tokens: projected };
}

/** One file's token stream, as read back from the cache. */
export interface CloneStream {
  filePath: string;
  tokens: readonly string[];
  lines: readonly number[];
}

/** Whether a stream token is a structure marker, not code. */
export function isCloneMarkerToken(token: string): boolean {
  return token === "/" || token === "hole" || token.startsWith("f:");
}

/** One occurrence of a repeated run. `tokenStart` is 0-based in the file. */
export interface CloneInstance {
  filePath: string;
  lineStart: number;
  lineEnd: number;
  tokenStart: number;
  tokenLength: number;
}

/** All occurrences of one repeated run. */
export interface CloneGroup {
  mode: CloneMode;
  tokenLength: number;
  instances: CloneInstance[];
}

export interface DetectCloneOptions {
  minTokens?: number;
  mode?: CloneMode;
  maxGroups?: number;
  maxInstancesPerGroup?: number;
}

interface EncodedStreams {
  /** Token ids + per-file separators + one terminal 0, all non-negative. */
  combined: Int32Array;
  /** Stream index owning each position, or -1 for separators. */
  owner: Int32Array;
  /** Token index within the owning stream, or -1 for separators. */
  offset: Int32Array;
  /** 1 when the token at this position is a marker (`/`, `f:*`, `hole`). */
  isMarker: Uint8Array;
}

/**
 * Concatenate streams into one integer array. Each file's tokens are followed
 * by a separator unique to that file, so no LCP can cross a file boundary and
 * every repeated run is necessarily intra-file-bounded. The terminal 0 is the
 * smallest symbol, which keeps suffix sorting well-defined.
 */
function encodeStreams(streams: readonly CloneStream[]): EncodedStreams {
  const ids = new Map<string, number>();
  let total = 0;
  for (const stream of streams) total += stream.tokens.length;
  const length = total + streams.length + 1;
  const combined = new Int32Array(length);
  const owner = new Int32Array(length).fill(-1);
  const offset = new Int32Array(length).fill(-1);
  const isMarker = new Uint8Array(length).fill(1);

  let position = 0;
  for (let s = 0; s < streams.length; s++) {
    const stream = streams[s]!;
    for (let t = 0; t < stream.tokens.length; t++) {
      const token = stream.tokens[t]!;
      let id = ids.get(token);
      if (id === undefined) {
        id = ids.size + 1;
        ids.set(token, id);
      }
      // Token ids start above every separator value (1..streams.length).
      combined[position] = streams.length + id;
      owner[position] = s;
      offset[position] = t;
      isMarker[position] = isCloneMarkerToken(token) ? 1 : 0;
      position++;
    }
    // Unique per file → cannot match any other position.
    combined[position] = streams.length - s;
    position++;
  }
  // `combined[position]` stays 0: the terminal sentinel.
  return { combined, owner, offset, isMarker };
}

/**
 * Suffix array by prefix doubling with counting sort — O(n log n) time,
 * O(n) space, no recursion.
 */
export function buildSuffixArray(symbols: Int32Array): Int32Array {
  const n = symbols.length;
  if (n === 0) return new Int32Array(0);

  let maxSymbol = 0;
  for (let i = 0; i < n; i++)
    if (symbols[i]! > maxSymbol) maxSymbol = symbols[i]!;

  const sa = new Int32Array(n);
  let rank = new Int32Array(n);
  let nextRank = new Int32Array(n);
  const count = new Int32Array(maxSymbol + 1);
  for (let i = 0; i < n; i++) count[symbols[i]!]++;
  for (let i = 1; i <= maxSymbol; i++) count[i] += count[i - 1]!;
  for (let i = n - 1; i >= 0; i--) sa[--count[symbols[i]!]!] = i;

  rank[sa[0]!] = 0;
  for (let i = 1; i < n; i++) {
    const previous = sa[i - 1]!;
    const current = sa[i]!;
    rank[current] =
      rank[previous]! + (symbols[current] !== symbols[previous] ? 1 : 0);
  }
  let classes = rank[sa[n - 1]!]! + 1;

  const shifted = new Int32Array(n);
  const classCount = new Int32Array(n);
  for (let k = 1; k < n && classes < n; k <<= 1) {
    let p = 0;
    for (let i = n - k; i < n; i++) shifted[p++] = i;
    for (let i = 0; i < n; i++) {
      const candidate = sa[i]! - k;
      if (candidate >= 0) shifted[p++] = candidate;
    }
    classCount.fill(0, 0, classes);
    for (let i = 0; i < n; i++) classCount[rank[i]!]!++;
    for (let i = 1; i < classes; i++) classCount[i] += classCount[i - 1]!;
    for (let i = n - 1; i >= 0; i--) {
      const suffix = shifted[i]!;
      sa[--classCount[rank[suffix]!]!] = suffix;
    }

    nextRank[sa[0]!] = 0;
    for (let i = 1; i < n; i++) {
      const previous = sa[i - 1]!;
      const current = sa[i]!;
      const previousSecond = previous + k < n ? rank[previous + k]! : -1;
      const currentSecond = current + k < n ? rank[current + k]! : -1;
      nextRank[current] =
        nextRank[previous]! +
        (rank[current] !== rank[previous] || currentSecond !== previousSecond
          ? 1
          : 0);
    }
    const swap = rank;
    rank = nextRank;
    nextRank = swap;
    classes = rank[sa[n - 1]!]! + 1;
  }
  return sa;
}

/**
 * LCP array aligned to the suffix array: `lcp[i] = LCP(sa[i-1], sa[i])`,
 * `lcp[0] = 0`. Kasai's algorithm, O(n).
 */
export function buildLcpArray(
  symbols: Int32Array,
  suffixArray: Int32Array,
): Int32Array {
  const n = symbols.length;
  const lcp = new Int32Array(n);
  if (n === 0) return lcp;
  const position = new Int32Array(n);
  for (let i = 0; i < n; i++) position[suffixArray[i]!] = i;

  let common = 0;
  for (let i = 0; i < n; i++) {
    const slot = position[i]!;
    if (slot === 0) {
      common = 0;
      continue;
    }
    const other = suffixArray[slot - 1]!;
    while (
      i + common < n &&
      other + common < n &&
      symbols[i + common] === symbols[other + common]
    ) {
      common++;
    }
    lcp[slot] = common;
    if (common > 0) common--;
  }
  return lcp;
}

/** One internal node of the suffix tree: a leaf range sharing `depth` tokens. */
interface LcpInterval {
  depth: number;
  from: number;
  to: number;
}

/**
 * Enumerate the LCP-intervals (suffix-tree internal nodes) with the classic
 * monotonic stack. Each interval is right-maximal by construction: the leaves
 * diverge immediately after `depth`.
 */
function lcpIntervals(lcp: Int32Array): LcpInterval[] {
  const n = lcp.length;
  const intervals: LcpInterval[] = [];
  if (n === 0) return intervals;
  const stack: { depth: number; from: number }[] = [{ depth: 0, from: 0 }];

  for (let i = 1; i < n; i++) {
    const depth = lcp[i]!;
    let from = i - 1;
    while (stack.length > 1 && stack[stack.length - 1]!.depth > depth) {
      const node = stack.pop()!;
      intervals.push({ depth: node.depth, from: node.from, to: i - 1 });
      from = node.from;
    }
    const top = stack[stack.length - 1]!;
    if (top.depth < depth) stack.push({ depth, from });
  }
  while (stack.length > 1) {
    const node = stack.pop()!;
    intervals.push({ depth: node.depth, from: node.from, to: n - 1 });
  }
  return intervals;
}

interface Candidate {
  /** Code-token length (markers excluded). */
  tokenLength: number;
  /**
   * Trimmed positions in the combined array (first code token of each run),
   * sorted by `(owner, offset)`.
   */
  positions: number[];
  /** Offset from the trimmed start to the last code token (inclusive). */
  lastCodeOffset: number;
}

/**
 * Equality pattern of the names inside one instance's span: each name token
 * becomes the index of its bare name's first occurrence in the span
 * (`a + b` → `0,1`, `x + x` → `0,0`). Two instances can only be renames of
 * each other when their patterns match — the mapping from first occurrence
 * order to first occurrence order is then a bijection, while a collapsed
 * name (`a + b` vs `x + x`) has a different pattern and never groups. The
 * bare name keys a variable and a component of the same name as one name
 * (`id:Foo` and `jsx:Foo` are the same binding).
 */
function renamePattern(
  stream: CloneStream,
  tokenStart: number,
  spanEnd: number,
): string {
  const firstSeen = new Map<string, number>();
  const key: number[] = [];
  const end = Math.min(spanEnd, stream.tokens.length);
  for (let i = tokenStart; i < end; i++) {
    const name = cloneNameKey(stream.tokens[i]!);
    if (name === null) continue;
    let index = firstSeen.get(name);
    if (index === undefined) {
      index = firstSeen.size;
      firstSeen.set(name, index);
    }
    key.push(index);
  }
  return key.join(",");
}

/**
 * Split a projected run into one candidate per rename pattern, so instances
 * that disagree on the one-to-one name mapping never share a group. A
 * pattern left with a single instance cannot form a group and drops.
 */
function partitionByRenamePattern(
  candidate: Candidate,
  ordered: readonly CloneStream[],
  owner: Int32Array,
  offset: Int32Array,
): Candidate[] {
  const byPattern = new Map<string, number[]>();
  for (const position of candidate.positions) {
    const key = renamePattern(
      ordered[owner[position]!]!,
      offset[position]!,
      // The span's stream end: the trimmed start plus the offset of its last
      // code token, so every name in the span is scanned — markers included.
      offset[position]! + candidate.lastCodeOffset + 1,
    );
    const bucket = byPattern.get(key);
    if (bucket === undefined) byPattern.set(key, [position]);
    else bucket.push(position);
  }
  const parts: Candidate[] = [];
  for (const positions of byPattern.values()) {
    if (positions.length < 2) continue;
    parts.push({
      tokenLength: candidate.tokenLength,
      positions,
      lastCodeOffset: candidate.lastCodeOffset,
    });
  }
  return parts;
}

function instanceKey(owner: number, offset: number): string {
  return `${owner}:${offset}`;
}

function compareCandidates(a: Candidate, b: Candidate): number {
  if (a.tokenLength !== b.tokenLength) return b.tokenLength - a.tokenLength;
  if (a.positions.length !== b.positions.length) {
    return b.positions.length - a.positions.length;
  }
  for (let i = 0; i < a.positions.length; i++) {
    const diff = a.positions[i]! - b.positions[i]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

/** How many groups `detectClones` dropped for each limit, if reported. */
export interface CloneDetectionCutStats {
  /** Groups dropped for exceeding `maxInstancesPerGroup` (boilerplate). */
  oversizeGroupsDropped: number;
  /** Groups dropped for exceeding `maxGroups`. */
  cappedGroupsDropped: number;
}

interface FoundCandidates {
  candidates: Candidate[];
  owner: Int32Array;
  offset: Int32Array;
}

/**
 * Maximal repeated runs over `streams`, as candidates. The instance limit
 * is deliberately not applied here: splitting can both raise and lower the
 * counts that matter (101 occurrences splitting into 50 and 51 must yield
 * two groups), so limits are applied to the final groups instead.
 */
function findCandidates(
  streams: readonly CloneStream[],
  minTokens: number,
): FoundCandidates {
  const { combined, owner, offset, isMarker } = encodeStreams(streams);
  const suffixArray = buildSuffixArray(combined);
  const lcp = buildLcpArray(combined, suffixArray);

  // Prefix counts of code tokens so each interval's code length is O(1).
  const codePrefix = new Int32Array(combined.length + 1);
  for (let i = 0; i < combined.length; i++) {
    codePrefix[i + 1] = codePrefix[i]! + (isMarker[i] === 1 ? 0 : 1);
  }

  const candidates: Candidate[] = [];
  for (const interval of lcpIntervals(lcp)) {
    if (interval.depth < minTokens) continue;
    const leafCount = interval.to - interval.from + 1;
    if (leafCount < 2) continue;

    const rawPositions: number[] = [];
    let boundary = -2;
    let leftDiverse = false;
    for (let i = interval.from; i <= interval.to; i++) {
      const position = suffixArray[i]!;
      if (owner[position]! < 0) {
        rawPositions.length = 0;
        break;
      }
      // Left-maximality: a repeat whose every occurrence is preceded by the
      // same token extends left and is represented by that longer run.
      const previous = position === 0 ? -1 : combined[position - 1]!;
      if (boundary === -2) boundary = previous;
      else if (previous !== boundary) leftDiverse = true;
      rawPositions.push(position);
    }
    if (rawPositions.length === 0 || !leftDiverse) continue;

    // Code length of the full run; every leaf shares the same first
    // `depth` tokens, so one representative position suffices.
    const rep = rawPositions[0]!;
    const codeLength = codePrefix[rep + interval.depth]! - codePrefix[rep]!;
    if (codeLength < minTokens) continue;
    let first = -1;
    for (let k = 0; k < interval.depth; k++) {
      if (isMarker[rep + k] === 0) {
        first = k;
        break;
      }
    }
    if (first === -1) continue;
    let last = -1;
    for (let k = interval.depth - 1; k >= 0; k--) {
      if (isMarker[rep + k] === 0) {
        last = k;
        break;
      }
    }
    if (last === -1) continue;
    const positions = rawPositions.map((position) => position + first);
    positions.sort((a, b) => owner[a]! - owner[b]! || offset[a]! - offset[b]!);
    candidates.push({
      tokenLength: codeLength,
      positions,
      lastCodeOffset: last - first,
    });
  }
  return { candidates, owner, offset };
}

function candidateKey(candidate: Candidate): string {
  return `${candidate.tokenLength}|${candidate.positions.join(",")}`;
}

/**
 * Find repeated token runs of at least `minTokens` code tokens across
 * `streams`. Detection compares the full stream (markers included);
 * `minTokens` and `tokenLength` count code tokens only. A run that begins
 * or ends on a marker is trimmed to its first and last code tokens, so
 * markers add no length and move no line numbers.
 *
 * `streams` are always the cached strict-normalised streams; `renamed` and
 * `loose` project them in memory (never mutating the input) and additionally
 * split each projected run by rename pattern, so a group only holds
 * instances whose names map one-to-one in first-occurrence order. Non-strict
 * modes also consider the exact candidates, so every `strict` group is
 * found there or lies inside a found group; sub-spans of a projected run
 * are not searched beyond those exact candidates. Both limits are applied
 * to the final groups after splitting, then `maxGroups` cuts.
 *
 * Returns groups ordered by `(token_length desc, instance_count desc, first
 * instance)`; instances ordered by `(file_path, token_start)`. A group is
 * dropped when a longer-or-equal group already covers every one of its
 * occurrences (containment pruning), so nested sub-repeats do not flood the
 * output. Pass `outStats` to learn how many groups each limit dropped.
 */
export function detectClones(
  streams: readonly CloneStream[],
  options: DetectCloneOptions = {},
  outStats?: CloneDetectionCutStats,
): CloneGroup[] {
  const minTokens = options.minTokens ?? DEFAULT_MIN_CLONE_TOKENS;
  const mode = options.mode ?? "strict";
  if (!(CLONE_MODES as readonly string[]).includes(mode)) {
    throw new TypeError(
      `[clones] unknown mode ${JSON.stringify(mode)} (expected "strict", "renamed" or "loose")`,
    );
  }
  const maxGroups = options.maxGroups ?? MAX_CLONE_GROUPS;
  const maxInstances =
    options.maxInstancesPerGroup ?? MAX_CLONE_INSTANCES_PER_GROUP;
  if (minTokens < 1 || streams.length === 0) return [];

  const ordered = [...streams].sort((a, b) =>
    a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0,
  );
  const projected =
    mode === "strict"
      ? ordered
      : ordered.map((stream) => projectCloneStream(stream, mode));
  const projectedRun = findCandidates(projected, minTokens);
  const { owner, offset } = projectedRun;
  const candidates = projectedRun.candidates;
  if (mode !== "strict") {
    // The projected and exact encodings share one layout (projection is
    // one-to-one per token), so positions compare directly across runs.
    const strictRun = findCandidates(ordered, minTokens);
    const seen = new Set(candidates.map(candidateKey));
    for (const candidate of strictRun.candidates) {
      const key = candidateKey(candidate);
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push(candidate);
      }
    }
  }

  // Non-strict modes split each projected run by rename pattern before
  // pruning, so containment only ever compares final groups. `strict` is
  // the identity: names already match exactly, so patterns always agree.
  // Ordering happens after the split (group sizes change), before the cap.
  const expanded =
    mode === "strict"
      ? candidates
      : candidates.flatMap((candidate) =>
          partitionByRenamePattern(candidate, ordered, owner, offset),
        );
  expanded.sort(compareCandidates);

  const kept: Candidate[] = [];
  const keptKeys: Set<string>[] = [];
  const groupsByKey = new Map<string, number[]>();
  let oversizeGroupsDropped = 0;
  let cappedGroupsDropped = 0;
  for (const candidate of expanded) {
    if (candidate.positions.length > maxInstances) {
      oversizeGroupsDropped++;
      continue;
    }
    const keys = candidate.positions.map((position) =>
      instanceKey(owner[position]!, offset[position]!),
    );
    let redundant = false;
    for (const keptIndex of groupsByKey.get(keys[0]!) ?? []) {
      const existing = keptKeys[keptIndex]!;
      if (keys.every((key) => existing.has(key))) {
        redundant = true;
        break;
      }
    }
    if (redundant) continue;
    if (kept.length >= maxGroups) {
      cappedGroupsDropped++;
      continue;
    }
    const index = kept.length;
    kept.push(candidate);
    keptKeys.push(new Set(keys));
    for (const key of keys) {
      const bucket = groupsByKey.get(key);
      if (bucket === undefined) groupsByKey.set(key, [index]);
      else bucket.push(index);
    }
  }
  if (outStats) {
    outStats.oversizeGroupsDropped = oversizeGroupsDropped;
    outStats.cappedGroupsDropped = cappedGroupsDropped;
  }

  return kept.map((candidate) => ({
    mode,
    tokenLength: candidate.tokenLength,
    instances: candidate.positions.map((position) => {
      const stream = ordered[owner[position]!]!;
      const tokenStart = offset[position]!;
      const lastToken = Math.min(
        tokenStart + candidate.lastCodeOffset,
        stream.lines.length - 1,
      );
      return {
        filePath: stream.filePath,
        lineStart: stream.lines[tokenStart]!,
        lineEnd: stream.lines[lastToken]!,
        tokenStart,
        tokenLength: candidate.tokenLength,
      };
    }),
  }));
}

export interface CloneDetectionStats {
  groups: number;
  instances: number;
  /** Groups dropped for exceeding `maxInstancesPerGroup` (boilerplate). */
  oversizeGroupsDropped: number;
  /** Groups dropped for exceeding `maxGroups`. */
  cappedGroupsDropped: number;
}

/**
 * Cache one file's token stream. Keyed by content hash, so an unchanged file
 * is never re-tokenised and a rename reuses the same row.
 */
export function cacheCloneTokenStream(
  db: CodemapDatabase,
  contentHash: string,
  mode: CloneMode,
  stream: { tokens: readonly string[]; lines: readonly number[] },
): void {
  upsertCloneTokenStream(db, contentHash, mode, stream.tokens, stream.lines);
}

/**
 * Recompute `clone_groups` / `clone_instances` from the token-stream cache.
 * Caller gates on `clones.enabled`; when disabled this never runs, so nothing
 * is tokenised and no clone row exists.
 */
export function persistCloneDetection(
  db: CodemapDatabase,
  options: DetectCloneOptions = {},
): CloneDetectionStats {
  const mode = options.mode ?? "strict";
  pruneCloneTokenStreams(db);
  // The cache holds strict streams only (`index-engine` always writes
  // `strict`); `renamed` / `loose` project them at detection time. A mode
  // switch is a clones-settings change and upgrades the run to a full
  // rebuild, so the rows below were re-tokenised with every file before
  // this pass ran.
  const streams: CloneStream[] = readCloneTokenStreams(db, "strict").map(
    (row) => ({
      filePath: row.file_path,
      tokens: row.tokens,
      lines: row.lines,
    }),
  );
  const cutStats: CloneDetectionCutStats = {
    oversizeGroupsDropped: 0,
    cappedGroupsDropped: 0,
  };
  const groups = detectClones(streams, { ...options, mode }, cutStats);

  const groupRows: CloneGroupRow[] = [];
  const instanceRows: CloneInstanceRow[] = [];
  groups.forEach((group, index) => {
    groupRows.push({
      id: index + 1,
      mode: group.mode,
      token_length: group.tokenLength,
      instance_count: group.instances.length,
    });
    for (const instance of group.instances) {
      instanceRows.push({
        group_id: index + 1,
        file_path: instance.filePath,
        line_start: instance.lineStart,
        line_end: instance.lineEnd,
        token_start: instance.tokenStart,
        token_length: instance.tokenLength,
      });
    }
  });

  db.transaction(() => {
    deleteCloneDetection(db);
    insertCloneGroups(db, groupRows);
    insertCloneInstances(db, instanceRows);
  })();

  return {
    groups: groupRows.length,
    instances: instanceRows.length,
    oversizeGroupsDropped: cutStats.oversizeGroupsDropped,
    cappedGroupsDropped: cutStats.cappedGroupsDropped,
  };
}
