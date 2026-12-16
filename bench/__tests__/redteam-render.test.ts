// Red-team findings for rendering, layout and input routing. Each test here
// encodes the EXPECTED behaviour and currently fails against src/.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { type Bench, cli, Keys, makeRepo, makeSandbox, type Sandbox, withBench } from "../harness.js"

const T = 30000
// Wide enough that the sidebar-focus status bar does not wrap (see the
// status-bar test) so other findings are isolated from that one.
const WIDE = 160

/** Register a project and seed `names.length` worktrees straight into the DB. */
function seed(sb: Sandbox, names: string[], project = "alpha"): string[] {
  const repo = makeRepo(sb, project)
  const r = cli(sb, "project", "add", "--name", project, "--repo", repo)
  if (r.code !== 0) throw new Error(r.stderr)
  const db = new Database(sb.dbPath)
  const { id: pid } = db.query("SELECT id FROM projects WHERE name = ?").get(project) as { id: string }
  const ids: string[] = []
  names.forEach((name, i) => {
    const id = `wt-${i}`
    const p = join(sb.home, "wts", name.replace(/[^a-z0-9-]/gi, "_") || `w${i}`)
    mkdirSync(p, { recursive: true })
    db.query("INSERT INTO worktrees (id, project_id, branch_name, path, display_name, sort_order) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, pid, `br-${i}`, p, name, i)
    ids.push(id)
  })
  db.close()
  return ids
}

const wtNames = (n: number) => Array.from({ length: n }, (_, i) => `wt-${String(i).padStart(2, "0")}`)

function cursorHidden(b: Bench): boolean {
  return !!(b.handle.terminal as any)._core.coreService.isCursorHidden
}

// Stub agent that reports every raw byte it receives (no line discipline).
const RAW_ECHO = `stty raw -echo; echo RAW-READY; while IFS= read -r -s -n1 c; do printf '<%s>' "$(printf '%s' "$c" | od -An -tx1 | tr -d ' \\n')"; done`

test("status bar never wraps/scrolls the screen at common widths (100 cols, sidebar focus)", async () => {
  const sb = makeSandbox()
  seed(sb, wtNames(2))
  await withBench({ sandbox: sb, cols: 100, rows: 20 }, async (b) => {
    await b.settle(300)
    // Header must still be on row 0 and the status bar must be a single line.
    expect(b.lines()[0]).toContain("treemux")
    expect(b.lines()[19]).toContain("Enter")
  })
  sb.cleanup()
}, T)

test("very narrow terminal with sidebar visible does not crash (25x10)", async () => {
  const sb = makeSandbox()
  seed(sb, wtNames(2))
  await withBench({ sandbox: sb, cols: 120, rows: 30 }, async (b) => {
    await b.settle(200)
    b.resize(25, 10)
    await Bun.sleep(400)
    b.resize(120, 30)
    await b.settle(300)
    // App must still be alive and painting.
    expect(b.screen()).toContain("treemux")
    await b.send("j")
    await b.settle()
    expect(b.screen()).toContain("wt-01")
  })
  sb.cleanup()
}, T)

test("sidebar click maps to the clicked row after the list has scrolled", async () => {
  const sb = makeSandbox()
  seed(sb, wtNames(12))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    for (let i = 0; i < 10; i++) { await b.send("j"); await b.settle(60) }
    await b.settle()
    // List has scrolled: row 3 (1-based) now shows wt-03, not wt-00.
    const top = b.lines()[2]!
    expect(top).toContain("wt-03")
    await b.send(Keys.click(8, 3))
    await b.settle(300)
    // Detail bar reflects the opened/selected worktree.
    expect(b.lines()[18]).toContain("wt-03")
  })
  sb.cleanup()
}, T)

