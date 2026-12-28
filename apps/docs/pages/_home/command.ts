export const escape = (text: string): string =>
  text.replace(
    /[&<>"]/g,
    (sign) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[sign]!,
  );

/** A command as HTML. Each option stays on one line with its value. */
export const commandHtml = (command: string): string =>
  escape(command).replace(
    /--?[a-z][^\s]*(?: [^\s-][^\s]*)?/g,
    (option) => `<span class="cm-whole">${option}</span>`,
  );
