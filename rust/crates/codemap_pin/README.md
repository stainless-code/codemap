# codemap_pin

A project can say in `.codemap/version` which codemap it wants. If this one is another, it gets the right one and lets that do the work. Port of `version-pin.ts`.

1. **An installed one wins.** A codemap in the `node_modules` of the project runs itself, because `package.json` has its version.
2. **It looks in the cache of the user,** `~/.cache/codemap/versions`, the same as that of the TypeScript version.
3. **It downloads the archive of the release once.** Nothing is unpacked before its SHA-256 is the one in `checksums.txt`, and only files that a release has are taken. Then it asks the new program for its version.
4. **It becomes that program** (`exec`). So the terminal, signals and whoever started it see one process, and there is nothing to pass on. Windows doesn't have that: there it waits for the other one and gives its exit code.

The variable `CODEMAP_PIN_RESOLVED` tells the pinned version not to look for a pin again. Git and the config of the project don't get it, because a hook can start codemap for another project.

## Downloads

`curl` does it, or `wget` where that is missing, and `tar` unpacks. macOS, Windows and nearly every Linux have them, and they know the proxy and the certificates of the computer. A TLS of our own would add megabytes to every codemap, for something that few projects use, once for each version.

## Both kinds of archives

Up to 0.18, an archive has its own Node in `lib/runtime` and the program in `lib/dist`. Since Rust, `codemap` in it is the program, on Windows `lib/codemap.exe`. This crate starts both.

**The other way round doesn't work:** codemap 0.18 looks for `lib/runtime/node` in the archive of a version in Rust, and says that it isn't there. A project that pins such a version needs a newer codemap on the computer, or one in `package.json`.

## Differences

- **A proxy just works.** The TypeScript version says how to make Node use it.
- **A pinned server ends by itself** when its client is gone. The TypeScript version watches for that in its place.
- **Errors of the network** have the words of `curl`.

**A known limit on Windows:** if somebody kills the codemap that waits, the pinned one isn't killed with it. A command and an MCP server still end by themselves, but `codemap serve` stays until it is ended too. Ctrl+C reaches both.
