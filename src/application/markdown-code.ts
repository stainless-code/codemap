const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export function code(text: string): string {
  const printable = text.replace(UNPRINTABLE, "\uFFFD") || " ";
  const runs = printable.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(0, ...runs.map((run) => run.length)) + 1);
  const isPadded = /^[ `]|[ `]$/.test(printable) && printable.trim() !== "";
  const padding = isPadded ? " " : "";
  return `${fence}${padding}${printable}${padding}${fence}`;
}
