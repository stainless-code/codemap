export const HOSTILE_NAMES = [
  "a`HOSTILE`b",
  "``HOSTILE",
  "HOSTILE`",
  "`",
  "@HOSTILE/team",
  "a|HOSTILE|b",
  "[HOSTILE](http://example.com)",
  "<img src=HOSTILE>",
  "one\n\n# HOSTILE\r\n<b>",
  "one\u2028\u0000HOSTILE",
];

export const HOSTILE_TEXT = /HOSTILE|<img|<a |<b>|`/;

export const textOutsideCode = (markdown: string): string =>
  Bun.markdown
    .html(markdown, { tagFilter: false })
    .replace(/<code>[^<]*<\/code>/g, "");
