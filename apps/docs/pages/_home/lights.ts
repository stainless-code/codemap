/** Which pins stand up for an answer, and in which blue. */
import type { Light, Lights } from "./block";
import type { Answer, Wall } from "./callers";
import type { Grid } from "./grid";

export const WHITE = "#ffffff";
/** From a direct caller to one that is seven or more steps away. */
export const BLUES = [
  "#7d9fff",
  "#6e94fe",
  "#5f89fd",
  "#517efc",
  "#4373fb",
  "#3d6bf7",
  "#2f5cf0",
];

export const lightsOf = (
  { cellOf }: Grid,
  entries: Iterable<readonly [pin: number, light: Light]>,
): Lights => new Map([...entries].map(([pin, light]) => [cellOf[pin]!, light]));

export function callerLights(answer: Answer, wall: Wall, grid: Grid): Lights {
  const lights = new Map<number, Light>();
  const users = answer.uses.dots.map((user) => [user, 1] as const);
  for (const [caller, steps] of [...users, ...answer.callers]) {
    if (caller >= wall.count) continue;
    lights.set(caller, {
      at: 0.25 + steps * 0.13 + Math.random() * 0.12,
      color: BLUES[Math.min(steps, BLUES.length) - 1]!,
      height: Math.max(1.2, 6.4 - steps * 0.72),
    });
  }
  for (const own of answer.own) {
    lights.set(own, { at: 0, color: WHITE, glow: 1.5, height: 10.5 });
  }
  return lightsOf(grid, lights);
}
