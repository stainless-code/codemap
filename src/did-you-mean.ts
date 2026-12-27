function closestNames(input: string, names: string[]): string[] {
  const needle = input.toLowerCase();
  return names
    .map((name) => {
      const target = name.toLowerCase();
      let row = Array.from({ length: target.length + 1 }, (_, i) => i);
      for (let i = 0; i < needle.length; i++) {
        const next = [i + 1];
        for (let j = 0; j < target.length; j++) {
          next.push(
            Math.min(
              next[j]! + 1,
              row[j + 1]! + 1,
              row[j]! + (needle[i] === target[j] ? 0 : 1),
            ),
          );
        }
        row = next;
      }
      return { name, distance: row[target.length]! };
    })
    .filter(
      ({ name, distance }) =>
        distance <= Math.max(2, Math.floor(needle.length / 3)) ||
        name.toLowerCase().startsWith(needle),
    )
    .sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name))
    .slice(0, 3)
    .map(({ name }) => name);
}

export function didYouMean(input: string, names: string[]): string {
  const matches = closestNames(input, names);
  return matches.length
    ? ` Did you mean ${matches.map((name) => `\`${name}\``).join(", ")}?`
    : "";
}
