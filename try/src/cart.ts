import { price } from "./price";

export const total = (amounts: number[]): number =>
  amounts.map(price).reduce((sum, value) => sum + value, 0);
