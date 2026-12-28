/**
 * Lights the name that a command asks for in the answer below it, as the home page lights pins.
 * The colour is in theme.css. A highlight changes no element, so nothing moves, and a
 * browser without it, or without scripts, shows the plain answer.
 */
const COMMAND = /(?:^|\n)(?:\$ |npx )?codemap \w+ (?<names>[^\n]*)/;

/** The names before the first option: `History.undo` also stands for `undo`. */
const askedNames = (command: string): string[] =>
  (COMMAND.exec(command)?.groups?.names ?? "")
    .split(/ -| #/)[0]!
    .split(" ")
    .flatMap((name) => [name, ...name.split(".")])
    .filter((name) => /^[\w$]{3,}$/.test(name));

const rangesOf = (code: Element, names: string[]): Range[] => {
  const word = new RegExp(
    `(?<![\\w$])(?:${names.map((name) => name.replaceAll("$", "\\$")).join("|")})(?![\\w$])`,
    "g",
  );
  const texts = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  const ranges: Range[] = [];
  while (texts.nextNode()) {
    const text = texts.currentNode as Text;
    for (const { 0: name, index } of text.data.matchAll(word)) {
      const range = new Range();
      range.setStart(text, index);
      range.setEnd(text, index + name.length);
      ranges.push(range);
    }
  }
  return ranges;
};

export const lightAskedNames = (): void => {
  if (!("highlights" in CSS)) return;
  const ranges = [
    ...document.querySelectorAll('.prose pre[data-language="text" i] > code'),
  ].flatMap((code) => {
    const answer = code.textContent;
    const above = code.parentElement!.previousElementSibling;
    const command = answer.startsWith("$ ")
      ? answer.split("\n")[0]!
      : (above?.querySelector(":scope > code")?.textContent ?? "");
    const names = askedNames(command);
    return names.length > 0 ? rangesOf(code, names) : [];
  });
  CSS.highlights.set("asked", new Highlight(...ranges));
};
