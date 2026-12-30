# Chat Inspector for Antigravity

A zero-dependency, strictly read-only **Google Antigravity** UI plugin that renders live telemetry and under-the-hood `.system_generated` conversation logs in the auxiliary side pane for the currently open chat.

Because the plugin bundles only a local UI sidecar (no skills, rules, or MCP tools), it adds **zero tokens** to your agent's context window.

## Features

- **Live Side-Pane Tab Title** — Dynamically displays current context size and latest cache hit rate right on the tab (e.g. `Inspector · 95k · 98%`).
- **Four-Tab Side-Pane Dashboard** — Syncs automatically with Antigravity's light and dark themes:
  - **Overview**: KPI cards (Current/Peak Context, Latest & Overall Cache Hit Rate, Cumulative Token Split, Steps & Health), a shared **Per-Model Filter** (multi-select with 1-click isolate across Overview & Steps), an **Exact Token Breakdown** table (comma-formatted Cached / New / Output / Total counts with `%` share, Main vs. Combined toggle, per-model exact counts + `%` of Cached/New/Out/Total, model-agnostic **USD Rate Card & Cost/Cache-Savings Estimator** saved in `localStorage` with graceful partial-model handling and optional fallback rates, and Copy), an interactive zoomable **Context Growth & Compactions** timeline chart (`Steps | Time` axis toggle, range presets, wheel zoom, drag-to-pan, minimap scrubber, and clickable series legend filters), plus **Compactions, Undo/Rewinds & Context Events** (with a header **Show undone** toggle).
  - **Steps**: Filterable timeline of every internal step (`USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`, `CHECKPOINT`, `SYSTEM_MESSAGE`, `ERROR_MESSAGE`), search box, newest/oldest sort, and expandable step detail drawers with exact token counts, tool arguments, thinking excerpts, and **Raw JSON** toggle + Copy.
  - **Tools**: Ranked tool call counts, error badges, and failed tool invocations with non-zero exit codes and click-to-inspect.
  - **Subagents**: Automatically discovers subagents spawned by the active conversation, rolls up combined main + subagent token totals, and provides one-click navigation into any subagent conversation.
- **On-Demand Full Transcript Loading** — Automatically fetches untruncated payloads from `transcript_full.jsonl` via `GET /api/step` when you open a compaction summary or any step truncated in the compact `transcript.jsonl`.
- **Built-in Markdown Formatting** — Renders compaction summaries, model responses, thinking excerpts, prompts, and system messages with a zero-dependency XSS-safe Markdown formatter, complete with **Markdown / Plain**, **Full height**, and **Copy** controls.

## Installation

Clone this repository directly into your global Antigravity plugins folder under `chat-inspector`:

### macOS / Linux
```bash
git clone https://github.com/uvec3/antigravity-chat-inspector.git ~/.gemini/config/plugins/chat-inspector
```

### Windows (PowerShell)
```powershell
git clone https://github.com/uvec3/antigravity-chat-inspector.git "$env:USERPROFILE\.gemini\config\plugins\chat-inspector"
```

### Enabling & Opening

1. Open **Plugins → Installed → Chat Inspector** in Antigravity and make sure it is enabled (refresh or restart Antigravity once if the newly cloned directory hasn't appeared yet).
2. In any conversation, open **Chat Inspector** from the side pane's **`+` (Add Tab)** menu.
3. **Tip**: Right-click the **Chat Inspector** tab header and select **Pin Tab** to keep it pinned in the side pane, then toggle the side pane anytime with `Ctrl + Shift + B` (`Cmd + Shift + B` on macOS).

## Architecture & Security

```text
chat-inspector/
├── plugin.json                     # Antigravity plugin manifest
├── assets/logo.svg                 # Light/dark plugin icon
└── sidecars/chat_inspector/
    ├── sidecar.json                # Node.js sidecar & AUX_PANE entrypoint
    ├── main.mjs                    # Read-only HTTP server (GET /api/inspect, GET /api/step)
    ├── parser.mjs                  # Pure JSONL transcript & subagent telemetry parser
    ├── index.html                  # Tabbed side-pane UI shell
    ├── styles.css                  # Host-theme-synced CSS (--ci-* scoped variables)
    └── app.js                      # Live polling, SVG chart, Markdown renderer & drawers
```

- **Strictly read-only**: Exposes only `GET` routes and never modifies `.system_generated` logs, transcripts, or Antigravity config files (`allows_user_interactions: false`).
- **Path-contained**: Validates conversation IDs and enforces `realpath` containment strictly inside Antigravity's `brain/` directory.
- **Lightweight polling**: Caches parsed transcripts by `(mtime, size, ino)` with ETag `unchanged` short-circuiting (1.5s visible / 15s hidden).
- **Zero runtime dependencies**: Uses only Node.js built-ins and Antigravity's bundled `sidecar_sdk`.

## License

[MIT](./LICENSE) © 2026 uvec3