test("double-click on a sidebar row starts inline rename", async () => {
  const sb = makeSandbox()
  seed(sb, wtNames(3))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    await b.send(Keys.click(8, 5)) // wt-01
    await b.send(Keys.click(8, 5))
    await b.settle(300)
    // Sidebar should still be visible with a rename in progress: typing
    // replaces/extends the name in the sidebar.
    await b.send(Keys.cmdBackspace)
    await b.type("renamed")
    await b.settle()
    expect(b.screen()).toContain("treemux")
    expect(b.lines()[4]).toContain("renamed")
  })
  sb.cleanup()
}, T)

test("inline-rename cursor sits on the edited row when the sidebar is scrolled", async () => {
  const sb = makeSandbox()
  seed(sb, wtNames(12))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    for (let i = 0; i < 10; i++) { await b.send("j"); await b.settle(60) }
    await b.send("r")
    await b.settle()
    await b.frame()
    // Search the sidebar only (the panel placeholder also shows the name).
    const y = b.lines().findIndex(l => l.slice(0, 31).includes("wt-10"))
    const row = { x: b.lines()[y]!.indexOf("wt-10"), y }
    expect(row).not.toBeNull()
    expect(cursorHidden(b)).toBe(false)
    expect(b.cursor().y).toBe(row.y)
    expect(b.cursor().x).toBe(row.x + "wt-10".length)
  })
  sb.cleanup()
}, T)

test("inline-rename cursor stays inside the sidebar for long (truncated) names", async () => {
  const sb = makeSandbox()
  seed(sb, ["a-really-long-worktree-name-that-will-not-fit-in-the-sidebar"])
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("a-really")
    await b.send("r")
    await b.settle()
    expect(b.cursor().y).toBe(2)
    expect(b.cursor().x).toBeLessThan(30) // sidebar is 30 cols wide
  })
  sb.cleanup()
}, T)

test("input-modal cursor sits right after the '> ' prompt (onboarding, even rows)", async () => {
  await withBench({ cols: 100, rows: 30 }, async (b) => {
    await b.waitFor("Local path to git repo")
    await b.type("abc")
    await b.settle()
    const p = b.find("> abc")!
    expect(p).not.toBeNull()
    expect(b.cursor()).toEqual({ x: p.x + 5, y: p.y })
  })
}, T)

test("Ctrl+C in terminal focus reaches the agent (SIGINT), not a quit prompt", async () => {
  const sb = makeSandbox({
    claude: `trap 'echo GOT-SIGINT' INT; echo AGENT-READY; while true; do read -r line && echo "claude got: $line"; done`,
  })
  seed(sb, wtNames(1))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    await b.send(Keys.enter)
    await b.waitFor("AGENT-READY")
    await b.send(Keys.ctrl("c"))
    await b.settle(300)
    expect(b.screen()).not.toContain("Quit treemux")
    expect(b.screen()).toContain("GOT-SIGINT")
  })
  sb.cleanup()
}, T)

test("paste into an agent that did not enable bracketed paste arrives without ESC[200~ markers", async () => {
  const sb = makeSandbox({
    claude: `echo AGENT-READY; while IFS= read -r line; do printf 'got=%q\\n' "$line"; done`,
  })
  seed(sb, wtNames(1))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    await b.send(Keys.enter)
    await b.waitFor("AGENT-READY")
    await b.send(Keys.paste("hello"), Keys.enter)
    await b.waitFor("got=")
    expect(b.screen()).toContain("got=hello")
  })
  sb.cleanup()
}, T)

test("two Up keypresses at key-repeat speed both reach the agent", async () => {
  const sb = makeSandbox({ claude: RAW_ECHO })
  seed(sb, wtNames(1))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    await b.send(Keys.enter)
    await b.waitFor("RAW-READY")
    // b.send waits 40ms between chunks — typical OS auto-repeat is ~30-35ms,
    // so this is slower than holding the key down.
    await b.send(Keys.up, Keys.up)
    await b.send("x")
    await b.settle(300)
    // ESC [ A ESC [ A x
    expect(b.screen()).toContain("<1b><5b><41><1b><5b><41><78>")
  })
  sb.cleanup()
}, T)

