import { Effect } from "effect"
import * as path from "node:path"
import * as fs from "node:fs"
import { homedir } from "node:os"
import { ProjectService } from "./services/ProjectService.js"
import { WorktreeService } from "./services/WorktreeService.js"
import { PtyService } from "./services/PtyService.js"
import { SetupService } from "./services/SetupService.js"
import { DatabaseService } from "./services/DatabaseService.js"
import { McpService } from "./services/McpService.js"
import type { McpEvent, WorktreeContext, AgentStatus, CreateWorktreeRequest, CreateWorktreeResult } from "./mcp/tools.js"
import { settingKeys, isCommandType } from "./utils/settings.js"
import { buildCreatePrPrompt } from "./mcp/tools.js"
import { buildCodexArgs } from "./utils/codex.js"
import type { ReportedPr } from "./renderer.js"
import {
  ensureClaudeMcpRegistered,
  ensureCodexConfigured,
  ensureOpencodeConfigured,
  buildAppendSystemPrompt,
} from "./mcp/install.js"
import { generateBranchName } from "./utils/names.js"
import { detectEditors, openEditor, type EditorOption } from "./utils/editors.js"
import { processStartedAt, sampleMemory, type ClosedSession, type WorktreeRoots } from "./utils/memory.js"
import type { Project, CommandType } from "./models/Config.js"
import { WorktreeEntry } from "./models/Config.js"
import { suggestSetup } from "./utils/setupSuggest.js"
import {
  paintFrame,
  ALT_SCREEN_ON,
  ALT_SCREEN_OFF,
  SHOW_CURSOR,
  SGR_RESET,
  MOUSE_ON,
  MOUSE_OFF,
  BPASTE_ON,
  BPASTE_OFF,
  SIDEBAR_WIDTH,
  sidebarRowToIndex,
  scrollOffsetOf,
  type ModalState,
} from "./renderer.js"

export const startApp = Effect.gen(function* () {
  const projectSvc = yield* ProjectService
  const worktreeSvc = yield* WorktreeService
  const ptySvc = yield* PtyService
  const setupSvc = yield* SetupService
  const dbSvc = yield* DatabaseService
  const mcpSvc = yield* McpService

  yield* Effect.tryPromise({
    try: () => bootstrap(projectSvc, worktreeSvc, ptySvc, setupSvc, dbSvc, mcpSvc),
    catch: (e) => new Error(`Failed to start: ${e}`),
  })

  yield* Effect.never
})

type Svc<T> = T extends import("effect").Context.Tag<any, infer S> ? S : never
type ProjSvc = Svc<typeof ProjectService>
type WtSvc = Svc<typeof WorktreeService>
type PtySvc = Svc<typeof PtyService>
type SetSvc = Svc<typeof SetupService>
type DbSvc = Svc<typeof DatabaseService>
type McpSvc = Svc<typeof McpService>

