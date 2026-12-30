# Test plan: Bear import

`npm install && npm test` runs series 1-4. The first run downloads Thymer's public web client into
`tests/.cache`: the tests drive the import dialog against an in-memory workspace, but Markdown is parsed
by Thymer's own code.

| # | Series | Checks |
|---|---|---|
| 1 | Note text, tags, links | Title, highlights, code, tasks, tables with line breaks, tag spelling, link forms |
| 2 | Attachments | `.bear`, Markdown export, Safari picker, missing, failed and damaged files |
| 3 | Importing again | Text is replaced once, same titles stay apart, the user's own pages are untouched |
| 4 | Other sources | Obsidian, Joplin, Logseq: same result as v0.0.12 |
| 5 | Real exports | `BEAR_EXPORTS=/path/one:/path/two npm test` imports each folder three times: no word lost, every attachment present, no Bear markup left |

## By hand, in Thymer

The in-memory workspace cannot check the upload to Thymer's servers or how pages look.

1. Import a few notes with pictures into a new collection. Pictures show, tags are clickable, the `tags` column is filled.
2. Import the same folder again into that collection. The number of pages and pictures does not change, including in a note with a table.
