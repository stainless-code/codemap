import type { Picture } from "./block";

/**
 * The part of the view on each picture, in units from the middle of the block: see
 * `Picture` in `block.ts`. `unit` is the size of one unit when the picture is taken.
 */
export const PICTURES: Record<
  Picture["view"],
  Omit<Picture, "view"> & { unit: number }
> = {
  wide: { left: -0.9, top: -0.38, width: 2.02, height: 1.29, unit: 900 },
  phone: { left: -0.92, top: -0.45, width: 1.97, height: 1.45, unit: 336 },
};