async function bootstrap(
  projectSvc: ProjSvc,
  worktreeSvc: WtSvc,
  ptySvc: PtySvc,
  setupSvc: SetSvc,
  dbSvc: DbSvc,
  mcpSvc: McpSvc,
) {
  const SETTING_LAST_ACTIVE = "last_active_worktree_id"

  const expandTilde = (input: string): string =>
    input === "~" ? homedir() : input.startsWith("~/") ? path.join(homedir(), input.slice(2)) : input

  // Filesystem tab-completion: completes the common prefix of matching
  // entries in the indicated directory. Appends "/" when the unique match
  // is a directory so users can keep tabbing deeper.
  const completePath = (input: string): { value: string; candidates: string[] } => {
    const none = { value: input, candidates: [] as string[] }
    if (!input) return none
    // Bare "~" completes to the home directory itself.
    if (input === "~") return { value: "~/", candidates: [] }
    const lookup = expandTilde(input)
    const endsWithSlash = lookup.endsWith("/")
    const dir = endsWithSlash ? lookup : path.dirname(lookup)
    const prefix = endsWithSlash ? "" : path.basename(lookup)
    const head = endsWithSlash ? input : input.slice(0, input.length - prefix.length)
    try {
      // Hide dotfiles unless the user started typing one.
      const entries = fs.readdirSync(dir)
        .filter(e => e.startsWith(prefix) && (prefix.startsWith(".") || !e.startsWith(".")))
        .sort()
      if (entries.length === 0) return none
      let common = entries[0]!
      for (const e of entries.slice(1)) {
        let i = 0
        while (i < common.length && i < e.length && common[i] === e[i]) i++
        common = common.slice(0, i)
      }
      let completed = head + common
      if (entries.length === 1) {
        try {
          if (fs.statSync(path.join(dir, entries[0]!)).isDirectory() && !completed.endsWith("/")) {
            completed += "/"
          }
        } catch {}
      }
      const isDir = (e: string) => {
        try { return fs.statSync(path.join(dir, e)).isDirectory() } catch { return false }
      }
      const candidates = entries.length > 1 ? entries.map(e => isDir(e) ? e + "/" : e) : []
      return { value: completed, candidates }
    } catch {
      return none
    }
  }

  // Strip control characters so pasted text doesn't smuggle in escapes.
  const filterPrintable = (s: string): string => s.replace(/[\x00-\x1f\x7f]/g, "")

  const getSetting = (key: string): string | null => {
    const row = dbSvc.db.query("SELECT value FROM app_settings WHERE key = ?").get(key) as { value: string } | null
    return row?.value ?? null
  }

  const setSetting = (key: string, value: string) => {
    dbSvc.db.query("INSERT INTO app_settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value)
  }

  const acquireLock = (worktreeId: string, ptyPid: number) => {
    dbSvc.db.query(
      "INSERT INTO worktree_locks(worktree_id, pid, pty_pid) VALUES(?, ?, ?) ON CONFLICT(worktree_id) DO UPDATE SET pid = excluded.pid, pty_pid = excluded.pty_pid, locked_at = datetime('now')"
    ).run(worktreeId, process.pid, ptyPid)
  }

  const releaseLock = (worktreeId: string) => {
    dbSvc.db.query("DELETE FROM worktree_locks WHERE worktree_id = ? AND pid = ?").run(worktreeId, process.pid)
  }

  const releaseAllLocks = () => {
    dbSvc.db.query("DELETE FROM worktree_locks WHERE pid = ?").run(process.pid)
  }

  const getLock = (worktreeId: string): { pid: number; pty_pid: number } | null => {
    return dbSvc.db.query("SELECT pid, pty_pid FROM worktree_locks WHERE worktree_id = ?").get(worktreeId) as { pid: number; pty_pid: number } | null
  }

  const isProcessAlive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true } catch { return false }
  }

  const killProcess = (pid: number) => {
    try { process.kill(pid, "SIGTERM") } catch {}
  }
  // TREEMUX_DEBUG_KEYS=/path/to/log records every raw input chunk.
  const DEBUG_KEYS = process.env.TREEMUX_DEBUG_KEYS
  let focus: "sidebar" | "terminal" | "modal" = "sidebar"
  // Where focus returns when a modal is dismissed (Esc / error ack).
  let focusBeforeModal: "sidebar" | "terminal" = "sidebar"
  const enterModal = () => {
    if (focus !== "modal") focusBeforeModal = focus
    focus = "modal"
  }
  const restoreFocus = () => {
    focus = focusBeforeModal === "terminal" && activeHandle() ? "terminal" : "sidebar"
  }
  let selectedIndex = 0
  let activeWorktreeId: string | null = null
  let modal: ModalState = { type: "none" }
  let projects: Project[] = []
  let activeWorktrees: WorktreeEntry[] = []
  let archivedWorktrees: WorktreeEntry[] = []
  // What the sidebar shows: the current view's list, with children grouped
  // under their parent and hidden unless the parent is expanded.
  let worktrees: WorktreeEntry[] = []
  // Parent id -> child ids for the current view (only parents that have any).
  let childrenOf = new Map<string, string[]>()
  // Parents whose children are shown. In-memory only: collapsed on restart.
  const expanded = new Set<string>()
  let viewMode: "active" | "archived" = "active"
  let availableEditors: EditorOption[] = []
  let running = true
  let dirty = true
  let inlineEdit: { worktreeId: string; value: string } | null = null
  let lastSidebarClick: { id: string; time: number } | null = null
  let pendingClickOpen: ReturnType<typeof setTimeout> | null = null
  const DOUBLE_CLICK_MS = 300
  let sidebarHidden = false
  let ptyPasting = false
  // PR detection (via `gh pr list`). null = checked, no PR; undefined = not checked yet.
  const prNumbers = new Map<string, number | null>()
  const prFetchedAt = new Map<string, number>()
  // Found PRs are stable, but null-results (no PR yet) need to recheck often
  // so newly created PRs show up quickly.
  const PR_CACHE_FOUND_MS = 5 * 60 * 1000
  const PR_CACHE_NULL_MS = 30 * 1000
  let ghAvailable: boolean | null = null
  // MCP-driven per-worktree state (agent reports these via the treemux MCP
  // server). All persisted in app_settings so they survive a restart.
  const reportedPr = new Map<string, ReportedPr>()      // authoritative PR, wins over gh poll
  const attention = new Map<string, { summary: string; at: number }>() // unread / needs-you — drives the sidebar orb
  const notifications = new Map<string, { message: string; level: string; at: number }>()
  // Raw agent status, persisted across restarts. Two states are rendered:
  // "error" (red worktree name) and "done" (the whole row goes dark gray —
  // "ready to archive, safe to delete"). "working"/"waiting" render as normal.
  // The "come here" nudge is the separate attention orb above.
  const agentStatus = new Map<string, AgentStatus>()
  const mcpPrKey = settingKeys.mcpPr
  // PR the user dismissed from the Ctrl+P panel (stale / wrong PR). The gh
  // poll ignores that number; a new report_pr for it un-dismisses.
  const dismissedPr = new Map<string, number>()
  // Live PR details for the Ctrl+P panel, fetched when it opens.
  type PrDetails = { state: string; isDraft: boolean; title: string; at: number }
  const prDetails = new Map<number, PrDetails>()
  const PR_DETAILS_TTL_MS = 60 * 1000
  const mcpAttentionKey = (id: string) => `mcp_attention_${id}`
  const mcpNotifyKey = (id: string) => `mcp_notify_${id}`
  const mcpStatusKey = (id: string) => `mcp_status_${id}`
  // Setup script status per worktree. "running" while scripts execute,
  // dropped from the map when finished.
  const setupRunning = new Set<string>()
  // Worktrees whose git fetch + worktree add is still in flight. These are
  // optimistic placeholders shown in the sidebar with a "cloning" spinner so a
  // slow fetch on a big repo (lots of images/videos) gives immediate feedback.
  const cloning = new Set<string>()
  let cloningWorktrees: WorktreeEntry[] = []
  // Memory per worktree (bytes), sampled every couple of seconds.
  let memoryByWorktree: Map<string, number> = new Map()
  let memorySubprocByWorktree: Map<string, number> = new Map()
  let memorySelf = 0
  let memoryTotal = 0
  // Every PTY session we've ever started, per worktree. Sessions stay in here
  // after their leader is killed: closing a terminal doesn't stop the dev
  // servers and watchers it left behind (they get reparented to launchd but
  // keep the sid), and those still cost the user memory. See utils/memory.ts.
  const ptySessions = new Map<string, ClosedSession[]>()
  const rememberPtySession = (worktreeId: string, pid: number) => {
    const seen = ptySessions.get(worktreeId) ?? []
    if (!seen.some((s) => s.sid === pid)) {
      seen.push({ sid: pid, startedAt: processStartedAt(pid) })
      ptySessions.set(worktreeId, seen)
    }
  }

  const describeError = (err: unknown): string => {
    const e = err as { message?: string; stderr?: string }
    const stderr = e?.stderr?.trim()
    return [e?.message ?? String(err), stderr].filter(Boolean).join("\n\n")
  }

  const showErrorModal = (title: string, message: string) => {
    enterModal()
    modal = { type: "error", title, message }
    markDirty()
  }

  // Brief status message shown in the detail bar; auto-clears after 2s.
  let toastMessage: string | null = null
  let toastUntil = 0
  const showToast = (msg: string, durationMs = 2000) => {
    toastMessage = msg
    toastUntil = Date.now() + durationMs
    markDirty()
    setTimeout(() => {
      if (Date.now() >= toastUntil) {
        toastMessage = null
        markDirty()
      }
    }, durationMs + 50)
  }

  // OSC 52: universal terminal clipboard escape. Works in iTerm2,
  // Terminal.app, kitty, alacritty, wezterm — no external command needed.
  const copyToClipboard = (text: string) => {
    const b64 = Buffer.from(text, "utf-8").toString("base64")
    process.stdout.write(`\x1b]52;c;${b64}\x07`)
  }

  const markDirty = () => { dirty = true }

  const cols = () => process.stdout.columns || 80
  const rows = () => process.stdout.rows || 24
  const termCols = () => sidebarHidden ? cols() : cols() - SIDEBAR_WIDTH - 1
  const termRows = () => rows() - 2

  // A worktree is "awake" when it has a running PTY; "asleep" otherwise.
  const isAwake = (w: WorktreeEntry) => !!ptySvc.get(w.id)

  // Stable sort: awake worktrees first, asleep last, preserving relative order
  // within each group so the list doesn't shuffle arbitrarily.
  const sortByAwake = (list: WorktreeEntry[]): WorktreeEntry[] =>
    list
      .map((w, i) => ({ w, i }))
      .sort((a, b) => (isAwake(b.w) ? 1 : 0) - (isAwake(a.w) ? 1 : 0) || a.i - b.i)
      .map(x => x.w)

  // Persist the current active order so the sidebar looks the same after a
  // restart (the awake-float snapshot is saved, not recomputed from scratch).
  // Fire-and-forget: ordering is cosmetic, never block the UI on it.
  const persistOrder = () => {
    Effect.runPromise(
      worktreeSvc
        .reorder(activeWorktrees.map(w => w.id))
        .pipe(Effect.catchAll(() => Effect.void)),
    )
  }

  // Group children under their parents. A child whose parent isn't in this
  // list (archived on its own, or parent gone) is shown as a top-level row.
  const nest = (list: WorktreeEntry[]): WorktreeEntry[] => {
    const ids = new Set(list.map(w => w.id))
    const isChild = (w: WorktreeEntry) => !!w.parentId && w.parentId !== w.id && ids.has(w.parentId)
    childrenOf = new Map()
    for (const w of list) {
      if (!isChild(w)) continue
      const kids = childrenOf.get(w.parentId!) ?? []
      kids.push(w.id)
      childrenOf.set(w.parentId!, kids)
    }
    const byId = new Map(list.map(w => [w.id, w]))
    const out: WorktreeEntry[] = []
    for (const w of list) {
      if (isChild(w)) continue
      out.push(w)
      if (expanded.has(w.id)) for (const id of childrenOf.get(w.id) ?? []) out.push(byId.get(id)!)
    }
    return out
  }

  const applyView = () => {
    // Keep the highlighted worktree highlighted across a re-sort.
    const prev = worktrees[selectedIndex]
    if (viewMode === "active") {
      activeWorktrees = sortByAwake(activeWorktrees)
      persistOrder()
      // In-flight clone placeholders sit on top until the real entry lands.
      const nested = nest(activeWorktrees)
      worktrees = cloningWorktrees.length > 0 ? [...cloningWorktrees, ...nested] : nested
    } else {
      worktrees = nest(archivedWorktrees)
    }
    let idx = prev ? worktrees.findIndex(w => w.id === prev.id) : -1
    // Selected child got folded away: land on its parent.
    if (idx < 0 && prev?.parentId) idx = worktrees.findIndex(w => w.id === prev.parentId)
    if (idx >= 0) selectedIndex = idx
    selectedIndex = Math.min(selectedIndex, Math.max(0, worktrees.length - 1))
  }

  // Tab / → / ← in the sidebar. `want` undefined toggles. On a child,
  // collapsing folds its parent and moves the selection there.
  const setExpanded = (want?: boolean) => {
    const wt = worktrees[selectedIndex]
    if (!wt) return
    const parentId = childrenOf.has(wt.id) ? wt.id
      : wt.parentId && childrenOf.has(wt.parentId) ? wt.parentId : null
    if (!parentId) return
    const open = want ?? !expanded.has(parentId)
    if (open) {
      if (parentId !== wt.id) return
      expanded.add(parentId)
    } else {
      expanded.delete(parentId)
    }
    applyView()
    if (!open) selectedIndex = Math.max(0, worktrees.findIndex(w => w.id === parentId))
    markDirty()
  }

  const childrenIds = (id: string): string[] =>
    [...activeWorktrees, ...archivedWorktrees].filter(w => w.parentId === id && w.id !== id).map(w => w.id)

  const refresh = async () => {
    projects = [...await Effect.runPromise(projectSvc.list())]
    activeWorktrees = [...await Effect.runPromise(worktreeSvc.list())]
    archivedWorktrees = [...await Effect.runPromise(worktreeSvc.listArchived())]
    applyView()
    // Kick off PR checks in the background; don't block UI.
    fetchAllPRs()
  }

  const checkGhAvailable = async (): Promise<boolean> => {
    if (ghAvailable !== null) return ghAvailable
    try {
      const proc = Bun.spawn(["which", "gh"], { stdout: "ignore", stderr: "ignore" })
      ghAvailable = (await proc.exited) === 0
    } catch {
      ghAvailable = false
    }
    return ghAvailable
  }

  // gh can hang (network, auth prompt, rate limiting). One call per worktree
  // at a time, killed after GH_TIMEOUT_MS, so refreshes and the 30s poll can't
  // pile up processes behind a stuck one.
  const GH_TIMEOUT_MS = 15_000
  const prInFlight = new Set<string>()

  const fetchPR = async (wt: WorktreeEntry) => {
    // Clone placeholders have no directory yet.
    if (!wt.path || cloning.has(wt.id)) return
    if (prInFlight.has(wt.id)) return
    if (!(await checkGhAvailable())) return
    const now = Date.now()
    const last = prFetchedAt.get(wt.id) ?? 0
    const cached = prNumbers.get(wt.id)
    const ttl =
      cached === undefined ? 0 :
      cached === null ? PR_CACHE_NULL_MS :
      PR_CACHE_FOUND_MS
    if (now - last < ttl) return
    if (prInFlight.has(wt.id)) return
    prInFlight.add(wt.id)
    prFetchedAt.set(wt.id, now)
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const proc = Bun.spawn(
        ["gh", "pr", "list", "--head", wt.branchName, "--json", "number", "--limit", "1", "--state", "all"],
        {
          cwd: wt.path,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
        },
      )
      // Race rather than await EOF: children of a killed gh can hold the pipe.
      const timedOut = new Promise<null>((resolve) => {
        timer = setTimeout(() => { proc.kill("SIGKILL"); resolve(null) }, GH_TIMEOUT_MS)
      })
      const result = await Promise.race([
        Promise.all([new Response(proc.stdout).text(), proc.exited]),
        timedOut,
      ])
      if (!result) return // leave the cache as-is; the next poll retries
      const [stdout, exit] = result
      if (exit !== 0) {
        // Not a github repo, gh not authed, or branch has no PR — record null.
        if (prNumbers.get(wt.id) !== null) {
          prNumbers.set(wt.id, null)
          markDirty()
        }
        return
      }
      const arr = JSON.parse(stdout) as { number: number }[]
      const found = arr[0]?.number ?? null
      const num = found !== null && dismissedPr.get(wt.id) === found ? null : found
      if (prNumbers.get(wt.id) !== num) {
        prNumbers.set(wt.id, num)
        markDirty()
      }
    } catch {
      /* ignore */
    } finally {
      if (timer) clearTimeout(timer)
      prInFlight.delete(wt.id)
    }
  }

  const fetchAllPRs = () => {
    for (const wt of worktrees) {
      // The agent's reported PR is authoritative; don't let the gh poll
      // override it.
      if (wt.status === "active" && !reportedPr.has(wt.id)) void fetchPR(wt)
    }
  }

  // --- MCP bridge (agent <-> treemux) ---

  const findWorktree = (id: string): WorktreeEntry | undefined =>
    activeWorktrees.find(w => w.id === id) ?? archivedWorktrees.find(w => w.id === id)

  const desktopNotify = (title: string, message: string) => {
    if (process.platform !== "darwin") return
    const esc = (s: string) => s.replace(/["\\]/g, "\\$&")
    try {
      Bun.spawn(
        ["osascript", "-e", `display notification "${esc(message)}" with title "${esc(title)}"`],
        { stdout: "ignore", stderr: "ignore" },
      )
    } catch { /* ignore */ }
  }

  const bellAndNotify = (wtId: string, summary: string) => {
    // Terminal bell flags the host tab. Desktop notification only if the user
    // isn't already looking at this worktree's terminal.
    process.stdout.write("\x07")
    const lookingAtIt = activeWorktreeId === wtId && focus === "terminal"
    if (!lookingAtIt) {
      const wt = findWorktree(wtId)
      desktopNotify(`treemux: ${wt?.displayName ?? "worktree"}`, summary)
    }
  }

  const handleMcpEvent = (e: McpEvent) => {
    switch (e.kind) {
      case "report_pr": {
        reportedPr.set(e.worktreeId, { number: e.number, state: e.state })
        if (dismissedPr.get(e.worktreeId) === e.number) {
          dismissedPr.delete(e.worktreeId)
          dbSvc.db.query("DELETE FROM app_settings WHERE key = ?").run(settingKeys.dismissedPr(e.worktreeId))
        }
        setSetting(mcpPrKey(e.worktreeId), JSON.stringify({ number: e.number, url: e.url, state: e.state }))
        markDirty()
        break
      }
      case "report_branch": {
        void Effect.runPromise(
          worktreeSvc.renameBranch(e.worktreeId, e.name, e.displayName).pipe(Effect.catchAll(() => Effect.void)),
        ).then(() => refresh()).then(markDirty)
        break
      }
      case "needs_attention": {
        const rec = { summary: e.summary, at: Date.now() }
        attention.set(e.worktreeId, rec)
        setSetting(mcpAttentionKey(e.worktreeId), JSON.stringify(rec))
        bellAndNotify(e.worktreeId, e.summary)
        markDirty()
        break
      }
      case "notify": {
        const rec = { message: e.message, level: e.level, at: Date.now() }
        notifications.set(e.worktreeId, rec)
        setSetting(mcpNotifyKey(e.worktreeId), JSON.stringify(rec))
        // A notification also marks the worktree unread so it gets noticed.
        const att = { summary: e.message, at: rec.at }
        attention.set(e.worktreeId, att)
        setSetting(mcpAttentionKey(e.worktreeId), JSON.stringify(att))
        bellAndNotify(e.worktreeId, e.message)
        markDirty()
        break
      }
      case "set_status": {
        agentStatus.set(e.worktreeId, e.status)
        setSetting(mcpStatusKey(e.worktreeId), e.status)
        markDirty()
        break
      }
    }
  }

  // Safety net for the "ready to archive" gray. It's the one status whose
  // staleness is dangerous — it tells the user a worktree is safe to delete —
  // so we don't rely solely on the agent remembering to set "working" again.
  // Handing the worktree new work provably makes it non-archivable, so clear
  // the gray the moment the user submits into a "done" worktree; the agent's
  // own set_status call then takes over as usual.
  const clearDoneOnUserInput = (wtId: string) => {
    if (agentStatus.get(wtId) !== "done") return
    agentStatus.set(wtId, "working")
    setSetting(mcpStatusKey(wtId), "working")
    markDirty()
  }

  // Per-project base branch (e.g. "origin/master"), resolved via git and
  // cached. Warmed when an agent is spawned, so it's ready by the time the
  // agent calls get_context.
  const baseBranches = new Map<string, string>()
  const warmBaseBranch = (projectId: string) => {
    if (baseBranches.has(projectId)) return
    void Effect.runPromise(
      worktreeSvc.baseBranchFor(projectId).pipe(
        Effect.tap((ref) => Effect.sync(() => { baseBranches.set(projectId, ref) })),
        Effect.catchAll(() => Effect.void),
      ),
    )
  }

  const provideContext = (worktreeId: string): WorktreeContext | null => {
    const wt = findWorktree(worktreeId)
    if (!wt) return null
    const project = projects.find(p => p.id === wt.projectId)
    if (project) warmBaseBranch(project.id)
    const prNum = reportedPr.get(worktreeId)?.number ?? prNumbers.get(worktreeId) ?? null
    return {
      worktreeId,
      branchName: wt.branchName,
      worktreePath: wt.path,
      projectName: project?.name ?? "",
      prNumber: prNum,
      hasPR: prNum !== null,
      baseBranch: (project && baseBranches.get(project.id)) ?? "origin/main",
      branchNameIsGenerated: wt.branchNameGenerated,
      defaultCommand: project ? commandFor(project, worktreeId) : "claude",
      prInstructions: project?.prInstructions,
    }
  }

  // Restore persisted MCP state for all known worktrees on boot.
  const hydratedIds = new Set<string>()
  const hydrateMcpState = () => {
    for (const wt of [...activeWorktrees, ...archivedWorktrees]) {
      // Only once per worktree: after that the in-memory maps are the source
      // of truth (they write through). Later calls pick up worktrees added
      // from outside (CLI / another process) along with their PR.
      if (hydratedIds.has(wt.id)) continue
      hydratedIds.add(wt.id)
      const prRaw = getSetting(mcpPrKey(wt.id))
      if (prRaw) {
        try {
          const p = JSON.parse(prRaw) as { number?: number; state?: string }
          if (p?.number) reportedPr.set(wt.id, { number: p.number, state: p.state })
        } catch { /* ignore */ }
      }
      const dismissedRaw = getSetting(settingKeys.dismissedPr(wt.id))
      if (dismissedRaw && Number(dismissedRaw) > 0) dismissedPr.set(wt.id, Number(dismissedRaw))
      const atRaw = getSetting(mcpAttentionKey(wt.id))
      if (atRaw) {
        try {
          const a = JSON.parse(atRaw) as { summary?: string; at?: number }
          if (a?.summary) attention.set(wt.id, { summary: a.summary, at: a.at ?? 0 })
        } catch { /* ignore */ }
      }
      const nRaw = getSetting(mcpNotifyKey(wt.id))
      if (nRaw) {
        try {
          const n = JSON.parse(nRaw) as { message?: string; level?: string; at?: number }
          if (n?.message) notifications.set(wt.id, { message: n.message, level: n.level ?? "info", at: n.at ?? 0 })
        } catch { /* ignore */ }
      }
      const st = getSetting(mcpStatusKey(wt.id))
      if (st === "working" || st === "waiting" || st === "done" || st === "error") {
        agentStatus.set(wt.id, st)
      }
    }
  }

  const activeHandle = () => activeWorktreeId ? ptySvc.get(activeWorktreeId) ?? null : null

  // Install each client's MCP config lazily, the first time we launch that
  // client this run — so a Claude-only user never gets codex/opencode files
  // written, and vice versa. Idempotent + cheap; runs before the spawn.
  const ensuredClients = new Set<string>()
  const ensureClientConfigured = (cmd: Project["defaultCommand"]) => {
    if (ensuredClients.has(cmd)) return
    ensuredClients.add(cmd)
    if (cmd === "claude") ensureClaudeMcpRegistered()
    else if (cmd === "codex") ensureCodexConfigured()
    else if (cmd === "opencode") ensureOpencodeConfigured()
  }

  const sessionStartedKey = (worktreeId: string) => `session_started_${worktreeId}`

  // The command a worktree runs: its own override (create_worktree / CLI
  // --command) if set, otherwise the project's default.
  const commandFor = (p: Project, worktreeId: string): CommandType => {
    const override = getSetting(settingKeys.worktreeCommand(worktreeId))
    return override && isCommandType(override) ? override : p.defaultCommand
  }

  const resolveCmd = (p: Project, worktreeId: string): [string, string[]] => {
    const resumed = getSetting(sessionStartedKey(worktreeId)) === "1"
    switch (commandFor(p, worktreeId)) {
      case "claude": {
        // --continue picks up the most recent conversation in the worktree
        // directory. Skip on first spawn (no session exists yet).
        const args = ["--permission-mode", "auto"]
        if (resumed) args.push("--continue")
        // Tell Claude about the treemux MCP tools and when to use them.
        // --append-system-prompt applies per-invocation, so pass it every time.
        args.push("--append-system-prompt", buildAppendSystemPrompt())
        return ["claude", args]
      }
      case "codex": {
        // Point codex at this instance's MCP server and map the per-worktree
        // token (TREEMUX_TOKEN env) to the X-Treemux-Token header, all via
        // per-launch -c overrides so nothing is written to ~/.codex/config.toml
        // (keeps concurrent instances on different ports from colliding).
        return ["codex", buildCodexArgs(mcpSvc.url, resumed)]
      }
      case "opencode": return ["opencode", []]
      case "custom":
        if (p.customCommand) {
          const parts = p.customCommand.split(" ")
          return [parts[0]!, parts.slice(1)]
        }
        return ["bash", []]
      default: return ["bash", []]
    }
  }

  const spawnPty = async (worktreeId: string) => {
    if (ptySvc.get(worktreeId)) return
    // Not `worktrees`: that's the current *view* and may be the archived list.
    const wt = findWorktree(worktreeId)
    if (!wt) return
    const project = projects.find(p => p.id === wt.projectId)
    if (!project) return
    // A missing cwd makes the agent die instantly; openWorktree reports it.
    if (!fs.existsSync(wt.path)) return
    warmBaseBranch(project.id)

    // Make sure this client's MCP config is in place before we launch it.
    ensureClientConfigured(commandFor(project, worktreeId))

    const existingLock = getLock(worktreeId)
    if (existingLock && existingLock.pid !== process.pid && existingLock.pty_pid > 0) {
      if (isProcessAlive(existingLock.pty_pid)) {
        killProcess(existingLock.pty_pid)
      }
    }

    const [cmd, args] = resolveCmd(project, worktreeId)
    // Per-worktree MCP identity: the token + this instance's server URL are
    // injected into the child env. Claude's user-scoped MCP registration
    // interpolates ${TREEMUX_TOKEN}/${TREEMUX_MCP_URL} from these, so each
    // worktree connects back to this instance and is identified by its token.
    const mcpEnv: Record<string, string> = {
      TREEMUX_MCP_URL: mcpSvc.url,
      TREEMUX_TOKEN: mcpSvc.tokenFor(worktreeId),
      TREEMUX_WORKTREE_ID: worktreeId,
    }
    const handle = await Effect.runPromise(
      ptySvc.spawn({
        worktreeId,
        command: cmd,
        args,
        cols: termCols(),
        rows: termRows(),
        cwd: wt.path,
        env: mcpEnv,
        onExit: () => {
          releaseLock(worktreeId)
          if (activeWorktreeId === worktreeId && focus === "terminal") {
            if (sidebarHidden) toggleSidebar()
            focus = "sidebar"
            showToast("Session ended")
            markDirty()
          }
        },
        onData: () => {
          // Paint immediately when this worktree is the active one — skips
          // up to ~16ms of paint-loop wait per keystroke.
          if (activeWorktreeId === worktreeId) {
            dirty = true
            paint()
          } else {
            markDirty()
          }
        },
      })
    )
    acquireLock(worktreeId, handle.pid)
    rememberPtySession(worktreeId, handle.pid)
    setSetting(sessionStartedKey(worktreeId), "1")
  }

  // Scroll position is owned by the xterm buffer, not by treemux. Keeping our
  // own offset meant it was measured from a moving baseY, so incoming agent
  // output dragged the view downward while you were reading. xterm anchors its
  // viewport across both new lines and scrollback eviction; we just drive it.
  const currentScrollOffset = () => {
    const h = activeHandle()
    return h ? scrollOffsetOf(h) : 0
  }

  // Positive delta scrolls up (further into scrollback). xterm clamps to
  // [0, baseY] and re-attaches to the live tail once we reach the bottom.
  const scrollBy = (delta: number) => {
    activeHandle()?.terminal.scrollLines(-delta)
  }

  const scrollToTail = () => {
    activeHandle()?.terminal.scrollToBottom()
  }

  let mouseModeEnabled = false
  const syncMouseMode = () => {
    // Mouse reporting stays ON in every focus. With it off, the host turns the
    // wheel into arrow keys in alt-screen, which are indistinguishable from
    // real arrow presses: scrolling leaked into the agent's prompt history and
    // held arrows got eaten as scroll. Native selection is Shift+drag
    // (Ghostty/most terminals) or Option+drag (iTerm2).
    const shouldEnable = true
    if (shouldEnable && !mouseModeEnabled) {
      process.stdout.write(MOUSE_ON)
      mouseModeEnabled = true
    } else if (!shouldEnable && mouseModeEnabled) {
      process.stdout.write(MOUSE_OFF)
      mouseModeEnabled = false
    }
  }

  const paint = () => {
    if (!running) return
    const h = activeHandle()
    if (h && h.dirtyLines.size > 0) dirty = true
    // Keep painting while any setup script or clone is running so its spinner animates.
    if (setupRunning.size > 0 || cloning.size > 0) dirty = true
    if (modal.type === "textarea" && modal.loading) dirty = true
    if (!dirty) return
    dirty = false

    syncMouseMode()

    const frame = paintFrame({
      worktrees,
      projects,
      selectedIndex,
      activeWorktreeId,
      focus: modal.type !== "none" ? "modal" : focus,
      modal,
      handle: h,
      availableEditors,
      cols: cols(),
      rows: rows(),
      inlineEdit,
      prNumbers,
      reportedPr,
      attention,
      agentStatus,
      setupRunning,
      cloning,
      toast: toastMessage && Date.now() < toastUntil ? toastMessage : null,
      sidebarHidden,
      viewMode,
      archivedCount: archivedWorktrees.length,
      childrenOf,
      expanded,
      sessionPrCount: activeWorktreeId ? sessionPrs(activeWorktreeId).length : 0,
      sessionPanel: activeWorktreeId ? hasSessionPanel(activeWorktreeId) : false,
      memoryByWorktree,
      memorySubprocByWorktree,
      memorySelf,
      memoryTotal,
    })
    process.stdout.write(frame)
  }

  const cleanup = () => {
    running = false
    clearInterval(paintLoop)
    releaseAllLocks()
    for (const id of ptySvc.listActive()) {
      Effect.runSync(ptySvc.kill(id))
    }
    process.stdout.write(BPASTE_OFF + (mouseModeEnabled ? MOUSE_OFF : "") + ALT_SCREEN_OFF + SHOW_CURSOR + SGR_RESET)
    if (process.stdin.isTTY) process.stdin.setRawMode(false)
    process.stdin.pause()
  }

  const quit = () => {
    cleanup()
    process.exit(0)
  }

  // Ctrl+C is muscle memory for "interrupt the agent", so quitting on it was
  // costing people their whole session. Gate it behind a confirm that defaults
  // to No; Esc/n/Enter all back out.
  const confirmQuit = () => {
    const prevFocus = focus
    enterModal()
    modal = {
      type: "confirm",
      title: "Quit treemux",
      message: "Quit treemux? Running agents will be killed (they resume on next open).",
      choice: "no",
      onConfirm: quit,
      onCancel: () => {
        modal = { type: "none" }
        focus = prevFocus
        markDirty()
      },
    }
    markDirty()
  }

  const createWorktree = async (projectId: string) => {
    const branch = generateBranchName()
    const project = projects.find(p => p.id === projectId)
    if (!project) return

    // Optimistic "cloning" placeholder: a slow git fetch on a big repo (lots of
    // images/videos) would otherwise show nothing until the worktree exists.
    const now = new Date().toISOString()
    const placeholder = new WorktreeEntry({
      id: `cloning-${branch}`,
      projectId,
      branchName: branch,
      path: "",
      displayName: "cloning…",
      status: "active",
      createdAt: now,
      updatedAt: now,
    })
    cloningWorktrees = [placeholder, ...cloningWorktrees]
    cloning.add(placeholder.id)
    applyView()
    if (viewMode === "active") selectedIndex = 0
    markDirty()

    let newId: string | null = null
    try {
      await Effect.runPromise(
        worktreeSvc.create({ projectId, branchName: branch, branchNameGenerated: true })
          .pipe(
            Effect.tap((entry: WorktreeEntry) => Effect.sync(() => { newId = entry.id })),
            Effect.catchAll((err) => Effect.sync(() => {
              showErrorModal(
                `Couldn't create worktree for ${project.name}`,
                `Repo: ${project.repoPath}\n\n${describeError(err)}`,
              )
            })),
          )
      )
    } finally {
      cloningWorktrees = cloningWorktrees.filter(w => w.id !== placeholder.id)
      cloning.delete(placeholder.id)
    }
    if (!newId) {
      applyView()
      markDirty()
      return
    }

    // The user may have flipped to the archived view while the clone ran;
    // the new worktree lives in the active list, so go back there for it.
    if (viewMode !== "active") viewMode = "active"
    await refresh()
    selectedIndex = worktrees.findIndex(w => w.id === newId)
    if (selectedIndex < 0) selectedIndex = 0

    // Open the newly-created worktree (hides sidebar, focuses terminal).
    try { await openWorktree(newId) } catch {}

    const created = activeWorktrees.find(w => w.id === newId)
    if (project.setupScript.length > 0 && created) {
      const wtId = created.id
      const wtPath = created.path
      setupRunning.add(wtId)
      markDirty()
      // Run scripts in background; show error modal on failure.
      Effect.runPromise(setupSvc.runSetup(wtPath, project.setupScript))
        .then(() => {
          setupRunning.delete(wtId)
          markDirty()
        })
        .catch((err) => {
          setupRunning.delete(wtId)
          const msg = err?.message ?? String(err)
          showErrorModal(
            `Setup script failed for ${project.name}`,
            `Path: ${wtPath}\n\n${msg}`,
          )
        })
    }
  }

  // MCP create_worktree: an agent adds a worktree (typically one per branch of
  // a PR stack). Unlike the `n` flow this never moves selection or focus — the
  // calling agent's terminal may be the one the user is typing into.
  const handleCreateWorktreeRequest = async (req: CreateWorktreeRequest): Promise<CreateWorktreeResult> => {
    const live = projects.filter(p => !p.deletedAt)
    const caller = findWorktree(req.callerWorktreeId)
    const project = req.projectId
      ? live.find(p => p.id === req.projectId) ?? live.find(p => p.name === req.projectId)
      : live.find(p => p.id === caller?.projectId)
    if (!project) {
      throw new Error(req.projectId
        ? `unknown project: ${req.projectId} (known: ${live.map(p => p.name).join(", ") || "none"})`
        : "couldn't tell which project you're in; pass projectId")
    }
    if (req.command && !isCommandType(req.command)) throw new Error(`unknown command: ${req.command}`)

    const res = await Effect.runPromise(
      worktreeSvc.add({
        projectId: project.id,
        branchName: req.branch,
        displayName: req.displayName,
        baseBranch: req.baseBranch,
        existing: req.existing,
        parentId: req.callerWorktreeId,
      }).pipe(Effect.either),
    )
    if (res._tag === "Left") {
      const err = res.left
      throw Object.assign(
        new Error(err._tag === "ProjectNotFoundError" ? `unknown project: ${err.projectId}` : err.message),
        { stderr: "stderr" in err ? err.stderr : undefined },
      )
    }
    const { entry, existed, branchCreated } = res.right
    const wtId = entry.id
    if (req.prNumber) handleMcpEvent({ kind: "report_pr", worktreeId: wtId, number: req.prNumber })
    if (req.command) setSetting(settingKeys.worktreeCommand(wtId), req.command)

    await refresh()
    markDirty()

    let setup: CreateWorktreeResult["setup"] = "none"
    if (!existed && project.setupScript.length > 0) {
      setup = "running"
      setupRunning.add(wtId)
      markDirty()
      Effect.runPromise(setupSvc.runSetup(entry.path, project.setupScript))
        .then(() => { setupRunning.delete(wtId); markDirty() })
        .catch((err) => {
          setupRunning.delete(wtId)
          // A notification on the new row, not a modal: the user may be typing
          // into another worktree and shouldn't have focus yanked away.
          handleMcpEvent({
            kind: "notify",
            worktreeId: wtId,
            level: "error",
            message: `Setup failed: ${err?.message ?? String(err)}`,
          })
        })
    } else if (existed) {
      setup = "skipped"
    }

    let started = false
    if (req.start) {
      try { await spawnPty(wtId); started = !!ptySvc.get(wtId) } catch { /* reported as started: false */ }
      if (started) { applyView(); markDirty() }
    }

    const prNum = reportedPr.get(wtId)?.number ?? prNumbers.get(wtId) ?? null
    return {
      worktreeId: wtId,
      path: entry.path,
      branch: entry.branchName,
      displayName: entry.displayName,
      projectName: project.name,
      parentWorktreeId: entry.parentId ?? null,
      alreadyExisted: existed,
      branchCreated,
      prNumber: prNum,
      setup,
      started,
    }
  }

  const startOnboarding = () => {
    enterModal()
    modal = {
      type: "input",
      title: "Local path to git repo on your machine (Tab to complete, ~ supported)",
      placeholder: "/Users/you/code/myrepo",
      value: "",
      onSubmit: (rawPath) => {
        const fail = (error: string) => { if (modal.type === "input") modal = { ...modal, error } }
        if (!rawPath) return fail("Enter the path to a git repository")
        const repoPath = path.resolve(expandTilde(rawPath))
        if (!fs.existsSync(repoPath)) return fail(`No such directory: ${repoPath}`)
        const git = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd: repoPath, stderr: "pipe" })
        if (git.exitCode !== 0) return fail("Not a git repository (run git init and make a commit first)")
        const defaultName = path.basename(repoPath)
        const defaultCmd = getGlobalDefaultCommand()
        const defaultSetupScripts = getGlobalSetupScripts()
        modal = {
          type: "input",
          title: "Project name",
          placeholder: defaultName || "my-project",
          value: defaultName,
          onSubmit: (name) => {
            const finalName = name || defaultName
            if (!finalName) { if (modal.type === "input") modal = { ...modal, error: "Enter a project name" }; return }
            if (projects.some(p => p.name === finalName && !p.deletedAt)) {
              if (modal.type === "input") modal = { ...modal, error: `A project named "${finalName}" already exists` }
              return
            }
            const cmdOptions: CommandType[] = ["claude", "codex", "opencode", "custom"]
            modal = {
              type: "select",
              title: `Default command (global default: ${defaultCmd})`,
              options: cmdOptions as unknown as string[],
              selectedIndex: Math.max(0, cmdOptions.indexOf(defaultCmd)),
              onSelect: (command) => {
                modal = {
                  type: "textarea",
                  title: "Setup scripts (one per line)",
                  placeholder: defaultSetupScripts.join("\n") || "pnpm i\ncp .env .env.local",
                  value: defaultSetupScripts.join("\n"),
                  onSuggest: () => startSetupSuggest(repoPath, command as CommandType),
                  onSubmit: (setup) => {
                    modal = { type: "none" }
                    focus = "sidebar"
                    const name = finalName
                    const setupScript = setup
                      ? setup.split("\n").map(s => s.trim()).filter(Boolean)
                      : []
                    Effect.runPromise(
                      projectSvc.add({
                        name,
                        repoPath,
                        setupScript,
                        defaultCommand: command as CommandType,
                      }).pipe(Effect.catchAll((err) => Effect.sync(() => {
                        showErrorModal(`Couldn't add project ${name}`, describeError(err))
                        return null
                      })))
                    ).then(async (project: Project | null) => {
                      if (project) {
                        await refresh()
                        await createWorktree(project.id)
                      }
                    })
                  },
                }
                if (defaultSetupScripts.length === 0) startSetupSuggest(repoPath, command as CommandType)
              },
            }
          },
        }
      },
    }
  }

  const NEW_PROJECT_OPTION = "+ New project…"

  const openProjectPicker = (selectedIndex = 0) => {
    // Soft-deleted projects (those kept alive only for their still-open
    // worktrees) are hidden from the picker.
    const visible = projects.filter(p => !p.deletedAt)
    if (visible.length === 0) {
      startOnboarding()
      return
    }
    enterModal()
    modal = {
      type: "select",
      title: "Select project (or add new)",
      options: [...visible.map(p => p.name), NEW_PROJECT_OPTION],
      selectedIndex: Math.min(selectedIndex, visible.length),
      deletableCount: visible.length,
      onSelect: (name) => {
        modal = { type: "none" }
        focus = "sidebar"
        if (name === NEW_PROJECT_OPTION) {
          startOnboarding()
          return
        }
        const project = visible.find(p => p.name === name)
        if (project) createWorktree(project.id)
      },
      onDelete: (idx) => {
        const project = visible[idx]
        if (!project) return
        const activeCount = activeWorktrees.filter(w => w.projectId === project.id).length
        const archivedCount = archivedWorktrees.filter(w => w.projectId === project.id).length
        // Archived worktrees get their disk freed; open ones keep running and
        // the project is hidden (soft-deleted) until they all close.
        const parts: string[] = []
        if (archivedCount > 0) parts.push(`${archivedCount} archived worktree${archivedCount === 1 ? "" : "s"} will be deleted`)
        if (activeCount > 0) parts.push(`${activeCount} open worktree${activeCount === 1 ? "" : "s"} will keep running`)
        const suffix = parts.length > 0 ? ` (${parts.join("; ")})` : ""
        enterModal()
        modal = {
          type: "confirm",
          title: "Delete project",
          message: `Delete project "${project.name}"?${suffix} (y/n)`,
          onConfirm: async () => {
            modal = { type: "none" }
            try {
              await Effect.runPromise(projectSvc.remove(project.id))
              await refresh()
              showToast(`Deleted project ${project.name}`)
              markDirty()
              const remaining = projects.filter(p => !p.deletedAt).length
              if (remaining === 0) {
                focus = "sidebar"
              } else {
                openProjectPicker(Math.min(idx, remaining - 1))
              }
            } catch (e) {
              modal = {
                type: "error",
                title: "Delete failed",
                message: `Could not delete project: ${String(e)}`,
              }
              markDirty()
            }
          },
        }
        markDirty()
      },
    }
  }

  const handleNew = () => openProjectPicker()

  const handleSleep = () => {
    const wt = worktrees[selectedIndex]
    if (!wt) return
    if (!ptySvc.get(wt.id)) {
      showToast("Already sleeping")
      return
    }
    enterModal()
    modal = {
      type: "confirm",
      title: "Sleep worktree",
      message: `Kill the running process for "${wt.displayName}"? It'll resume on next open. (y/n)`,
      onConfirm: async () => {
        modal = { type: "none" }
        focus = "sidebar"
        await Effect.runPromise(ptySvc.kill(wt.id).pipe(Effect.catchAll(() => Effect.void)))
        releaseLock(wt.id)
        if (activeWorktreeId === wt.id) {
          activeWorktreeId = null
          if (sidebarHidden) toggleSidebar()
        }
        applyView() // re-sort: the now-asleep worktree drops to the bottom
        showToast(`Slept ${wt.displayName}`)
        markDirty()
      },
    }
  }

  const handleArchive = () => {
    const wt = worktrees[selectedIndex]
    if (!wt) return
    // Children go down with their parent.
    const kids = activeWorktrees.filter(w => w.parentId === wt.id && w.id !== wt.id).map(w => w.id)
    const doomed = [wt.id, ...kids]
    enterModal()
    modal = {
      type: "confirm",
      title: "Archive worktree",
      message: kids.length > 0
        ? `Archive "${wt.displayName}" and its ${kids.length} child worktree${kids.length === 1 ? "" : "s"}? (y/n)`
        : `Archive "${wt.displayName}"? (y/n)`,
      onConfirm: async () => {
        modal = { type: "none" }
        focus = "sidebar"
        await Effect.runPromise(
          Effect.gen(function* () {
            for (const id of doomed) {
              yield* ptySvc.kill(id)
              releaseLock(id)
            }
            yield* worktreeSvc.archive(wt.id)
          }).pipe(Effect.catchAll(() => Effect.void))
        )
        if (activeWorktreeId && doomed.includes(activeWorktreeId)) activeWorktreeId = null
        await refresh()
        selectedIndex = Math.max(0, Math.min(selectedIndex, worktrees.length - 1))
        if (worktrees.length > 0 && !activeWorktreeId) {
          activeWorktreeId = worktrees[0]!.id
        }
      },
    }
  }

  const handleEditorPicker = () => {
    const wt = worktrees[selectedIndex]
    if (!wt || availableEditors.length === 0) return
    enterModal()
    modal = { type: "editor-picker", worktreeId: wt.id, selectedIndex: 0 }
  }

  const prNumberFor = (wtId: string): number | null =>
    reportedPr.get(wtId)?.number ?? prNumbers.get(wtId) ?? null

  // A session: its root worktree plus the child worktrees it spawned
  // (archived ones too — their PRs may still need review). Same list from
  // the parent or from any of its children.
  const sessionMembers = (wtId: string): { wt: WorktreeEntry; isChild: boolean }[] => {
    const all = [...activeWorktrees, ...archivedWorktrees]
    const wt = all.find(w => w.id === wtId)
    if (!wt) return []
    const root = (wt.parentId && all.find(w => w.id === wt.parentId)) || wt
    return [root, ...all.filter(w => w.parentId === root.id && w.id !== root.id)]
      .map(w => ({ wt: w, isChild: w.id !== root.id }))
  }

  // Panel rows: a worktree whose PR the user removed is gone from the panel
  // (unless it has since got a new PR); worktrees that never had one stay,
  // so `y` can still copy their path.
  const panelMembers = (wtId: string) =>
    sessionMembers(wtId).filter(m => prNumberFor(m.wt.id) !== null || !dismissedPr.has(m.wt.id))

  // Every PR a session produced.
  const sessionPrs = (wtId: string): { wt: WorktreeEntry; number: number; isChild: boolean }[] =>
    sessionMembers(wtId).flatMap(m => {
      const n = prNumberFor(m.wt.id)
      return n === null ? [] : [{ ...m, number: n }]
    })

  // `gh pr view` runs from the worktree dir; archived/missing dirs fall back
  // to the process cwd (gh then may not know the repo — best effort).
  const ghCwd = (wt: WorktreeEntry) => (wt.path && fs.existsSync(wt.path) ? wt.path : undefined)

  // `gh pr view --web` is GitHub-only and works for open/merged/closed PRs.
  const openPrInBrowser = (wt: WorktreeEntry, number: number) => {
    try {
      Bun.spawn(["gh", "pr", "view", String(number), "--web"], {
        cwd: ghCwd(wt),
        stdout: "ignore",
        stderr: "ignore",
      })
    } catch { /* ignore */ }
  }

  // Fetch state/title for the panel. Resolves quietly on any failure.
  const fetchPrDetails = async (wt: WorktreeEntry, number: number): Promise<void> => {
    const cached = prDetails.get(number)
    if (cached && Date.now() - cached.at < PR_DETAILS_TTL_MS) return
    if (!(await checkGhAvailable())) return
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const proc = Bun.spawn(["gh", "pr", "view", String(number), "--json", "state,isDraft,title"], {
        cwd: ghCwd(wt),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
      })
      const timedOut = new Promise<null>((resolve) => {
        timer = setTimeout(() => { proc.kill("SIGKILL"); resolve(null) }, GH_TIMEOUT_MS)
      })
      const result = await Promise.race([
        Promise.all([new Response(proc.stdout).text(), proc.exited]),
        timedOut,
      ])
      if (!result || result[1] !== 0) return
      const d = JSON.parse(result[0]) as { state?: string; isDraft?: boolean; title?: string }
      prDetails.set(number, { state: d.state ?? "", isDraft: !!d.isDraft, title: d.title ?? "", at: Date.now() })
    } catch {
      /* ignore */
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const prStateLabel = (wtId: string, number: number): string => {
    const d = prDetails.get(number)
    const raw = d ? (d.isDraft && d.state === "OPEN" ? "draft" : d.state) : (reportedPr.get(wtId)?.state ?? "")
    return (raw || "…").toLowerCase()
  }

  // Forget a stale/wrong PR for a worktree. Local only — the PR itself is
  // untouched on GitHub. Sticks across restarts and gh polls.
  const dismissPr = (wtId: string, number: number) => {
    dismissedPr.set(wtId, number)
    setSetting(settingKeys.dismissedPr(wtId), String(number))
    reportedPr.delete(wtId)
    dbSvc.db.query("DELETE FROM app_settings WHERE key = ?").run(mcpPrKey(wtId))
    prNumbers.set(wtId, null)
    prFetchedAt.set(wtId, Date.now())
  }

  const SESSION_PANEL_ID = "session-prs"
  const hasSessionPanel = (wtId: string) =>
    sessionPrs(wtId).length > 0 || panelMembers(wtId).length > 1

  // Ctrl+P: the session panel — every worktree of the session with its PR
  // (number, live state, title). Enter opens the PR, y copies the worktree
  // path, d dismisses a stale PR from treemux.
  const openActivePR = () => {
    if (!activeWorktreeId) return
    const anchorId = activeWorktreeId
    const build = (selectedIndex: number): ModalState | null => {
      const members = panelMembers(anchorId)
      if (members.length === 0 || !hasSessionPanel(anchorId)) return null
      const rows = members.map(m => ({ ...m, number: prNumberFor(m.wt.id) }))
      const numW = Math.max(2, ...rows.map(r => (r.number === null ? 1 : String(r.number).length + 1)))
      const options = rows.map(r => {
        const num = (r.number === null ? "—" : `#${r.number}`).padEnd(numW)
        const state = (r.number === null ? "no PR" : prStateLabel(r.wt.id, r.number)).padEnd(6)
        const name = `${r.isChild ? "└ " : ""}${r.wt.displayName}${r.wt.status === "archived" ? " (archived)" : ""}`
        const title = r.number !== null ? prDetails.get(r.number)?.title ?? "" : ""
        const shortTitle = title.length > 48 ? title.slice(0, 47) + "…" : title
        return `${num}  ${state}  ${name}${shortTitle ? "  · " + shortTitle : ""}`
      })
      const close = () => { modal = { type: "none" }; restoreFocus(); markDirty() }
      const refresh = (idx: number) => {
        const next = build(Math.min(idx, rows.length - 1))
        if (next) modal = next
        else close()
        markDirty()
      }
      return {
        type: "select",
        id: SESSION_PANEL_ID,
        title: "Session worktrees & PRs",
        options,
        selectedIndex: Math.max(0, Math.min(selectedIndex, options.length - 1)),
        onSelect: (v) => {
          const r = rows[options.indexOf(v)]
          if (!r) return
          if (r.number === null) { showToast("No PR for this worktree"); return }
          openPrInBrowser(r.wt, r.number)
          close()
        },
        keys: [
          { key: "y", label: "copy path", run: (idx) => {
            const r = rows[idx]
            if (!r) return
            copyToClipboard(r.wt.path)
            close()
            showToast(`Copied ${r.wt.path}`)
          } },
          { key: "d", label: "remove PR", run: (idx) => {
            const r = rows[idx]
            if (!r || r.number === null) return
            const number = r.number
            const back = () => { refresh(idx) }
            modal = {
              type: "confirm",
              title: "Remove PR from list",
              message: `Remove #${number} (${r.wt.displayName}) from treemux? The PR on GitHub is not touched.`,
              choice: "no",
              onConfirm: () => {
                dismissPr(r.wt.id, number)
                showToast(`Removed #${number} from ${r.wt.displayName}`)
                back()
              },
              onCancel: back,
            }
            markDirty()
          } },
        ],
      }
    }
    const members = panelMembers(anchorId)
    const first = build(Math.max(0, members.findIndex(m => m.wt.id === anchorId)))
    if (!first) return
    enterModal()
    modal = first
    markDirty()
    // Fill in live state/titles as they arrive.
    for (const p of sessionPrs(anchorId)) {
      void fetchPrDetails(p.wt, p.number).then(() => {
        if (modal.type === "select" && modal.id === SESSION_PANEL_ID) {
          const next = build(modal.selectedIndex)
          if (next) { modal = next; markDirty() }
        }
      })
    }
  }

  // --- Settings ---

  const GLOBAL_DEFAULT_COMMAND = "global_default_command"
  const GLOBAL_SETUP_SCRIPTS = "global_setup_scripts"

  const getGlobalDefaultCommand = (): CommandType =>
    (getSetting(GLOBAL_DEFAULT_COMMAND) as CommandType | null) ?? "claude"

  const getGlobalSetupScripts = (): string[] => {
    const v = getSetting(GLOBAL_SETUP_SCRIPTS)
    try { return v ? (JSON.parse(v) as string[]) : [] } catch { return [] }
  }

  const editCommandModal = (
    title: string,
    current: CommandType,
    onPick: (cmd: CommandType) => void,
  ) => {
    const options: CommandType[] = ["claude", "codex", "opencode", "custom"]
    const startIdx = Math.max(0, options.indexOf(current))
    enterModal()
    modal = {
      type: "select",
      title,
      options: options as unknown as string[],
      selectedIndex: startIdx,
      onSelect: (name) => {
        modal = { type: "none" }
        focus = "sidebar"
        onPick(name as CommandType)
        markDirty()
      },
    }
  }

  // Setup-script suggestions (Ctrl+G in the setup textarea, or automatically
  // when it opens empty). The agent runs headless; its result only replaces
  // the text if the user hasn't edited it in the meantime.
  let suggestAbort: AbortController | null = null
  let suggestSeq = 0
  const cancelSetupSuggest = () => {
    suggestAbort?.abort()
    suggestAbort = null
  }
  const startSetupSuggest = (repoPath: string, command: CommandType) => {
    if (modal.type !== "textarea") return
    cancelSetupSuggest()
    const ac = new AbortController()
    suggestAbort = ac
    const token = ++suggestSeq
    const before = modal.value
    const agentName = command === "claude" || command === "codex" ? command : null
    modal = {
      ...modal,
      suggestToken: token,
      loading: agentName ? `Asking ${agentName} for setup commands…` : "Detecting setup commands…",
    }
    markDirty()
    suggestSetup(repoPath, command, ac.signal).then(({ commands, source }) => {
      if (ac.signal.aborted || modal.type !== "textarea" || modal.suggestToken !== token) return
      if (suggestAbort === ac) suggestAbort = null
      if (modal.value !== before) {
        modal = { ...modal, loading: undefined }
        showToast("Kept your edits (ignored suggestion)")
      } else {
        modal = { ...modal, loading: undefined, value: commands.length > 0 ? commands.join("\n") : before }
        if (commands.length === 0) showToast("No setup commands suggested")
        else if (source === "heuristic" && agentName) showToast(`${agentName} unavailable; used lockfile detection`)
      }
      markDirty()
    })
  }

  const editSetupModal = (
    title: string,
    current: readonly string[],
    onSubmit: (scripts: string[]) => void,
    project?: { repoPath: string; defaultCommand: CommandType },
  ) => {
    enterModal()
    modal = {
      type: "textarea",
      title,
      placeholder: "pnpm i\ncp .env .env.local",
      value: current.join("\n"),
      onSuggest: project ? () => startSetupSuggest(project.repoPath, project.defaultCommand) : undefined,
      onSubmit: (text) => {
        modal = { type: "none" }
        focus = "sidebar"
        const scripts = text ? text.split("\n").map(s => s.trim()).filter(Boolean) : []
        onSubmit(scripts)
        markDirty()
      },
    }
  }

  const handleProjectSettings = () => {
    const wt = worktrees[selectedIndex]
    if (!wt) return
    const project = projects.find(p => p.id === wt.projectId)
    if (!project) return

    enterModal()
    modal = {
      type: "select",
      title: `Settings for project: ${project.name}`,
      options: ["Default command", "Setup scripts", "Cancel"],
      selectedIndex: 0,
      onSelect: (choice) => {
        if (choice === "Default command") {
          editCommandModal(`Default command for ${project.name}`, project.defaultCommand, (cmd) => {
            Effect.runPromise(
              projectSvc.update(project.id, { defaultCommand: cmd })
                .pipe(Effect.catchAll(() => Effect.succeed(null as any)))
            ).then(() => refresh()).then(markDirty)
          })
        } else if (choice === "Setup scripts") {
          editSetupModal(`Setup scripts for ${project.name}`, project.setupScript, (scripts) => {
            Effect.runPromise(
              projectSvc.update(project.id, { setupScript: scripts })
                .pipe(Effect.catchAll(() => Effect.succeed(null as any)))
            ).then(() => refresh()).then(markDirty)
          }, project)
          if (project.setupScript.length === 0) startSetupSuggest(project.repoPath, project.defaultCommand)
        } else {
          modal = { type: "none" }
          focus = "sidebar"
        }
      },
    }
  }

  const handleGlobalSettings = () => {
    enterModal()
    modal = {
      type: "select",
      title: "Global defaults (apply to new projects)",
      options: ["Default command", "Setup scripts", "Cancel"],
      selectedIndex: 0,
      onSelect: (choice) => {
        if (choice === "Default command") {
          editCommandModal("Global default command", getGlobalDefaultCommand(), (cmd) => {
            setSetting(GLOBAL_DEFAULT_COMMAND, cmd)
          })
        } else if (choice === "Setup scripts") {
          editSetupModal("Global default setup scripts", getGlobalSetupScripts(), (scripts) => {
            setSetting(GLOBAL_SETUP_SCRIPTS, JSON.stringify(scripts))
          })
        } else {
          modal = { type: "none" }
          focus = "sidebar"
        }
      },
    }
  }

  // --- Input handling ---

  // SGR mouse: \x1b[<button;col;row(M|m).  M = press/motion, m = release.
  // Buttons: 0/1/2 = left/middle/right press, 64/65 = wheel up/down, 32+ = drag.
  const MOUSE_RE_G = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g

  const startInlineEdit = (worktreeId: string) => {
    const wt = worktrees.find(w => w.id === worktreeId)
    if (!wt) return
    inlineEdit = { worktreeId, value: wt.displayName }
    focus = "sidebar"
    markDirty()
  }

  const commitInlineEdit = async () => {
    if (!inlineEdit) return
    const { worktreeId, value } = inlineEdit
    const trimmed = value.trim()
    inlineEdit = null
    if (trimmed) {
      await Effect.runPromise(
        worktreeSvc.rename(worktreeId, trimmed).pipe(Effect.catchAll(() => Effect.void))
      )
      await refresh()
    }
    markDirty()
  }

  const cancelInlineEdit = () => {
    inlineEdit = null
    markDirty()
  }

  // True when the embedded app asked for mouse reporting itself (DECSET
  // 1000/1002/1003); only then do clicks/wheel get forwarded to it.
  const childWantsMouse = (): boolean => {
    const h = activeHandle()
    return !!h && h.terminal.modes.mouseTrackingMode !== "none"
  }

  const handleMouse = (button: number, x: number, y: number, press: boolean): "handled" | "forward" | "drop" => {
    // Modals and inline edits own the screen: don't let clicks fall through.
    if (modal.type !== "none" || inlineEdit) return "drop"
    const inTerminal = (sidebarHidden || x > SIDEBAR_WIDTH + 1) && y <= termRows() && !!activeHandle()
    // Wheel: bit 64 set; low bits are the direction, 4/8/16 are modifiers.
    if (button & 64) {
      const dir = button & 3
      if (dir > 1 || !inTerminal) return "drop"
      if (childWantsMouse()) return "forward"
      const h = activeHandle()!
      if (h.terminal.buffer.active.type === "alternate") {
        // Full-screen app without mouse support: emulate the host's
        // alternate-scroll behaviour by sending arrows to it.
        h.write((dir === 0 ? "\x1b[A" : "\x1b[B").repeat(3))
      } else {
        scrollBy(dir === 0 ? 3 : -3)
      }
      return "handled"
    }
    // Sidebar clicks: single = select+open, double = rename.
    // Each worktree now spans two rows (primary + project line).
    if (!sidebarHidden && x <= SIDEBAR_WIDTH && press && button === 0) {
      const i = sidebarRowToIndex(y, worktrees.length, selectedIndex, termRows(), viewMode, archivedWorktrees.length)
      if (i === null) return "handled"

      const now = Date.now()
      const wt = worktrees[i]!
      const isDouble = lastSidebarClick && lastSidebarClick.id === wt.id && now - lastSidebarClick.time < DOUBLE_CLICK_MS
      if (pendingClickOpen) { clearTimeout(pendingClickOpen); pendingClickOpen = null }
      if (isDouble) {
        lastSidebarClick = null
        startInlineEdit(wt.id)
      } else {
        // Select now; open after the double-click window so a second click can
        // still turn this into a rename (opening hides the sidebar).
        lastSidebarClick = { id: wt.id, time: now }
        selectedIndex = i
        focus = "sidebar"
        markDirty()
        pendingClickOpen = setTimeout(() => {
          pendingClickOpen = null
          if (!inlineEdit && modal.type === "none" && worktrees[selectedIndex]?.id === wt.id) openWorktree(wt.id)
        }, DOUBLE_CLICK_MS)
      }
      return "handled"
    }
    if (inTerminal) {
      // Clicking the terminal panel focuses it.
      if (press && focus !== "terminal") { focus = "terminal"; markDirty() }
      return childWantsMouse() ? "forward" : "drop"
    }
    return "drop"
  }

  const onInput = (rawData: Buffer) => {
    let str = rawData.toString("utf-8")
    if (DEBUG_KEYS) fs.appendFileSync(DEBUG_KEYS, JSON.stringify({ focus, modal: modal.type, str }) + "\n")
    markDirty()


    // Large pastes arrive across multiple stdin chunks. Track state so
    // every chunk between \x1b[200~ and \x1b[201~ is forwarded to the PTY.
    const hasOpen = str.includes("\x1b[200~")
    const hasClose = str.includes("\x1b[201~")

    if (hasOpen && focus === "terminal" && !inlineEdit && modal.type === "none") {
      ptyPasting = true
    }

    if (ptyPasting) {
      const h = activeHandle()
      if (h) {
        // Only wrap in paste markers if the agent enabled bracketed paste;
        // otherwise it would receive literal ESC[200~ garbage.
        if (h.terminal.modes.bracketedPasteMode) h.write(str)
        else {
          const plain = str.replace(/\x1b\[20[01]~/g, "")
          if (plain) h.write(plain)
        }
        if (currentScrollOffset() > 0) scrollToTail()
      }
      if (hasClose) ptyPasting = false
      return
    }

    // Strip bracketed-paste markers for treemux's own input handling
    // (sidebar, modals, inline edit).
    if (hasOpen || hasClose) {
      str = str.replace(/\x1b\[2(00|01)~/g, "")
      if (str.length === 0) return
      dispatchKey(str) // a paste is one unit of text, never a run of keys
      return
    }

    // The terminal gets raw chunks (the agent does its own parsing). Everywhere
    // else, several keys can arrive in one read ("jj", "path\r" when typing
    // fast): split them so each is handled, instead of the whole chunk being
    // mistaken for one unknown key or one blob of text.
    if (focus === "terminal" && modal.type === "none" && !inlineEdit) {
      dispatchKey(str)
      return
    }
    for (const key of splitKeys(str)) {
      // Text fields take runs of typed text at once; elsewhere every
      // character is its own command ("jj" = move down twice).
      const textEntry = !!inlineEdit || modal.type === "input" || modal.type === "textarea"
      if (textEntry || key.length === 1 || key.startsWith("\x1b")) dispatchKey(key)
      else for (const ch of key) dispatchKey(ch)
    }
  }

  // Escape sequences (CSI incl. SGR mouse, SS3, Alt+key), runs of printable
  // text, and single control bytes.
  const KEY_RE = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1bO.|\x1b[\s\S]?|[^\x00-\x1f\x7f\x1b]+|[\s\S]/g
  // If a previous program left the kitty keyboard protocol on, plain keys can
  // arrive as CSI-u (Tab = ESC[9u). Map the unmodified basics back.
  const CSI_U_PLAIN: Record<string, string> = { "9": "\t", "13": "\r", "27": "\x1b", "127": "\x7f" }
  const splitKeys = (str: string): string[] =>
    (str.match(KEY_RE) ?? []).map(k => {
      const m = /^\x1b\[(\d+)(?:;1)?u$/.exec(k)
      return m && CSI_U_PLAIN[m[1]!] ? CSI_U_PLAIN[m[1]!]! : k
    })

  const dispatchKey = (str: string) => {
    // A second Ctrl+C must NOT confirm — hammering Ctrl+C is exactly the habit
    // this guard exists to survive. Ignore it while any modal/edit is up.
    // In terminal focus Ctrl+C belongs to the agent (interrupt / clear input).
    if (str === "\x03") {
      if (focus === "terminal" && modal.type === "none" && !inlineEdit && activeHandle()) {
        activeHandle()!.write(str)
        return
      }
      if (modal.type === "none" && !inlineEdit) confirmQuit()
      return
    }

    // F1..F9: jump directly to that worktree from any focus.
    if (FKEY_TO_NUM[str] !== undefined && modal.type === "none" && !inlineEdit) {
      jumpToWorktree(FKEY_TO_NUM[str]! - 1)
      return
    }

    // Mouse events: a fast wheel delivers many reports in one read, possibly
    // mixed with keys. Dispatch every report; pass leftover text on in order.
    if (str.includes("\x1b[<")) {
      let rest = ""
      let last = 0
      for (const m of str.matchAll(MOUSE_RE_G)) {
        rest += str.slice(last, m.index)
        last = m.index! + m[0].length
        const button = parseInt(m[1]!, 10)
        const x = parseInt(m[2]!, 10)
        const y = parseInt(m[3]!, 10)
        const decision = handleMouse(button, x, y, m[4] === "M")
        if (decision === "forward") {
          const h = activeHandle()
          if (h) {
            const newX = sidebarHidden ? x : x - (SIDEBAR_WIDTH + 1)
            h.write(`\x1b[<${button};${newX};${y}${m[4]}`)
          }
        }
      }
      if (last > 0) {
        str = rest + str.slice(last)
        if (str.length === 0) return
      }
    }

    if (inlineEdit) { onInlineEditInput(str); return }
    if (modal.type !== "none") {
      onModalInput(str)
      // Closing/saving the setup editor abandons any in-flight suggestion.
      if (modal.type !== "textarea") cancelSetupSuggest()
      return
    }
    if (focus === "terminal") { onTerminalInput(str); return }
    onSidebarInput(str)
  }

  const onInlineEditInput = (str: string) => {
    if (!inlineEdit) return
    if (str === "\r") { commitInlineEdit(); return }
    if (str === "\x1b") { cancelInlineEdit(); return }
    // Cmd+Backspace on macOS → terminals send Ctrl+U (\x15) = kill line
    if (str === "\x15") {
      inlineEdit = { ...inlineEdit, value: "" }
      return
    }
    // Option+Backspace on macOS → terminals send Ctrl+W (\x17) = kill last word
    if (str === "\x17") {
      const trimmed = inlineEdit.value.replace(/\S+\s*$/, "").replace(/\s+$/, "")
      inlineEdit = { ...inlineEdit, value: trimmed }
      return
    }
    if (str === "\x7f") {
      inlineEdit = { ...inlineEdit, value: inlineEdit.value.slice(0, -1) }
      return
    }
    if (str.startsWith("\x1b") && str !== "\x1b") {
      // Unhandled escape sequence — ignore.
      return
    }
    // Accept typed chars AND multi-char pastes; strip control bytes.
    const text = filterPrintable(str)
    if (text.length > 0) {
      inlineEdit = { ...inlineEdit, value: inlineEdit.value + text }
    }
  }

  // Centralized "open this worktree" — focuses terminal, hides sidebar,
  // resizes the PTY to the new (wider) viewport.
  const openWorktree = async (wtId: string) => {
    // Still-cloning placeholders have no real path/worktree yet — ignore.
    if (cloning.has(wtId)) return
    // Directory removed behind our back: say so instead of launching an agent
    // that exits immediately with a bare "Session ended".
    const target = findWorktree(wtId)
    if (target && !ptySvc.get(wtId) && !fs.existsSync(target.path)) {
      showErrorModal(
        `Worktree directory missing`,
        `"${target.displayName}" no longer exists on disk:\n${target.path}\n\nArchive or delete it from the sidebar.`,
      )
      return
    }
    activeWorktreeId = wtId
    // Opening a folded-away child (session restore, etc.) unfolds its parent
    // so the sidebar can show where you are.
    if (target?.parentId && childrenOf.has(target.parentId) && !expanded.has(target.parentId)) {
      expanded.add(target.parentId)
      applyView()
      const idx = worktrees.findIndex(w => w.id === wtId)
      if (idx >= 0) selectedIndex = idx
    }
    setSetting(SETTING_LAST_ACTIVE, wtId)
    // Opening a worktree marks it read: clear any agent attention/notification.
    if (attention.delete(wtId)) setSetting(mcpAttentionKey(wtId), "")
    if (notifications.delete(wtId)) setSetting(mcpNotifyKey(wtId), "")
    if (!sidebarHidden) {
      sidebarHidden = true
    }
    await spawnPty(wtId)
    const h = activeHandle()
    if (h) h.resize(termCols(), termRows())
    focus = "terminal"
    markDirty()
  }

  const jumpToWorktree = (index: number) => {
    if (index < 0 || index >= worktrees.length) return
    const wt = worktrees[index]!
    selectedIndex = index
    openWorktree(wt.id)
  }

  // F1..F9 send escape sequences that work in any modern terminal and don't
  // conflict with macOS Alt-based desktop shortcuts.
  const FKEY_TO_NUM: Record<string, number> = {
    "\x1bOP": 1, "\x1bOQ": 2, "\x1bOR": 3, "\x1bOS": 4,
    "\x1b[15~": 5, "\x1b[17~": 6, "\x1b[18~": 7, "\x1b[19~": 8, "\x1b[20~": 9,
  }

  const restoreWorktree = (worktreeId: string) => {
    Effect.runPromise(
      worktreeSvc.restore(worktreeId).pipe(Effect.catchAll(() => Effect.void))
    ).then(() => refresh()).then(() => {
      showToast("Restored. Switch back with 'a'.")
      markDirty()
    })
  }

  const handlePermanentDelete = () => {
    const wt = worktrees[selectedIndex]
    if (!wt) return
    const wtId = wt.id
    const displayName = wt.displayName
    // worktreeSvc.remove takes the children with it (active or archived).
    const kids = childrenIds(wtId)
    const doomed = new Set([wtId, ...kids])
    enterModal()
    modal = {
      type: "confirm",
      title: "Delete permanently",
      message: `Permanently delete "${displayName}"${kids.length > 0 ? ` and its ${kids.length} child worktree${kids.length === 1 ? "" : "s"}` : ""}? This removes the git worktree${kids.length > 0 ? "s" : ""} and cannot be undone. (y/n)`,
      onConfirm: () => {
        // Snapshot the lists so we can put everything back on failure.
        const prevActive = activeWorktrees
        const prevArchived = archivedWorktrees

        // OPTIMISTIC UI: remove from in-memory lists right now.
        activeWorktrees = activeWorktrees.filter(w => !doomed.has(w.id))
        archivedWorktrees = archivedWorktrees.filter(w => !doomed.has(w.id))
        applyView()

        for (const id of doomed) {
          Effect.runSync(ptySvc.kill(id))
          releaseLock(id)
          if (activeWorktreeId === id) activeWorktreeId = null
        }

        modal = { type: "none" }
        focus = "sidebar"
        showToast(`Deleted ${displayName}`)
        markDirty()

        // Actual deletion in the background. If it fails, restore the entry
        // to its original position and surface the error.
        Effect.runPromise(worktreeSvc.remove(wtId))
          .catch((err) => {
            // Put back whatever is still missing, in its original position.
            const restoreInto = (prev: WorktreeEntry[], cur: WorktreeEntry[]) => {
              const have = new Set(cur.map(w => w.id))
              return [...prev.filter(w => doomed.has(w.id) || have.has(w.id)), ...cur.filter(w => !prev.some(p => p.id === w.id))]
            }
            activeWorktrees = restoreInto(prevActive, activeWorktrees)
            archivedWorktrees = restoreInto(prevArchived, archivedWorktrees)
            applyView()
            markDirty()
            const msg = err?.message ?? String(err)
            showErrorModal(`Delete failed`, `Could not delete "${displayName}":\n\n${msg}`)
          })
      },
    }
  }

  const toggleView = () => {
    viewMode = viewMode === "active" ? "archived" : "active"
    selectedIndex = 0
    applyView()
    markDirty()
  }

  const onSidebarInput = (str: string) => {
    if (str.length > 1 && !str.startsWith("\x1b")) return

    // Ctrl+B from sidebar: hide sidebar and jump to terminal (full-screen).
    if (str === "\x02") {
      toggleSidebar()
      if (activeHandle()) focus = "terminal"
      return
    }

    // Digit 1-9: jump directly to that worktree (only in active view).
    if (viewMode === "active" && str.length === 1 && str >= "1" && str <= "9") {
      jumpToWorktree(parseInt(str, 10) - 1)
      return
    }

    // View toggle: 'a' from active → archived; 'a' or Esc-like behavior in archived → active.
    if (str === "a") { toggleView(); return }

    // Archived-view-only actions
    if (viewMode === "archived") {
      // Esc exits the archived view back to active.
      if (str === "\x1b") { toggleView(); return }
      switch (str) {
        case "q": quit(); break
        case "j": case "\x1b[B":
          selectedIndex = Math.min(worktrees.length - 1, selectedIndex + 1); break
        case "k": case "\x1b[A":
          selectedIndex = Math.max(0, selectedIndex - 1); break
        case "u": case "r": {
          // u = un-archive, r = restore. Both feel natural here.
          const wt = worktrees[selectedIndex]
          if (wt) restoreWorktree(wt.id)
          break
        }
        case "D":
          handlePermanentDelete()
          break
        case "\t": setExpanded(); break
        case "\x1b[C": case "l": setExpanded(true); break
        case "\x1b[D": case "h": setExpanded(false); break
      }
      return
    }

    // Active view actions
    switch (str) {
      case "q": quit(); break
      case "j": case "\x1b[B":
        selectedIndex = Math.min(worktrees.length - 1, selectedIndex + 1); break
      case "k": case "\x1b[A":
        selectedIndex = Math.max(0, selectedIndex - 1); break
      case "\r":
        if (worktrees.length > 0) {
          const wt = worktrees[selectedIndex]
          if (wt) openWorktree(wt.id)
        } else {
          handleNew()
        }
        break
      case "n": handleNew(); break
      case "\t": setExpanded(); break
      case "\x1b[C": case "l": setExpanded(true); break
      case "\x1b[D": case "h": setExpanded(false); break
      case "d": handleArchive(); break
      case "z": handleSleep(); break
      case "o": handleEditorPicker(); break
      case "r": {
        const wt = worktrees[selectedIndex]
        if (wt) startInlineEdit(wt.id)
        break
      }
      case "s": handleProjectSettings(); break
      case "S": handleGlobalSettings(); break
      case "y": {
        const wt = worktrees[selectedIndex]
        if (wt) {
          copyToClipboard(wt.path)
          showToast(`Copied path: ${wt.path}`)
        }
        break
      }
    }
  }

  const toggleSidebar = () => {
    const wasHidden = sidebarHidden
    sidebarHidden = !sidebarHidden
    if (wasHidden) {
      refresh().then(() => ghostCheck())
    }
    const h = activeHandle()
    if (h) h.resize(termCols(), termRows())
    markDirty()
  }

  const ghostCheck = () => {
    for (const id of ptySvc.listActive()) {
      const lock = getLock(id)
      if (lock && lock.pid !== process.pid && isProcessAlive(lock.pid)) {
        Effect.runSync(ptySvc.kill(id))
        if (activeWorktreeId === id) {
          focus = "sidebar"
          showToast("Session taken over by another instance")
        }
      }
    }
    markDirty()
  }

  const onTerminalInput = (str: string) => {
    if (str === "\x02") {
      // Ctrl+B from terminal: if sidebar is hidden, show it (and focus it);
      // otherwise just move focus to the visible sidebar.
      if (sidebarHidden) toggleSidebar()
      focus = "sidebar"
      return
    }
    if (str === "\x0b") {
      // Codex doesn't understand Claude's MCP slash-command syntax. Paste
      // the same context-aware prompt as a user turn instead.
      const h = activeHandle()
      const ctx = activeWorktreeId ? provideContext(activeWorktreeId) : null
      if (h && ctx?.defaultCommand === "codex") {
        h.write(`\x1b[200~${buildCreatePrPrompt(ctx)}\x1b[201~`)
        // Submit separately so Codex doesn't fold Enter into the paste.
        const worktreeId = activeWorktreeId
        setTimeout(() => {
          if (worktreeId && ptySvc.get(worktreeId) === h) h.write("\r")
        }, 100)
      } else if (h) h.write("/mcp__treemux__create_pr\r")
      return
    }
    if (str === "\x0f") { handleEditorPicker(); return }
    // Ctrl+P: session panel — only swallowed when there's something to show
    // (a PR, or child worktrees), otherwise forwarded to the embedded app
    // (shell/agent history). Mirrors the conditional hotkey in the status bar.
    if (str === "\x10" && activeWorktreeId && hasSessionPanel(activeWorktreeId)) {
      openActivePR()
      return
    }
    // Shift+Up / Shift+Down = scroll terminal panel
    if (str === "\x1b[1;2A") { scrollBy(1); return }
    if (str === "\x1b[1;2B") { scrollBy(-1); return }
    // Shift+PageUp / Shift+PageDown = scroll by page
    if (str === "\x1b[5;2~") { scrollBy(termRows()); return }
    if (str === "\x1b[6;2~") { scrollBy(-termRows()); return }

    // Anything sent to the agent (typing, Enter, Backspace, arrows…) jumps
    // back to the live tail so you see its effect.
    if (currentScrollOffset() > 0) scrollToTail()
    // Submitting into an archivable worktree un-archives it. Keyed on Enter
    // rather than any keystroke so that scrolling or Ctrl-C'ing around in a
    // finished worktree doesn't spuriously light it back up.
    if (activeWorktreeId && (str === "\r" || str === "\n")) clearDoneOnUserInput(activeWorktreeId)
    const h = activeHandle()
    if (h) h.write(str)
  }

  const onModalInput = (str: string) => {
    if (str === "\x1b") {
      if (modal.type === "confirm" && modal.onCancel) { modal.onCancel(); return }
      modal = { type: "none" }
      restoreFocus()
      return
    }

    // Error modal: any key dismisses
    if (modal.type === "error") {
      modal = { type: "none" }
      restoreFocus()
      return
    }

    if (modal.type === "textarea" && str === "\x07") {
      modal.onSuggest?.()
      return
    }

    switch (modal.type) {
      case "input": {
        const v = modal.value
        const cur = Math.min(modal.cursor ?? v.length, v.length)
        const set = (value: string, cursor: number) => {
          if (modal.type === "input") modal = { ...modal, value, cursor, hints: undefined, error: undefined }
        }
        // Word boundary for Opt+←/→/Backspace: whitespace or "/" (path segments).
        const wordLeft = (i: number) => {
          let j = i
          while (j > 0 && /[\s/]/.test(v[j - 1]!)) j--
          while (j > 0 && !/[\s/]/.test(v[j - 1]!)) j--
          return j
        }
        const wordRight = (i: number) => {
          let j = i
          while (j < v.length && /[\s/]/.test(v[j]!)) j++
          while (j < v.length && !/[\s/]/.test(v[j]!)) j++
          return j
        }
        if (str === "\r") {
          modal.onSubmit(v.trim())
        } else if (str === "\x7f" || str === "\b") {
          if (cur > 0) set(v.slice(0, cur - 1) + v.slice(cur), cur - 1)
        } else if (str === "\x1b[3~") {
          set(v.slice(0, cur) + v.slice(cur + 1), cur)
        } else if (str === "\x15") {
          // Cmd+Backspace: delete to start of line
          set(v.slice(cur), 0)
        } else if (str === "\x17" || str === "\x1b\x7f") {
          // Opt+Backspace: delete previous word / path segment
          const j = wordLeft(cur)
          set(v.slice(0, j) + v.slice(cur), j)
        } else if (str === "\x1b[D" || str === "\x02") {
          set(v, Math.max(0, cur - 1))
        } else if (str === "\x1b[C" || str === "\x06") {
          set(v, Math.min(v.length, cur + 1))
        } else if (str === "\x1bb" || str === "\x1b[1;3D") {
          set(v, wordLeft(cur))
        } else if (str === "\x1bf" || str === "\x1b[1;3C") {
          set(v, wordRight(cur))
        } else if (str === "\x1b[H" || str === "\x1bOH" || str === "\x01" || str === "\x1b[1;9D") {
          set(v, 0)
        } else if (str === "\x1b[F" || str === "\x1bOF" || str === "\x05" || str === "\x1b[1;9C") {
          set(v, v.length)
        } else if (str === "\t") {
          // Tab complete (filesystem paths); list candidates when ambiguous.
          const { value, candidates } = completePath(v)
          modal = { ...modal, value, cursor: value.length, hints: candidates.length > 0 ? candidates : undefined }
        } else if (str.startsWith("\x1b")) {
          // Unhandled escape sequence (arrows, fn keys, etc.) — ignore so
          // we don't append "[A" etc. to the value.
        } else {
          // Accept typed chars AND multi-char pastes; strip control bytes. A
          // multi-line paste keeps only its first line (single-line input).
          const firstLine = str.split(/\r\n|\r|\n/).find(l => l.trim()) ?? ""
          const text = filterPrintable(firstLine)
          if (text.length > 0) set(v.slice(0, cur) + text + v.slice(cur), cur + text.length)
        }
        break
      }

      case "textarea":
        if (str === "\x04") {
          modal.onSubmit(modal.value)
        } else if (str === "\r" && str.length === 1) {
          modal = { ...modal, value: modal.value + "\n" }
        } else if (str === "\x7f") {
          modal = { ...modal, value: modal.value.slice(0, -1) }
        } else if (str === "\x15") {
          const idx = modal.value.lastIndexOf("\n")
          modal = { ...modal, value: idx >= 0 ? modal.value.slice(0, idx + 1) : "" }
        } else if (str === "\x17" || str === "\x1b\x7f") {
          const lastNl = modal.value.lastIndexOf("\n")
          const head = modal.value.slice(0, lastNl + 1)
          const tail = modal.value.slice(lastNl + 1)
          const trimmedTail = tail.replace(/\S+\s*$/, "").replace(/\s+$/, "")
          modal = { ...modal, value: head + trimmedTail }
        } else if (str.startsWith("\x1b") && str !== "\x1b") {
          // Unhandled escape sequence — ignore.
        } else {
          // Accept typed chars AND pastes. Preserve \n, normalize \r\n→\n,
          // strip other control bytes (including bare \r which would submit).
          const text = str
            .replace(/\r\n?/g, "\n")
            .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "")
          if (text.length > 0) {
            modal = { ...modal, value: modal.value + text }
          }
        }
        break

      case "select":
        if (str === "\r") {
          modal.onSelect(modal.options[modal.selectedIndex]!)
        } else if (str === "j" || str === "\x1b[B") {
          modal = { ...modal, selectedIndex: Math.min(modal.options.length - 1, modal.selectedIndex + 1) }
        } else if (str === "k" || str === "\x1b[A") {
          modal = { ...modal, selectedIndex: Math.max(0, modal.selectedIndex - 1) }
        } else if (str === "d" && modal.onDelete && modal.selectedIndex < (modal.deletableCount ?? modal.options.length)) {
          modal.onDelete(modal.selectedIndex)
        } else {
          const action = modal.keys?.find(k => k.key === str)
          if (action) action.run(modal.selectedIndex)
        }
        break

      case "confirm": {
        const cancel = modal.onCancel
        const dismiss = () => {
          if (cancel) cancel()
          else { modal = { type: "none" }; focus = "sidebar" }
        }
        if (modal.choice) {
          if (str === "\x1b[C" || str === "\x1b[D" || str === "\t" || str === "h" || str === "l") {
            modal = { ...modal, choice: modal.choice === "yes" ? "no" : "yes" }
          } else if (str === "\r") {
            if (modal.choice === "yes") modal.onConfirm()
            else dismiss()
          } else if (str === "y" || str === "Y") modal.onConfirm()
          else if (str === "n" || str === "N") dismiss()
        } else {
          if (str === "y" || str === "Y") modal.onConfirm()
          else if (str === "n" || str === "N") dismiss()
        }
        break
      }

      case "editor-picker":
        if (str === "\r") {
          const editor = availableEditors[modal.selectedIndex]!
          const wtId = modal.worktreeId
          modal = { type: "none" }
          restoreFocus()
          const wt = worktrees.find(w => w.id === wtId)
          if (wt) openEditor(editor, wt.path)
        } else if (str === "j" || str === "\x1b[B") {
          modal = { ...modal, selectedIndex: Math.min(availableEditors.length - 1, modal.selectedIndex + 1) }
        } else if (str === "k" || str === "\x1b[A") {
          modal = { ...modal, selectedIndex: Math.max(0, modal.selectedIndex - 1) }
        }
        break
    }
  }

  // --- Initialize ---

  // Purge locks left by crashed instances.
  const staleLocks = dbSvc.db.query("SELECT worktree_id, pid, pty_pid FROM worktree_locks").all() as { worktree_id: string; pid: number; pty_pid: number }[]
  for (const lock of staleLocks) {
    if (!isProcessAlive(lock.pid)) {
      if (lock.pty_pid > 0 && isProcessAlive(lock.pty_pid)) killProcess(lock.pty_pid)
      dbSvc.db.query("DELETE FROM worktree_locks WHERE worktree_id = ?").run(lock.worktree_id)
    }
  }

  await refresh()
  hydrateMcpState()
  availableEditors = detectEditors()

  // Wire the MCP server into app state. Per-client config is installed lazily
  // on first spawn of each client (see ensureClientConfigured).
  mcpSvc.onEvent(handleMcpEvent)
  mcpSvc.setContextProvider(provideContext)
  mcpSvc.setWorktreeCreator(handleCreateWorktreeRequest)

  // Mouse reporting is enabled lazily based on focus — see syncMouseMode.
  // We never want it on while the user is interacting with the embedded
  // terminal, because it hijacks drag-to-select and Cmd+Click on URLs.
  // CSI = 0 u: clear kitty keyboard flags a previous program may have left on.
  process.stdout.write(ALT_SCREEN_ON + BPASTE_ON + "\x1b[=0u")
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
  }
  process.stdin.resume()
  process.stdin.on("data", onInput)

  process.stdout.on("resize", () => {
    const h = activeHandle()
    if (h) h.resize(termCols(), termRows())
    markDirty()
  })

  if (projects.length === 0) {
    startOnboarding()
  } else if (worktrees.length > 0) {
    // Restore the previously-active worktree if it still exists. Otherwise
    // pick the most-recently-updated worktree.
    const lastId = getSetting(SETTING_LAST_ACTIVE)
    const restored = lastId && worktrees.find(w => w.id === lastId)
    if (restored) {
      selectedIndex = worktrees.findIndex(w => w.id === restored.id)
      openWorktree(restored.id)
    } else {
      activeWorktreeId = worktrees[0]!.id
    }
  }

  // PTY data triggers paint() directly via onData, so this loop is mostly a
  // fallback (spinner animation, time-based UI like toast expiry, off-screen
  // worktrees that still need their dirty flag cleared eventually).
  const paintLoop = setInterval(paint, 16)
  paint()

  // Background poll: re-fetch PR info every 30s so newly opened PRs show up
  // without needing a manual refresh.
  setInterval(() => { fetchAllPRs() }, 30 * 1000)

  // Worktrees/projects can change behind our back: `treemux worktree add` from
  // a shell, or another treemux instance sharing the DB. Poll a cheap
  // fingerprint and refresh when it moves. sort_order is left out on purpose:
  // applyView persists it on every refresh, which would loop.
  const dbFingerprint = (): string => {
    const w = dbSvc.db.query(
      "SELECT group_concat(id || ':' || updated_at || ':' || status || ':' || display_name || ':' || branch_name, '|') AS f FROM (SELECT * FROM worktrees ORDER BY id)",
    ).get() as { f: string | null } | null
    const p = dbSvc.db.query(
      "SELECT group_concat(id || ':' || updated_at, '|') AS f FROM (SELECT * FROM projects ORDER BY id)",
    ).get() as { f: string | null } | null
    return `${w?.f ?? ""}#${p?.f ?? ""}`
  }
  let lastFingerprint = dbFingerprint()
  let syncing = false
  setInterval(() => {
    if (syncing || !running) return
    let fp: string
    try { fp = dbFingerprint() } catch { return }
    if (fp === lastFingerprint) return
    syncing = true
    refresh()
      .then(() => { hydrateMcpState(); lastFingerprint = dbFingerprint(); markDirty() })
      .catch(() => {})
      .finally(() => { syncing = false })
  }, 1500)

  // Memory sampling. One `ps` call per tick aggregates each PTY's whole
  // session (agent + any spawned helpers, incl. ones reparented away and ones
  // outliving the terminal that started them), splits out the subprocess
  // portion, and adds treemux's own usage. See utils/memory.ts.
  const sampleAndStoreMemory = async () => {
    const live = new Map<string, number>()
    for (const id of ptySvc.listActive()) {
      const h = ptySvc.get(id)
      if (h) live.set(id, h.pid)
    }
    const roots = new Map<string, WorktreeRoots>()
    for (const [id, closed] of ptySessions) {
      roots.set(id, { livePid: live.get(id) ?? null, closed })
    }
    for (const [id, pid] of live) {
      if (!roots.has(id)) roots.set(id, { livePid: pid, closed: [] })
    }
    // Nothing has ever been spawned — the readout isn't on screen anyway, so
    // don't pay for a `ps` every couple of seconds.
    if (roots.size === 0) {
      if (memoryTotal !== 0) {
        memoryByWorktree = new Map()
        memorySubprocByWorktree = new Map()
        memorySelf = 0
        memoryTotal = 0
        markDirty()
      }
      return
    }
    try {
      const sample = await sampleMemory(roots)
      memoryByWorktree = sample.perWorktree
      memorySubprocByWorktree = sample.subprocByWorktree
      memorySelf = sample.selfBytes
      memoryTotal = sample.total
      markDirty()
    } catch { /* ignore */ }
  }
  void sampleAndStoreMemory()
  setInterval(() => { void sampleAndStoreMemory() }, 2000)

  process.on("SIGINT", quit)
  process.on("SIGTERM", quit)
}