test("a single Up keypress reaches the agent (control)", async () => {
  const sb = makeSandbox({ claude: RAW_ECHO })
  seed(sb, wtNames(1))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    await b.send(Keys.enter)
    await b.waitFor("RAW-READY")
    await b.send(Keys.up)
    await b.settle(300)
    expect(b.screen()).toContain("<1b><5b><41>")
  })
  sb.cleanup()
}, T)

test("agent-hidden cursor (?25l) stays hidden in terminal focus", async () => {
  const sb = makeSandbox({ claude: `printf '\\033[?25l'; echo HIDDEN-CURSOR-AGENT; cat >/dev/null` })
  seed(sb, wtNames(1))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    await b.send(Keys.enter)
    await b.waitFor("HIDDEN-CURSOR-AGENT")
    await b.settle(200)
    expect(cursorHidden(b)).toBe(true)
  })
  sb.cleanup()
}, T)

test("F-keys are ignored during inline rename (keys keep going to the editor)", async () => {
  const sb = makeSandbox()
  seed(sb, wtNames(2))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    await b.send("r")
    await b.send(Keys.f(2))
    await b.type("-x")
    await b.send(Keys.enter)
    await b.waitFor("wt-00-x")
    expect(b.screen()).not.toContain("FAKE-CLAUDE ready")
  })
  sb.cleanup()
}, T)

test("F-keys are ignored while a modal is open (modal keeps focus)", async () => {
  const sb = makeSandbox()
  seed(sb, wtNames(2))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    await b.send("d") // "Archive worktree" confirm modal
    await b.waitFor("Archive")
    await b.send(Keys.f(2))
    await b.settle()
    expect(b.screen()).toContain("Archive")
    expect(b.screen()).not.toContain("FAKE-CLAUDE ready")
  })
  sb.cleanup()
}, T)

test("Enter while scrolled back snaps the panel to the live tail", async () => {
  const sb = makeSandbox({
    claude: `for i in $(seq 1 80); do echo "line $i"; done; while IFS= read -r line; do echo "claude got: $line"; done`,
  })
  seed(sb, wtNames(1))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    await b.send(Keys.enter)
    await b.waitFor("line 80")
    for (let i = 0; i < 5; i++) await b.send(Keys.shiftUp)
    await b.waitFor("SCROLL -5")
    await b.send(Keys.enter)
    await b.settle(300)
    expect(b.screen()).not.toContain("SCROLL -")
  })
  sb.cleanup()
}, T)

test("terminal-focus status bar does not wrap at narrow widths (60 cols)", async () => {
  const sb = makeSandbox({ claude: `echo SHORT-BANNER; cat >/dev/null` })
  seed(sb, wtNames(1))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    await b.send(Keys.enter)
    await b.waitFor("SHORT-BANNER")
    b.resize(60, 20)
    await b.settle(400)
    expect(b.lines()[0]).toContain("SHORT-BANNER")
    expect(b.lines()[19]).toContain("Ctrl+B")
  })
  sb.cleanup()
}, T)

test("sidebar keys coalesced into one stdin read are not silently dropped", async () => {
  const sb = makeSandbox()
  seed(sb, wtNames(4))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    await b.send("jj") // two fast keypresses delivered in one read
    await b.settle()
    expect(b.lines()[18]).toContain("wt-02")
  })
  sb.cleanup()
}, T)

test("several SGR wheel events delivered in one read all scroll the panel", async () => {
  const sb = makeSandbox({
    claude: `for i in $(seq 1 80); do echo "line $i"; done; cat >/dev/null`,
  })
  seed(sb, wtNames(1))
  await withBench({ sandbox: sb, cols: WIDE, rows: 20 }, async (b) => {
    await b.waitFor("wt-00")
    await b.send(Keys.enter)
    await b.waitFor("line 80")
    await b.send(Keys.ctrl("b")) // show sidebar → sidebar focus, mouse reporting on
    await b.settle()
    const w = Keys.wheelUp(80, 5)
    await b.send(w + w + w) // fast wheel: 3 notches coalesced in one stdin read
    await b.settle()
    expect(b.screen()).toContain("SCROLL -9")
  })
  sb.cleanup()
}, T)
