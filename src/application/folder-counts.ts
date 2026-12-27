const FOLDERS_NAMED = 8;
const DEEPEST_FOLDER = 6;
const SHALLOWEST_FOLDER = 2;

export interface FolderItems<Item> {
  folder: string;
  items: Item[];
}

export function topFolders<Item>(
  items: readonly Item[],
  pathOf: (item: Item) => string,
  sizeOf: (items: readonly Item[]) => number,
): FolderItems<Item>[] {
  const groupAt = (depth: number) =>
    Map.groupBy(items, (item) =>
      pathOf(item).split("/").slice(0, -1).slice(0, depth).join("/"),
    );
  let depth = DEEPEST_FOLDER;
  while (depth > SHALLOWEST_FOLDER && groupAt(depth).size > FOLDERS_NAMED) {
    depth--;
  }
  return [...groupAt(depth)]
    .map(([folder, inside]) => ({ folder: folder || ".", items: inside }))
    .sort(
      (a, b) =>
        sizeOf(b.items) - sizeOf(a.items) || (a.folder < b.folder ? -1 : 1),
    )
    .slice(0, FOLDERS_NAMED);
}
