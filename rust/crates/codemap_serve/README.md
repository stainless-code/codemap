# codemap_serve

`codemap mcp` (stdin and stdout) and `codemap serve` (HTTP): the same tools for agents and for scripts. Port of `mcp-server.ts`, `http-server.ts`, `resource-handlers.ts`, `server-indexing.ts`, `session-lifecycle.ts`, `mcp-tool-*.ts` and the schemas of `tool-handlers.ts`.

## How a tool gets its answer

`tools::answer` has one arm for each tool. It reads the arguments into a type of its own, opens the index with `server.index.open`, calls the function of the crate that answers, and gives back an `Answer`: the JSON or text, the notes that belong to it, and the freshness of the index. The two servers only differ in how they send it.

- **The arguments were checked** against `src/tools/tools.json` before, with a message for each thing that is wrong. A tool doesn't check them again.
- **`call.config`** are the settings as the file has them now. `Settings` goes through the door of [`codemap_disk`](../codemap_disk/README.md): it reads them again if the file, one that it imports by a relative path, or a folder in `include` has changed or come. What else a `config.ts` reads while it runs, nobody can know. For a question about a change it never runs the `config.ts` of the change: that is code which nobody may have read yet. It does run the one of the commit that it compares with, because that is the side that people trust.
- **At most 8 calls at once** over MCP, and 200 more wait in order (`turns.rs`). Any further call gets the error `-32000` at once. Only `tools/call` and `resources/read` take a turn, so a `ping` or a cancelled call is heard at once.
- **`call.stop`** is set when the client cancels, leaves, or the server ends. A running query ends by itself. Whatever else takes long asks `is_set()`.
- **A tool without an arm** says that this version doesn't have it yet.

`tools.json` is the answer to `tools/list`, compiled in and sent as it is. Its texts are written there by hand. `src/serve-cases.test.ts` compares names, types and required arguments with the TypeScript version, and writes the cases in `tests/` from it. `own-tools.json` has the tools that only this version has: `move`.

### The texts of the tools

An agent chooses a tool by its text, and pays for the whole list in every session. So:

- **The first sentence decides:** what the agent gets, in the words of a question about code. Many clients cut the rest. Then comes when to take another tool.
- **Each argument has a sentence of its own,** with an example where the form isn't obvious. A test looks for that.
- **No tool explains itself by a command,** which an agent over MCP doesn't know.
- **All of it has less than 27 KB,** which the same test checks. It was 32 KB with the texts of the TypeScript version.

`mcp-instructions.md` in `codemap_agents` is what the server sends at the start. It leads from a question to a tool, has at most 2,000 characters because clients cut more, and belongs together with this list.

## No MCP library, and no async

