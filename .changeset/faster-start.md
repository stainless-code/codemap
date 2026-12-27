---
"@stainless-code/codemap": patch
---

Every command starts a little faster with Node, about 7 ms on an Apple M4 Max. Codemap keeps its compiled code in `~/.cache/codemap/compiled` (in `$XDG_CACHE_HOME/codemap/compiled` when that is set), on Windows in `%LOCALAPPDATA%\codemap\compiled`. That is about 1 MB for each version. You can delete it, and `NODE_DISABLE_COMPILE_CACHE=1` turns it off.
