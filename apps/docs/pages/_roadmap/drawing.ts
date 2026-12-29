/** The blocks of /roadmap as a technical drawing: seen from above, at the same angle on both sides. */
import { COLUMNS, parts } from "./parts";
import type { Part, State } from "./parts";

const BLOCK = { width: 150, depth: 104 };
const GAP = { x: 12, y: 80 };
const HEIGHT: Record<State, number> = { today: 60, made: 60, idea: 46 };
const PINS = { columns: 11, rows: 8 };
/** How far a pencil line goes on beyond a corner. */
const OVERSHOOT = 9;

type Point = readonly [x: number, y: number];
type Line = readonly [from: Point, to: Point];

export interface Pin {
  at: Point;
  /** `up` is a pin that stands up, `hole` a place without a pin yet. */
  kind: "flat" | "up" | "blue" | "hole" | "pencil";
}

export interface Drawing {
  part: Part;
  top: string;
  left: string;
  right: string;
  /** The whole block, to point at. */
  outline: string;
  shadow: string;
  /** Where the name starts, on the left side. */
  name: Point;
  pencil: Line[];
  pins: Pin[];
}

const round = (value: number) => Math.round(value * 10) / 10;
const flatten = (x: number, y: number, z: number): Point => [
  round((x - y) * Math.cos(Math.PI / 6)),
  round((x + y) / 2 - z),
];
const shape = (...points: Point[]) =>
  points.map((point) => point.join()).join(" ");

/** The same line, a little longer on both ends, as one draws with a ruler. */
const ruled = ([[x0, y0], [x1, y1]]: Line): Line => {
  const share = OVERSHOOT / Math.hypot(x1 - x0, y1 - y0);
  const [dx, dy] = [(x1 - x0) * share, (y1 - y0) * share];
  return [
    [round(x0 - dx), round(y0 - dy)],
    [round(x1 + dx), round(y1 + dy)],
  ];
};

const pinKind = (
  state: State,
  order: number,
  column: number,
  row: number,
): Pin["kind"] | undefined => {
  if (state === "today")
    return (column * 7 + row * 13 + order * 5) % 17 < 2 ? "up" : "flat";
  if (state === "made") return column < 5 - (row % 2) ? "blue" : "hole";
  return row % 2 === 0 && column % 2 === 0 ? "pencil" : undefined;
};

const draw = (part: Part, order: number): Drawing => {
  const x = (order % COLUMNS) * (BLOCK.width + GAP.x);
  const y = Math.floor(order / COLUMNS) * (BLOCK.depth + GAP.y);
  const [x1, y1, z] = [x + BLOCK.width, y + BLOCK.depth, HEIGHT[part.state]];
  const top = {
    back: flatten(x, y, z),
    right: flatten(x1, y, z),
    front: flatten(x1, y1, z),
    left: flatten(x, y1, z),
  };
  const ground = {
    right: flatten(x1, y, 0),
    front: flatten(x1, y1, 0),
    left: flatten(x, y1, 0),
  };
  const pins: Pin[] = [];
  for (let row = 0; row < PINS.rows; row++) {
    for (let column = 0; column < PINS.columns; column++) {
      const kind = pinKind(part.state, order, column, row);
      if (!kind) continue;
      const along = x + ((column + 1) * BLOCK.width) / (PINS.columns + 1);
      const across = y + ((row + 1) * BLOCK.depth) / (PINS.rows + 1);
      pins.push({ at: flatten(along, across, z), kind });
    }
  }
  const edges: Line[] = [
    [top.back, top.right],
    [top.right, top.front],
    [top.front, top.left],
    [top.left, top.back],
    [top.left, ground.left],
    [top.front, ground.front],
    [top.right, ground.right],
    [ground.left, ground.front],
    [ground.front, ground.right],
  ];
  return {
    part,
    top: shape(top.back, top.right, top.front, top.left),
    left: shape(top.left, top.front, ground.front, ground.left),
    right: shape(top.right, top.front, ground.front, ground.right),
    outline: shape(
      top.back,
      top.right,
      ground.right,
      ground.front,
      ground.left,
      top.left,
    ),
    shadow: shape(
      flatten(x + 8, y + 24, 0),
      flatten(x1 + 26, y + 24, 0),
      flatten(x1 + 26, y1 + 34, 0),
      flatten(x + 8, y1 + 34, 0),
    ),
    name: flatten(x + 11, y1, z / 2 - 6),
    pencil: part.state === "idea" ? edges.map(ruled) : [],
    pins,
  };
};

/** From the back to the front, so that a nearer block covers the one behind it. */
export const drawings = parts
  .map(draw)
  .map((drawing, order) => ({
    drawing,
    distance: (order % COLUMNS) + Math.floor(order / COLUMNS),
  }))
  .sort((a, b) => a.distance - b.distance)
  .map(({ drawing }) => drawing);

const corners = drawings.flatMap(({ outline }) =>
  outline.split(" ").map((point) => point.split(",").map(Number)),
);
const [xs, ys] = [corners.map(([x]) => x!), corners.map(([, y]) => y!)];
const ROOM = 24;
export const viewBox = [
  Math.min(...xs) - ROOM,
  Math.min(...ys) - ROOM,
  Math.max(...xs) - Math.min(...xs) + 2 * ROOM,
  Math.max(...ys) - Math.min(...ys) + 2 * ROOM,
]
  .map(round)
  .join(" ");
