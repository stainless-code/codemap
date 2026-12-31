---
anchor: global
category: Symbol & reference lookup
identity:
  - file_path
  - text
params:
  - name: text
    type: string
    required: true
    description: The text to search for, such as localStorage
  - name: regex
    type: boolean
    default: false
    description: The text is a JavaScript regular expression (default false)
  - name: ignore_case
    type: boolean
    default: false
    description: Any case (default false)
  - name: whole_word
    type: boolean
    default: false
    description: Whole words only (default false)
  - name: in
    type: string
    default: ""
    description: Search only here, in a folder, a file or a pattern such as *.vue (default everywhere)
  - name: outside
    type: string
    default: ""
    description: Leave out this folder, such as src/data (default none)
  - name: code_only
    type: boolean
    default: false
    description: Leave out tests and files that aren't code (default false)
actions:
  - type: review-text
    auto_fixable: false
    description: "The line has the text you asked for. `symbol_name` is the function, class or test around it, and `section` says whether the file is code, a test or something else."
---

Every line with a text, in all files, with the function around it.

The recipe searches the files as they are now, like `codemap search`, also those that aren't in the index, such as `.env` or `.html`. Unlike `codemap search` it lists every line. Use it in a gate, or to filter by folder.

```bash
codemap query --recipe find-text --params text=localStorage
codemap query --recipe find-text --params text=localStorage,outside=src/data,code_only=true
codemap query --recipe find-text --params 'text=\bdebounce\(,regex=true'
```

A comma in `--params` starts the next parameter. For a text with a comma, write `\x2c` and add `regex=true`. In a gate, over MCP and over HTTP, `params` is JSON, and a comma is a comma.

What wasn't searched, such as binary files, is said in a message next to the rows. The list isn't complete then.

`text` is the line without the space around it. Of a line over 200 characters you see the part around the first place.

A line counts as the same one while its file and `text` stay the same. In a gate with `scope: introduced`, a line that only moves inside its file or whose file is renamed isn't new, but a line that is edited is.

For other columns, or to join with coverage or Git history, search in your own SQL. The places are in the table `hits` then:

```bash
codemap query --text localStorage "SELECT file_path, line_start, symbol_name, text FROM hits"
```

A project recipe works the same way: read `hits` in the SQL and declare a parameter `text`. As in every recipe, each parameter needs a `?` in the SQL, in the same order: `WITH params(text) AS (SELECT ?) SELECT file_path, line_start FROM hits`. Parameters named `regex`, `ignore_case`, `whole_word` and `in` set the options of the search.
