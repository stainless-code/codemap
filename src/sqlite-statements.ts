function skipQuotedToken(sql: string, start: number, quote: string): number {
  const end = quote === "[" ? "]" : quote;
  let position = start + 1;
  while (position < sql.length) {
    const closing = sql.indexOf(end, position);
    if (closing === -1) return sql.length;
    if (quote === "[" || sql[closing + 1] !== end) return closing + 1;
    position = closing + 2;
  }
  return position;
}

export function hasMultipleStatements(sql: string): boolean {
  if (!sql.includes(";")) return false;

  let hasStatement = false;
  let terminated = false;
  let position = 0;
  while (position < sql.length) {
    const char = sql[position];
    if (sql.startsWith("--", position)) {
      const end = sql.indexOf("\n", position + 2);
      position = end === -1 ? sql.length : end + 1;
    } else if (sql.startsWith("/*", position)) {
      const end = sql.indexOf("*/", position + 2);
      position = end === -1 ? sql.length : end + 2;
    } else if (char === ";") {
      terminated = hasStatement;
      position++;
    } else if (/[ \t\n\r\f\uFEFF]/.test(char)) {
      position++;
    } else {
      if (terminated) return true;
      hasStatement = true;
      position =
        char === "'" || char === '"' || char === "`" || char === "["
          ? skipQuotedToken(sql, position, char)
          : position + 1;
    }
  }
  return false;
}
