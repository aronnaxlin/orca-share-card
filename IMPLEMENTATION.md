# Implementation Notes

Orca Share Card is an Orca plugin (`trusted-worker` + HTML panel) that reproduces Lody's share-card look inside Orca.

## Layout

```
panel/   sandboxed HTML panel: UI, Markdown parser, DOM preview, Canvas exporter
src/     background worker (TypeScript): Orca CLI adapter, caches, clipboard, file output
```

## Rendering

- `panel/markdown.mjs` is a small dependency-free Markdown parser (headings, lists, quotes, GFM tables, fenced code, inline styles).
- `panel/card-design.mjs` holds the design constants adapted from Lody: preset widths, spacing, mat range and the six backdrops.
- The preview is built as DOM; export re-draws the same layout with Canvas 2D (`panel/canvas-export.mjs`) so the PNG matches the preview at 1x/2x/3x. Card colors are pinned and do not follow the Orca theme. Only the panel chrome does.
- The Orca logo in the caption is drawn from the official SVG path.

## Getting conversations

The worker shells out to the Orca CLI (no shell, argument validation, timeouts, output caps):

- `orca agent list --json` and `orca worktree ps --json` are run in parallel and merged, so sessions in the same bot or workspace keep distinct titles.
- `orca agent read --json --limit 100` returns structured messages; tool calls are dropped.
- Remote servers use `--environment <paired server>`. `orca environment list` gives the paired servers.
- The CLI returns at most the newest 100 entries and has no paging, so older messages are handled by the panel's **Paste** mode.

## Following the active session

With `workspace:read` and `agent:read`, the worker reads the focused workspace through Orca's Host API (`workspace.readContext`, `workspace.list`, `agents.list`) and subscribes to `workspace.changed` / `agent.status.changed`. The workspace's `hostId` (`local` or `runtime:<id>`) is mapped to a paired server, so the right machine is queried first.

Speed comes from:

- one coalesced `share.syncActive` request instead of several round-trips
- an in-memory stale-while-revalidate cache for environments, sessions and transcripts, with in-flight de-duplication
- fetching the session list and transcript in parallel when the session is already known
- `whenHidden: "keep"`, so the panel stays alive when the sidebar is closed

## Export

The panel renders the PNG and sends it to the worker (in 48,000-character chunks, because Orca limits a single panel-to-worker message to 64 KiB).

- **Copy**: Linux `wl-copy` / `xclip`, macOS `osascript`, Windows PowerShell. If no clipboard tool is available, the PNG is saved to `~/Downloads` instead.
- **Save As…**: Orca's `files.saveAs` host dialog.

## Development

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
```

Tests cover the Markdown parser, clipboard dispatch, CLI argument safety, session matching/naming, and the sync/cache logic.
