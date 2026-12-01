// Rename fixture source module. `renameMe` is consumed only through a
// namespace import of the `export *` barrel; `sameLineTarget` appears twice on
// one line in `same-line.ts`.
export function renameMe(list: readonly string[]): number {
  let total = 0;
  for (const item of list) total += item.length;
  return total;
}

export function sameLineTarget(value: number): number {
  return value + 1;
}
