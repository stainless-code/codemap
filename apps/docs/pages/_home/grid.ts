/** Where each pin stands: folders together, the files of a folder together. */

export const ROWS = 52;

export interface Grid {
  columns: number;
  rows: number;
  /** For each function its cell, counted row by row. */
  cellOf: Int32Array;
  /** For each cell its function, or -1. */
  pinAt: Int32Array;
}

const zoneOf = (file: string): string => {
  if (/\.test\.|test-helpers/.test(file)) return "tests";
  const [top = "", folder, inside] = file.split("/");
  return top === "src" && inside ? `src/${folder}` : top;
};

/** The functions by folder, the largest folder first. */
const inZones = (files: string[], fileOf: number[]): number[] =>
  [
    ...Map.groupBy(fileOf.keys(), (pin) =>
      zoneOf(files[fileOf[pin]!]!),
    ).values(),
  ]
    .sort((a, b) => b.length - a.length)
    .flat();

/**
 * A Hilbert curve for a rectangle of any size: neighbours on the curve are neighbours on
 * the block, so a file is one island and not a long line.
 * After https://github.com/jakubcerveny/gilbert (BSD-2-Clause).
 */
function* curve(
  x: number,
  y: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): Generator<[x: number, y: number]> {
  const width = Math.abs(ax + ay);
  const height = Math.abs(bx + by);
  const [dax, day] = [Math.sign(ax), Math.sign(ay)];
  const [dbx, dby] = [Math.sign(bx), Math.sign(by)];
  if (height === 1) {
    for (let i = 0; i < width; i++) yield [x + dax * i, y + day * i];
    return;
  }
  if (width === 1) {
    for (let i = 0; i < height; i++) yield [x + dbx * i, y + dby * i];
    return;
  }
  let [ax2, ay2] = [Math.trunc(ax / 2), Math.trunc(ay / 2)];
  let [bx2, by2] = [Math.trunc(bx / 2), Math.trunc(by / 2)];
  if (2 * width > 3 * height) {
    if (Math.abs(ax2 + ay2) % 2 && width > 2) {
      ax2 += dax;
      ay2 += day;
    }
    yield* curve(x, y, ax2, ay2, bx, by);
    yield* curve(x + ax2, y + ay2, ax - ax2, ay - ay2, bx, by);
    return;
  }
  if (Math.abs(bx2 + by2) % 2 && height > 2) {
    bx2 += dbx;
    by2 += dby;
  }
  yield* curve(x, y, bx2, by2, ax2, ay2);
  yield* curve(x + bx2, y + by2, ax, ay, bx - bx2, by - by2);
  yield* curve(
    x + (ax - dax) + (bx2 - dbx),
    y + (ay - day) + (by2 - dby),
    -bx2,
    -by2,
    -(ax - ax2),
    -(ay - ay2),
  );
}

export function createGrid(files: string[], fileOf: number[]): Grid {
  const order = inZones(files, fileOf);
  const columns = 2 * Math.ceil(order.length / ROWS / 2);
  const cellOf = new Int32Array(order.length);
  const pinAt = new Int32Array(columns * ROWS).fill(-1);
  let next = 0;
  for (const [x, y] of curve(0, 0, columns, 0, 0, ROWS)) {
    const pin = order[next++];
    if (pin === undefined) break;
    const cell = y * columns + (columns - 1 - x);
    cellOf[pin] = cell;
    pinAt[cell] = pin;
  }
  return { columns, rows: ROWS, cellOf, pinAt };
}
