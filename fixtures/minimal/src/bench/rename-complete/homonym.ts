// Same-named symbol in another module — a `define_in`-anchored rename must
// leave this one (and its namespace consumer) byte-identical.
export function renameMe(): string {
  const parts = ["homo", "nym"];
  return parts.join("-");
}
