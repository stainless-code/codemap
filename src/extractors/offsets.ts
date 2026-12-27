export function buildLineMap(source: string): number[] {
  const offsets = [0];
  for (
    let i = source.indexOf("\n");
    i !== -1;
    i = source.indexOf("\n", i + 1)
  ) {
    offsets.push(i + 1);
  }
  return offsets;
}

export function countLines(source: string): number {
  let lineCount = 1;
  for (
    let i = source.indexOf("\n");
    i !== -1;
    i = source.indexOf("\n", i + 1)
  ) {
    lineCount++;
  }
  return lineCount;
}

export function offsetToLine(lineMap: number[], offset: number): number {
  let lo = 0;
  let hi = lineMap.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineMap[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** External: the node of an oxc binding also covers its `?`, `!` and type annotation. */
export function identifierEnd(node: {
  start: number;
  end: number;
  name?: unknown;
  typeAnnotation?: unknown;
  optional?: unknown;
}): number {
  return typeof node.name === "string" && (node.typeAnnotation || node.optional)
    ? node.start + node.name.length
    : node.end;
}