The official [`rmcp`](https://crates.io/crates/rmcp) 3.17 brings 63 crates, among them an async runtime, and 99 with HTTP. What we use of MCP is eight methods over lines of JSON, and all work behind them blocks: SQLite, files, Git. So a call has a thread, and the protocol is `mcp.rs`.

HTTP is read with `httparse`, the parser of hyper, which needs nothing else. `tiny_http` was the other choice: it doesn't notice that a client has left, and has no time limit for a slow one.

Until the answer to `initialize`, 8.5 ms pass instead of 99 ms with Node 24, and an idle server takes 6 MB instead of 101 MB (Mac Studio under load, December 2026).

## The index

It is made by a program of its own, which the server starts (`index-for-server`). A parser that crashes ends that run and not the server, its memory goes back to the system, and a server that ends stops it at once. The run gets its order as the first line of its input: the settings of the server, and the files if some are enough, so it never loads the config itself. When the server is gone, however it ended, the input is closed and the run ends too.

The index of another commit, for `changes` and `gate`, is made the same way (`base-index-for-server`).

As long as there is no index of the whole project, a question about a name or a file (`show`, some recipes) has only its own files read, with `open_part`. The answer says `"coverage": "partial"`. That matters without a watcher, because a watcher starts with the whole project and a question waits for that run.

`affected` only follows imports. Without an index of the whole project it reads just these into the memory of the server, as the command does, and nothing of that is left for the next question. If the client leaves, the reading ends. If it takes longer than a call may wait, a run for the whole index begins, and one of the next calls has the answer from that. This is the only tool that parses all files inside the server.

If another program makes the index, the run waits for it. A call waits up to 20 seconds, then it says how far the index is.

## Other worktrees

An agent works in one worktree, and its server was started in another. So every tool takes `root`, the full path of a worktree, and answers from its index, settings and recipes. A server belongs to one repository, and `worktrees.rs` finds out what a call is about:

- **`root`** names a worktree, or a folder in it. For a server of `packages/one`, it means `packages/one` over there.
- **A full path in another argument** leads to its worktree by itself, also through a link. If worktrees are inside one another, the innermost counts. Paths of two worktrees in one call are refused.
- **Without either,** the server answers for its own folder, as before.
- **The answer says it** if it isn't about the server's own folder: `@codemap/worktree` over MCP, `X-Codemap-Worktree` over HTTP, and `worktree` in `codemap://files/…`.
- **Only worktrees that Git lists.** The `.git` of a worktree leads to its repository, and anybody can write such a file. So the file `gitdir` in the repository has to lead back. If somebody has moved the worktree, the answer says that `git worktree repair` helps.
- **Whatever writes needs `root`,** also into the index: `apply`, `save_baseline`, `ingest_coverage`, every tool without `readOnlyHint`. With just a path, also a relative one into a worktree inside of the project, the answer has the argument that is missing.
- **A `config.ts` runs only with `root`,** too. If just a path leads there, what its text says counts, or else the settings from before, or else the defaults, and the answer says so. The config of a commit (`base`) doesn't run either. Values at that commit then have no settings to count with, so there are none.
- **With a state folder outside of the project** (`--state-dir`), a server answers only for its own worktree, because the others have no place for their index there.

A worktree gets its watcher with the first question, and a new index starts with a copy of the nearest one. After 10 minutes without a question, both the watcher and the memory go, and no more than 16 worktrees are kept. One that is deleted goes within 2 seconds, and the log doesn't mention it. If a run was just writing there, `git worktree remove` can end with `Directory not empty`. The run ends at once, but Git has forgotten the worktree and left its files, so somebody has to delete them. If only the state folder is left, the server deletes what codemap wrote, by the names in its `.gitignore`, and then the folder if nothing else is in it. **Nothing brings a deleted worktree back:** only a command that begins, or a question, makes a state folder (`state::prepare_in`). Every run, watcher, lock and log only writes into one that is there.

**The folder in which it was started** can be deleted, also on Windows: a server goes to the top of the disk as soon as it knows its paths (`program::leave_this_folder`), and a codemap that waits for a pinned one does, too. What else stands there isn't ours: the program that started the server, Node.js if it came from npm, and `codemap.exe` itself if it is installed in that folder.

**Another one in the same place** is noticed by its `.git` file: when the settings were read, during a run, before the answer goes out, and with the next question. It gets settings, index and watcher of its own.

**At most two index runs at once,** for all worktrees together (`runs.rs`). A run that a question waits for begins before one from a watcher.

## The watcher

`watch.rs` keeps the index up to date while nobody asks, for the servers and for `codemap watch`. It has the same run made that a question would have made, see [`codemap_watch`](../codemap_watch/README.md) for when. **No answer trusts it:** each question still looks at the files, or compares their times with those of the last look (see "A question to a server" in [`codemap_index`](../codemap_index/README.md)). So an answer is right however late the system reports a change.

- **`watch_active`** says that it is at work. `pending_sync`, `pending_paths` and `reindex_in_flight` are for `/health`, and for answers with `"autoIndex": false`. An answer that has looked itself has nothing pending.
- **It never runs a `config.ts`.** Nobody has asked, and the branch that was just checked out may be somebody else's. The next question runs it, as a command would.
- **A run that fails is made again,** after 1 second, then 2, up to 5 minutes. The change that caused it is reported only once, so without that the index would stay behind until the next one.
- **With `"autoIndex": false`** it still updates an index that is there, as today.

## Who may ask

- A server listens on `127.0.0.1` unless told otherwise, and any other address needs a token.
- A request with an `Origin`, or that a browser marks as coming from another site, is refused. So is a `Host` that isn't this machine, because a page can give its own name to this address.
- A body has at most 1 MiB, 16 MiB for `verify`. The headers have at most 16 KiB, and 60 seconds to arrive. There are at most 256 connections.
- A request that two programs could read in two ways is refused, for example with two lengths.

## Differences

- **A newer index is left alone.** With two versions in use, two servers of the TypeScript version write the index anew in turns, each time somebody asks. Here the older server says that a newer version wrote it, and to restart. `codemap --full` still replaces it.
- **A server follows its config file.** The TypeScript version notices only `entryFiles`. Change `include` there, and the server answers by the old list until it starts again, while each command makes the index by the new one.
- **A text search needs no program of its own,** and there may be more than two at a time. For the regular expression `(\w+HIT)` on a word with 3 million letters, the TypeScript version gives up after a second for each file. Here it has the answer after 0.03 seconds.
- **`apply` says how its index stood** when the rows were made. The TypeScript version looks after the edits, so it names its own commit as one that the index doesn't know. It also adds `invocationMode` with `until_empty`, which says the same as `mode`.
- **`"autoIndex": false`** and changed files: `query` names how many files the index doesn't know, as `show` does. The TypeScript version is silent there.
- **`codemap serve` watches from the start,** not from the first question on.
- **`codemap watch` ends at once.** It doesn't finish what is left to do, because the next command does.
- **A cancelled query ends.** `notifications/cancelled`, or an HTTP client that leaves, stops the SQL that is running. In the TypeScript version it runs to its end, and nobody else gets an answer meanwhile.
- **Calls don't wait for each other,** so answers may come in another order than the questions. MCP allows that.
- **A script that closes the input** still gets its answers, for up to 20 seconds and with the index they wait for, as long as somebody reads the output. The TypeScript version ends without an answer if the index has to be made first. A signal, the end of the client or a closed output still ends the server at once.
- **A client of HTTP that closes only the side on which it sends,** like `printf … | nc -N`, gets the answers that take less than half a second. The system doesn't say whether such a client is gone. Node sends it nothing.
- **One server answers for all worktrees of its repository.** The TypeScript version knows only its own folder, and about a path in another worktree it says `No test file imports …`, which looks like an answer. A path of another repository gets an error here.
- **An answer has at most 32 MB.** A join without a limit would fill the memory. The error says after how many rows it stopped, and what helps. The command `codemap query` has no such limit.
- **`/health` without the token** of a server that has one says only `{"ok":true}`, and no answer without it names the version. In the TypeScript version, everybody gets the version and the state of the index.
- **A header that comes twice,** if the server reads it, gets status 400. The TypeScript version takes the first `Authorization`.
- **A server that is told to end** gives running calls 10 seconds.
- **`serve --port 80`** answers. Clients leave this port out of the `Host` header, which the TypeScript version refuses.
- **A request without `Host`** in HTTP/1.1, or with one twice, gets status 400.
- **`tools/call` without a name** and `resources/read` without a URI get the error `-32602` with a sentence. The TypeScript version sends `-32603` and the JSON of zod.
- **A message over stdin** may have 17 MB, not 10, so that `verify` takes the same over both ways.
- **A port in use** gives a sentence of ours, not that of the runtime.
- **No `Date` header.** Nobody needs it from a server on the same machine.
