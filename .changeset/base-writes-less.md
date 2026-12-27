---
"@stainless-code/codemap": patch
---

**`changes`, `gate --base` and `query --base` write only the files that the index of the base commit needs.** Before, they wrote every file of the commit into `.codemap/audit-cache`. In a sandbox that forbids folders such as `.vscode`, as coding agents use it, the command ended with exit code 1.

- Images, fonts and other files that Codemap doesn't read are empty there. A gate that searches for text still searches all files.
- If the base needs a file that the system doesn't let Codemap write, such as `.vscode/settings.json`, the command goes on without it and names it in a warning. A gate doesn't count that file as new.
- The answers are the same as before.
- The files of a base of cal.com take 53 MB on disk instead of 228 MB. The first command for a base is a little faster.

The next command with `--base` builds the index of the base again by itself.
