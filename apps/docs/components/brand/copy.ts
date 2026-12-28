/** Copies an SVG file's source. Safari wants the clipboard call before the wait. */
export const copyFile = async (url: string): Promise<boolean> => {
  const source = fetch(url).then((response) => {
    if (!response.ok) {
      throw new Error(`${response.status} for ${url}`);
    }
    return response.text();
  });
  try {
    if (typeof ClipboardItem === "undefined") {
      await navigator.clipboard.writeText(await source);
    } else {
      const text = source.then(
        (svg) => new Blob([svg], { type: "text/plain" }),
      );
      await navigator.clipboard.write([
        new ClipboardItem({ "text/plain": text }),
      ]);
    }
    return true;
  } catch {
    return false;
  }
};

export const copyText = async (text: string): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
};

const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

/** Shows a short answer in place of a label, then puts the label back. */
export const sayFor = (label: HTMLElement, answer: string): void => {
  label.dataset.rest ??= label.textContent ?? "";
  label.textContent = answer;
  clearTimeout(timers.get(label));
  timers.set(
    label,
    setTimeout(() => {
      label.textContent = label.dataset.rest ?? "";
    }, 1500),
  );
};
