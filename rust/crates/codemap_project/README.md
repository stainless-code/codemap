# codemap_project

A project: its root, its state folder, its config, what Git says about it, and which files count. Port of `project-root.ts`, `state-dir.ts`, `config.ts`, `config-schema.ts`, `config-text.ts`, `git-tree.ts`, `tracked-exceptions.ts`, `bundled-files.ts` and `collectFiles`.

Plain values in a `config.ts` or `config.js` are read from the text. Anything else is run with Node, or with Bun if that fails.

Both versions read `tests/configs.json` (`src/config-cases.test.ts`).

## Not here yet

- **`tsconfigPath` that isn't readable as a tsconfig.** The file has to exist and must not be a folder. Reading it is the work of `codemap_modules`.
- **The version pin** of a project (`version-pin.ts`).

## Bugs of the TypeScript version, copied

- **`GIT_DIR` and `GIT_WORK_TREE` empty the index.** `listGitFiles` keeps the variables of the environment, all other calls of Git remove them. `GIT_DIR=/b/.git GIT_WORK_TREE=/b codemap --root /a --full` lists the files of `/b`, finds none of them in `/a`, and stores 0 files.
- **A folder with a line break in its name is left out** by a full run, because `**` of picomatch stops at one. The next `codemap` adds its files, because `includeMatcher` doesn't stop. `mkdir $'a\nb'; touch $'a\nb/c.md'; codemap --full` stores 0 files, then `codemap` 1 file.

## Differences

- **`index.db.codemap-new`, with what SQLite puts beside it, is in the `.gitignore` of the state folder,** which is wanted: a first run that is killed leaves this file until the next one. Where both versions run, each writes its own text again.
- **A state folder that is a link** is refused if Git tracks the link, because then the repository decides which folder codemap writes to. A link in the folder is replaced or refused, see `codemap_index`. The TypeScript version follows all of them.
- The reason behind `isn't plain JSON` has the words of another parser. Bun and Node differ there too.
- A pattern that leads out of the project, such as `../other/**`, matches nothing.
