---
name: find-session
description: Search the contents of past OpenCode sessions (what was said, not just titles) to find an earlier conversation, e.g. "find the convo where we talked about X" or "which session did we set up Y in".
---

# Find a past session by its contents

OpenCode keeps sessions in a SQLite database, so don't grep the database files. Use the search script next to this file. It talks to the running OpenCode service through `opencode api`, reads only, and searches every top-level session in every project:

```sh
python3 -I scripts/search.py TERM [TERM ...] [--limit N] [--archived] [--context N]
```

- A session matches when **all** terms appear somewhere in it (case-insensitive substring).
- It searches user messages, assistant replies and compaction summaries. Tool output (file reads, command output) is skipped.
- A fork's copied history is skipped, so each match is reported in the session where it was actually said.
- Results are newest first, with title, session ID, last update, directory, and up to 3 snippets.
- `--archived` includes archived sessions. `--context` sets snippet width.

## How to search

1. Pick 1 to 3 distinctive terms from what the user remembers. Prefer specific words (`selinux`, `:Z`, `herdr`) over common ones (`container`, `fix`).
2. Too many results: add a term. None: try fewer terms, synonyms, or other spellings, or `--archived`.
3. Report the best matches briefly: title, when, and why it matches (the snippet). Include the session ID.
4. To read more of a session: `opencode api get /api/experimental/session/<id>/export` and look at the messages around the match. That output is large, so filter it, don't print it whole.

The user can open a session from `/resume` (type part of its title) or with `opencode -s <id>`.
