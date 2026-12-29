/** A hand under the block, as everyone puts it there first. */
type Finger = readonly [
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
];

/** From the middle, in rows. The palm is a short and thick finger. */
const HAND: readonly Finger[] = [
  [-1, 9, 1, 13, 8.2],
  [-6.5, 4, -10, -10.5, 2.3],
  [-2, 2, -3.2, -16, 2.5],
  [3, 2, 4, -14.5, 2.45],
  [7.5, 5, 11.5, -8.5, 2.1],
  [-7, 13, -16.5, 3.5, 2.7],
];

/** How high the hand lifts a pin at this place, from 0 to 1. */
export const liftAt = (x: number, y: number): number => {
  let highest = 0;
  for (const [x0, y0, x1, y1, radius] of HAND) {
    const [dx, dy] = [x1 - x0, y1 - y0];
    const along = ((x - x0) * dx + (y - y0) * dy) / (dx * dx + dy * dy);
    const share = Math.min(1, Math.max(0, along));
    const away = Math.hypot(x - x0 - dx * share, y - y0 - dy * share) / radius;
    if (away < 1) highest = Math.max(highest, Math.sqrt(1 - away * away));
  }
  return highest;
};
