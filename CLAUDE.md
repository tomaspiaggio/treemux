# CLAUDE.md

Shared guidance for coding agents working in this repository. Codex discovers it through `AGENTS.md`.

## Workflow preferences

- **Creating a PR**: when the user says "create a PR", write a nice description (Summary + Test plan), push the branch, and just reply with the PR URL so they can click it. No extra commentary.

## Commands

```bash
bun install              # install (runs a postinstall that chmod+x's node-pty's spawn-helper)
bun run dev              # run the TUI
bun run typecheck        # tsc --noEmit (strict mode + noUnusedLocals/Parameters)
bun test                 # regression tests (incl. bench/ — PTY end-to-end tests)
bun test bench           # just the PTY bench: drives the real TUI in a pseudo-terminal
bun run test:codex       # local Codex CLI + MCP + embedded-terminal smoke test; no model calls

# Subcommands (handled before the TUI boots, by src/cli.ts):
bun run dev project add --name <name> --repo <path> [--command claude|codex|opencode|custom] [--custom-command "cmd"] [--setup "cmd"...]
bun run dev project list
bun run dev project remove <id>
bun run dev worktree add --branch <b> [--project <name>] [--display-name ..] [--base ..] [--pr N] [--command ..] [--no-setup] [--json]
bun run dev worktree list [--project <name>] [--json]
```

The TUI only starts with no arguments, a real TTY, and outside a treemux worktree (`TREEMUX_WORKTREE_ID` unset) — a nested instance would take over the outer instance's PTY locks and kill its sessions. Unknown args print usage and exit 2. Agents create worktrees through the `create_worktree` MCP tool (handled in `app.ts`, never moves focus) or `worktree add`; both go through `WorktreeService.add`, which checks out existing branches (local, or remote-only with `--track`) and returns the existing worktree if treemux already has one for the branch. The TUI polls a DB fingerprint every 1.5s and refreshes when worktrees/projects change from outside.

Worktrees an agent creates (MCP, or `worktree add` from inside a treemux worktree) get `parentId` = the caller's root (one level deep). `applyView`'s `nest()` groups children under their parent, collapsed unless the parent is in `expanded` (Tab/→/← in the sidebar). `WorktreeService.archive/remove/restore` cascade to children. Ctrl+P opens the session panel (root + children via `sessionMembers`): PR number, live state/title from `gh pr view`, Enter opens the PR, `y` copies the worktree path, `d` removes a stale PR locally after a confirm (`pr_dismissed_<id>` setting; the gh poll ignores that number, a new `report_pr` for it un-dismisses). Worktrees whose PR was removed drop out of the panel (`panelMembers`); with nothing left, Ctrl+P goes to the agent.

Run typecheck and the regression tests before opening a PR. For Codex integration changes, also run `test:codex` with Codex CLI installed on PATH.

The app stores all state under `~/.treemux/`:
- `~/.treemux/treemux.db` — SQLite (projects, worktrees, app_settings)
- `~/.treemux/worktrees/<project>/<branch>/` — actual git worktrees

