/**
 * Every logo as one drawing: 40 units square on a 48 grid, 2-unit gaps, and one
 * colored part, the one that answers the tool's question. The flat marks and
 * the steel ones (`steel.ts`) both come from here.
 */
export type Mark =
  | "stainless"
  | "codemap"
  | "persist"
  | "layers"
  | "lossless"
  | "verdict";
export type ToolMark = Exclude<Mark, "stainless">;
export type Point = readonly [x: number, y: number];

export type Shape =
  | { kind: "polygon"; points: readonly Point[] }
  | { kind: "disc"; x: number; y: number; r: number }
  /** The top of the P: straight on the left, round on the right, with a hole. */
  | {
      kind: "bowl";
      left: number;
      top: number;
      x: number;
      y: number;
      outer: number;
      inner: number;
    };

const block = (x: number, y: number, width: number, height: number): Shape => ({
  kind: "polygon",
  points: [
    [x, y],
    [x + width, y],
    [x + width, y + height],
    [x, y + height],
  ],
});

export const DRAWINGS: Record<
  ToolMark,
  { body: readonly Shape[]; answer: Shape }
> = {
  // A C made of files, with the one you asked for in the middle.
  codemap: {
    body: [
      block(4, 4, 12, 12),
      block(18, 4, 12, 12),
      block(32, 4, 12, 12),
      block(4, 18, 12, 12),
      block(4, 32, 12, 12),
      block(18, 32, 12, 12),
      block(32, 32, 12, 12),
    ],
    answer: block(18, 18, 12, 12),
  },
  // A P with something safe inside.
  persist: {
    body: [
      { kind: "bowl", left: 7, top: 4, x: 27, y: 18, outer: 14, inner: 8 },
      block(7, 34, 12, 10),
    ],
    answer: { kind: "disc", x: 27, y: 18, r: 6 },
  },
  // An L made of stacked layers.
  layers: {
    body: [block(6, 4, 13, 12), block(6, 18, 13, 12)],
    answer: block(6, 32, 36, 12),
  },
  // Older messages get thinner. None of them disappear.
  lossless: {
    body: [block(4, 4, 2, 40), block(8, 4, 5, 40), block(15, 4, 10, 40)],
    answer: block(27, 4, 17, 40),
  },
  // A V that is half tick.
  verdict: {
    body: [
      {
        kind: "polygon",
        points: [
          [4, 4],
          [17, 4],
          [22.92, 18.81],
          [16.42, 35.06],
        ],
      },
    ],
    answer: {
      kind: "polygon",
      points: [
        [31, 4],
        [44, 4],
        [28, 44],
        [15, 44],
      ],
    },
  },
};

/** Main color, and the muted one for the blocks around it in colored steel. */
export const STEEL_COLORS: Record<ToolMark, { answer: string; body: string }> =
  {
    codemap: { answer: "#2f62f0", body: "#5f7fd0" },
    persist: { answer: "#eba900", body: "#c79a3a" },
    layers: { answer: "#0fa389", body: "#4f9e90" },
    lossless: { answer: "#7a57f2", body: "#8474c4" },
    verdict: { answer: "#e0402f", body: "#c4685e" },
  };

export const CORNER = 0.9;

/** Each corner as [where the curve starts, the corner, where it ends]. */
export const roundedCorners = (
  points: readonly Point[],
): readonly (readonly [Point, Point, Point])[] =>
  points.map((corner, index) => {
    const toward = (other: Point): Point => {
      const length = Math.hypot(other[0] - corner[0], other[1] - corner[1]);
      const share = Math.min(CORNER, length * 0.3) / length;
      return [
        corner[0] + (other[0] - corner[0]) * share,
        corner[1] + (other[1] - corner[1]) * share,
      ];
    };
    const previous = points[(index + points.length - 1) % points.length]!;
    const next = points[(index + 1) % points.length]!;
    return [toward(previous), corner, toward(next)] as const;
  });

const at = (value: number): string => String(Number(value.toFixed(2)));

const circle = (x: number, y: number, r: number): string =>
  `M${at(x - r)} ${at(y)}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;

export const toPath = (shape: Shape): string => {
  if (shape.kind === "disc") {
    return circle(shape.x, shape.y, shape.r);
  }
  if (shape.kind === "bowl") {
    const { left, top, x, y, outer, inner } = shape;
    return `M${left} ${top}H${x}a${outer} ${outer} 0 0 1 0 ${2 * outer}H${left}Z${circle(x, y, inner)}`;
  }
  const corners = roundedCorners(shape.points).map(
    ([start, corner, end], index) =>
      `${index ? "L" : "M"}${at(start[0])} ${at(start[1])}Q${at(corner[0])} ${at(corner[1])} ${at(end[0])} ${at(end[1])}`,
  );
  return `${corners.join("")}Z`;
};

export const bodyPath = (mark: ToolMark): string =>
  DRAWINGS[mark].body.map(toPath).join("");

export const answerPath = (mark: ToolMark): string =>
  toPath(DRAWINGS[mark].answer);

/** The company mark: a panel, four screws and a dial. Same as `public/logo.svg`. */
export const PANEL_PATH =
  "M14 4h20a10 10 0 0 1 10 10v20a10 10 0 0 1-10 10H14A10 10 0 0 1 4 34V14A10 10 0 0 1 14 4ZM11 9a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM37 9a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM11 35a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM37 35a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM24 14.25a9.75 9.75 0 1 0 0 19.5 9.75 9.75 0 0 0 0-19.5Z";
export const DIAL_PATH =
  "M22.75 16.86a7.25 7.25 0 1 0 2.5 0V24a1.25 1.25 0 0 1-2.5 0Z";