When debugging in a non-TTY context, `process.stdin.setRawMode` is guarded (the app will still start, just won't capture keys).

## PTY test bench

`bench/harness.ts` runs the real TUI inside a PTY with an isolated `HOME`/DB and stub `claude`/`codex`/`gh` on PATH, then reads the screen and cursor back through `@xterm/headless`. Use `withBench`/`launch`, `makeSandbox`, `makeRepo`, `cli` (pre-register projects), `Keys`, and `Bench` (`waitFor`, `settle`, `frame`, `find`, `cursor`, `dump`). `waitFor` only matches complete frames (DEC 2026). For UI bugs, write a failing bench test first. Ad-hoc scripts must `process.exit(0)` at the end (PTY poll timers keep the process alive). `bun bench/explore.ts <keys...>` prints a screen for quick poking.

## Architecture

treemux is a Bun-only TUI that manages git worktrees, each with its own embedded PTY (Claude Code by default). The right panel shows the active worktree's terminal; the left sidebar lists worktrees grouped by project.

### Rendering: raw ANSI, NOT Ink

**The TUI does NOT use Ink, despite Ink being in `dependencies` and there being component files in `src/components/`.** Those `.tsx` files are dead code from a previous iteration. The current renderer is `src/renderer.ts`: a pure function `paintFrame(opts) -> string` that emits cursor-positioned ANSI escape sequences for the whole screen, and `src/app.ts` writes the result to stdout on a `setInterval(33ms)` paint loop.

Why custom ANSI instead of Ink: Ink's `logUpdate` owns stdout via erase+redraw, which is incompatible with running a child PTY whose output also needs to flow to stdout. The custom renderer reads from each PTY's `@xterm/headless` virtual buffer cell-by-cell and writes the result into a designated region of the screen.

Implications when editing rendering code:
- Width/height come from `process.stdout.columns / rows`. `termCols()` accounts for sidebar visibility.
- The paint loop is **dirty-flag-gated**: `paint()` returns early unless `dirty === true` or there's new PTY data. Anything that changes visible state must call `markDirty()`.
- Mouse reporting (`\x1b[?1000h` + SGR `?1006h`) is **always on**, including terminal focus. Without it the host turns the wheel into arrow keys in alt-screen, which are byte-identical to real arrow presses — every heuristic for telling them apart either ate held arrows or leaked scrolls into the agent's prompt history. Don't reintroduce wheel-as-arrows detection. Native text selection is Shift+drag (Ghostty and most terminals) or Option+drag (iTerm2). Wheel over the panel scrolls treemux's scrollback; clicks/wheel are forwarded to the child only if it enabled mouse tracking itself (`terminal.modes.mouseTrackingMode`); alt-screen children without mouse get arrow emulation. Arrows always go straight to the agent. Shift+↑/↓ and Shift+PageUp/PageDown also scroll the panel.
- `?1002h` (button-motion tracking) is intentionally NOT used — it breaks native selection. We get away with click-only + wheel-only reporting.
- Bracketed-paste mode (`?2004h`) is enabled. For treemux's own inputs, `onInput` strips the markers; pastes into the agent keep them only if the agent enabled bracketed paste.
- Outside terminal focus, `onInput` splits a read into individual keys (`splitKeys`) — fast typing delivers `"path\r"` or `"jj"` in one chunk. Terminal focus forwards raw chunks.
- Each frame is wrapped in DEC 2026 synchronized output (`SYNC_BEGIN`/`SYNC_END`) so hosts never show a half-painted frame. `paintModal` returns the caret position — never recompute modal geometry elsewhere.

### PTY plumbing has a Bun-specific workaround

`src/services/PtyService.ts` does NOT use the `node-pty` high-level API. Bun's `tty.ReadStream` destroys the PTY master file descriptor almost immediately, sending SIGHUP to the child. Instead:

1. Call the native fork directly via `require("node-pty/lib/utils.js").loadNativeModule("pty").module.fork(...)`. This returns `{ fd, pid }`.
2. Read from `fd` with `fs.readSync` in a `setInterval(16ms)` poll loop, feeding bytes into a `StringDecoder` (preserves UTF-8 across read boundaries) and then into the worktree's `@xterm/headless` Terminal.
3. Write to the PTY with `fs.writeSync(fd, data)`.
4. Resize via the native `pty.resize(fd, cols, rows)`.

If you find yourself wanting to "just use `pty.onData(...)`", don't — that goes through the broken `tty.ReadStream`.

### Effect-ts service layout

Composed in `src/index.ts`. Layers:

```
DatabaseService (bun:sqlite, creates projects/worktrees/app_settings tables on boot)
   └── ConfigService (load/save/update the full TreemuxConfig via DB)
         ├── ProjectService.{add,update,remove,list,get}
         └── WorktreeService.{create,remove,archive,restore,rename,list,listArchived,checkMerged}
GitService (Bun.spawn wrappers; removeWorktree does rm -rf + git worktree prune, intentionally bypassing `git worktree remove` because it can hang)
PtyService (the workaround above)
SetupService (runs project setup scripts via Bun.spawn after worktree creation)
```

Errors are tagged via `Data.TaggedError` in `src/models/Errors.ts` and threaded through Effect types.

### App state lives in closures

`src/app.ts`'s `bootstrap()` function holds *all* mutable state as `let`-bindings inside its scope — there is no React, no Redux. Handlers capture them via closure. State buckets to know about:

- **Focus** (`"sidebar" | "terminal" | "modal"`) — drives both input routing and mouse-reporting toggling.
- **`viewMode`** (`"active" | "archived"`) — toggled with `a`; archived view is a separate restore/permanent-delete zone.
- **`worktrees`** — points to either `activeWorktrees` or `archivedWorktrees` depending on `viewMode`. `applyView()` keeps it in sync.
- **`inlineEdit`** — non-null when renaming a worktree in-place from the sidebar.
- **`scrollOffsets: Map<worktreeId, number>`** — per-PTY scroll-back offset (Shift+↑/↓ or wheel).
- **`prNumbers: Map<worktreeId, number | null>`** — async PR detection via `gh pr list`. 30s cache for null, 5min for found, with a 30s background interval.
- **`setupRunning: Set<worktreeId>`** — drives the spinner in the sidebar marker position.
- **`sidebarHidden`** — full-screen terminal mode; toggled by `Ctrl+B`, also auto-set whenever a worktree is opened via `openWorktree()`.

### Single source of truth for "open a worktree"

Every entry point that means "user wants to focus this worktree's terminal" — `Enter`, mouse click, `1`–`9`, `F1`–`F9`, post-create, session restore — calls `openWorktree(wtId)`. That helper persists `last_active_worktree_id`, hides the sidebar, spawns the PTY (or reuses), resizes it, and sets `focus = "terminal"`. Don't duplicate this logic in new handlers; route through `openWorktree`.

### Destructive operations are optimistic

`handlePermanentDelete` mutates `activeWorktrees` + `archivedWorktrees` immediately and shows a "Deleted X" toast, then runs `worktreeSvc.remove(id)` in the background. On failure, the entry is spliced back into its original index and an error modal explains why. If you add another destructive operation, follow this pattern — `git worktree` commands have historically been the slowest/hangiest part of the pipeline.

### Agent session resume

When `defaultCommand === "claude"`, `PtyService.spawn` checks `getSetting("session_started_<wtId>")`. First spawn omits `--continue`; every subsequent spawn appends it, so reopening a worktree picks up the previous Claude conversation in that directory.

Codex uses the same marker with `resume --last`, scoped to the worktree cwd. `src/utils/codex.ts` builds the launch arguments, including per-launch MCP configuration and treemux developer instructions. Both fresh and resumed sessions always use `--dangerously-bypass-approvals-and-sandbox`. Codex runs without the shared daemon, so its MCP environment and lifecycle belong to this PTY. Never reintroduce `--full-auto` (unsupported by the tested Codex CLI 0.163.0) or global treemux instructions in Codex's `AGENTS.md`.

### Things that look like bugs but are deliberate

- `process.stdout.write(MOUSE_OFF + ...)` in cleanup only runs if `mouseModeEnabled` is true — mouse mode is enabled on the first paint, so it might never have been enabled.
- Ctrl+C in terminal focus goes to the agent; only in the sidebar does it open the quit confirm. F1–F9 are ignored while a modal or inline rename is open.
- The `Ctrl+B` handler in **terminal focus** restores a hidden sidebar AND moves focus there. In **sidebar focus** it hides the sidebar and moves focus to terminal. That asymmetry is intentional — one key handles both directions of the toggle.
- The Ink/React deps in `package.json` are residual. Don't add new components in `src/components/` — extend `renderer.ts` instead.
