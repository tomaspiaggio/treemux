import { realpathSync } from "node:fs"
// Red-team findings for modals and text input. Every test here is expected to
// FAIL against the current src/ — each one pins a real bug. See the report in
// the PR/thread for repro details and likely source locations.
import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { Bench, Keys, cli, makeRepo, makeSandbox, withBench, type Sandbox } from "../harness.js"

const T = 30000

const cursorHidden = (b: Bench): boolean =>
  (b.handle.terminal as any)._core.coreService.isCursorHidden

/** Register project "alpha", create a worktree from the picker, return to sidebar focus. */
async function withWorktree(
  opts: { cols?: number; rows?: number },
  fn: (b: Bench, sb: Sandbox) => Promise<void>,
) {
  const sb = makeSandbox()
  try {
    cli(sb, "project", "add", "--name", "alpha", "--repo", makeRepo(sb, "alpha"))
    await withBench({ ...opts, sandbox: sb }, async (b) => {
      await b.send("n")
      await b.waitFor("Select project")
      await b.send(Keys.enter)
      await b.waitFor("FAKE-CLAUDE", 10000)
      await b.send(Keys.ctrl("b"))
      await b.waitFor("[+ New]")
      await b.settle()
      await fn(b, sb)
    })
  } finally {
    sb.cleanup()
  }
}

/** Text start column of the "> value" line in an input modal. */
function inputTextPos(b: Bench) {
  const p = b.find("│  > ")
  if (!p) throw new Error("input line not found")
  return { x: p.x + 5, y: p.y }
}

// ---------------------------------------------------------------- input cursor

test("input cursor sits on the text row in the Project name step (no Tab involved)", async () => {
  const sb = makeSandbox()
  const repo = makeRepo(sb, "alpha")
  try {
    await withBench({ sandbox: sb, cols: 100, rows: 30 }, async (b) => {
      await b.waitFor("Local path")
      await b.type(repo)
      await b.settle()
      await b.send(Keys.enter)
      await b.waitFor("Project name")
      await b.settle()
      const p = inputTextPos(b)
      expect(b.cursor()).toEqual({ x: p.x + "alpha".length, y: p.y })
    })
  } finally { sb.cleanup() }
}, T)

test("input cursor accounts for wide (CJK/emoji) characters", async () => {
  await withBench({ cols: 60, rows: 15 }, async (b) => {
    await b.waitFor("Local path")
    await b.type("日本語🎉abc")
    await b.settle()
    const p = inputTextPos(b)
    // 日本語 = 6 cells, 🎉 = 2 cells, abc = 3 cells
    expect(b.cursor().x).toBe(p.x + 11)
  })
}, T)

// ---------------------------------------------------------------- input editing

test("Opt+Backspace (ESC DEL) deletes the last path segment in the input", async () => {
  await withBench({ cols: 100, rows: 30 }, async (b) => {
    await b.waitFor("Local path")
    await b.type("~/code/foo")
    await b.send(Keys.optBackspace)
    await b.settle()
    expect(b.screen()).not.toContain("~/code/foo")
    expect(b.screen()).toContain("> ~/code")
  })
}, T)

test("Left arrow moves the caret so typing inserts mid-string", async () => {
  await withBench({ cols: 100, rows: 30 }, async (b) => {
    await b.waitFor("Local path")
    await b.type("abc")
    await b.send(Keys.left)
    await b.type("X")
    await b.settle()
    expect(b.screen()).toContain("> abXc")
  })
}, T)

test("multiline paste into a single-line input does not glue lines together", async () => {
  await withBench({ cols: 100, rows: 30 }, async (b) => {
    await b.waitFor("Local path")
    await b.send(Keys.paste("/a/b\n/c/d"))
    await b.settle()
    expect(b.screen()).not.toContain("/a/b/c/d")
  })
}, T)

// ---------------------------------------------------------------- overflow

test("long input value stays inside the modal border on a narrow terminal", async () => {
  await withBench({ cols: 60, rows: 15 }, async (b) => {
    await b.waitFor("Local path")
    await b.type("/" + "x".repeat(80))
    await b.settle()
    const top = b.find("╮")!
    const p = inputTextPos(b)
    expect(b.cellAt(top.x, p.y)?.char).toBe("│")
    expect(b.lines()[p.y]!.slice(top.x + 1).trim()).toBe("")
  })
}, T)

test("onboarding title fits inside the modal on a 60-col terminal", async () => {
  await withBench({ cols: 60, rows: 15 }, async (b) => {
    await b.waitFor("Local path")
    await b.settle()
    const top = b.find("╮")!
    // Title row must end with the right border, and must not wrap into the next row.
    expect(b.cellAt(top.x, top.y + 1)?.char).toBe("│")
    expect(b.lines()[top.y + 2]!.startsWith("~")).toBe(false)
  })
}, T)

test("project picker keeps the selection visible on a small terminal", async () => {
  const sb = makeSandbox()
  try {
    for (let i = 0; i < 12; i++) cli(sb, "project", "add", "--name", `proj${i}`, "--repo", makeRepo(sb, `p${i}`))
    await withBench({ sandbox: sb, cols: 60, rows: 15 }, async (b) => {
      await b.send("n")
      await b.waitFor("Select project")
      for (let i = 0; i < 12; i++) await b.send(Keys.down)
      await b.settle()
      // Selection is now on "+ New project…", the last option.
      expect(b.screen()).toContain("+ New project")
    })
  } finally { sb.cleanup() }
}, T)

test("long project names stay inside the project picker border", async () => {
  const sb = makeSandbox()
  try {
    const name = "a-really-long-project-name-that-is-wider-than-the-modal-box-xyz"
    cli(sb, "project", "add", "--name", name, "--repo", makeRepo(sb, "alpha"))
    await withBench({ sandbox: sb, cols: 100, rows: 30 }, async (b) => {
      await b.send("n")
      await b.waitFor("Select project")
      await b.settle()
      const top = b.find("╮")!
      const row = b.find("a-really-long")!
      expect(b.lines()[row.y]!.slice(top.x + 1).trim()).toBe("")
    })
  } finally { sb.cleanup() }
}, T)

test("tall setup-scripts textarea keeps the save/cancel hint on screen", async () => {
  const sb = makeSandbox()
  try {
    cli(sb, "project", "add", "--name", "alpha", "--repo", makeRepo(sb, "alpha"))
    await withBench({ sandbox: sb, cols: 80, rows: 16 }, async (b) => {
      await b.send("S")
      await b.waitFor("Global defaults")
      await b.send(Keys.down, Keys.enter)
      await b.waitFor("Ctrl+D save")
      await b.send(Keys.paste(Array.from({ length: 12 }, (_, i) => `line${i + 1}`).join("\n")))
      await b.settle()
      expect(b.screen()).toContain("Ctrl+D save")
    })
  } finally { sb.cleanup() }
}, T)

test("sidebar status bar does not wrap and scroll the screen at 100 cols", async () => {
  const sb = makeSandbox()
  try {
    cli(sb, "project", "add", "--name", "alpha", "--repo", makeRepo(sb, "alpha"))
    await withBench({ sandbox: sb, cols: 100, rows: 30 }, async (b) => {
      await b.waitFor("n new")
      await b.settle()
      expect(b.lines()[0]).toContain("treemux")
    })
  } finally { sb.cleanup() }
}, T)

test("textarea shows a cursor", async () => {
  const sb = makeSandbox()
  try {
    cli(sb, "project", "add", "--name", "alpha", "--repo", makeRepo(sb, "alpha"))
    await withBench({ sandbox: sb, cols: 100, rows: 30 }, async (b) => {
      await b.send("S")
      await b.waitFor("Global defaults")
      await b.send(Keys.down, Keys.enter)
      await b.waitFor("Ctrl+D save")
      await b.type("echo hi")
      await b.settle()
      expect(cursorHidden(b)).toBe(false)
    })
  } finally { sb.cleanup() }
}, T)

// ---------------------------------------------------------------- onboarding validation

test("onboarding stores a relative repo path as an absolute path", async () => {
  const sb = makeSandbox()
  const repo = makeRepo(sb, "alpha") // $HOME/code/alpha; treemux runs with cwd=$HOME
  try {
    await withBench({ sandbox: sb, cols: 100, rows: 30 }, async (b) => {
      await b.waitFor("Local path")
      await b.type("code/alpha")
      await b.settle()
      await b.send(Keys.enter)
      await b.waitFor("Project name", 10000)
      await b.send(Keys.enter)
      await b.waitFor("Default command", 10000)
      await b.send(Keys.enter)
      await b.waitFor("Setup scripts")
      await b.send(Keys.ctrl("d"))
      await b.waitFor("FAKE-CLAUDE", 10000)
    })
    const out = cli(sb, "project", "list").stdout
    expect(out).toContain(`Repo: ${realpathSync(repo)}`)
  } finally { sb.cleanup() }
}, T)

test("onboarding rejects an empty repo path at the first step", async () => {
  const sb = makeSandbox()
  // treemux's cwd ($HOME) is itself a git repo, so "" resolves to it.
  execFileSync("git", ["init", "-q"], { cwd: sb.home })
  execFileSync("git", ["-c", "user.name=b", "-c", "user.email=b@b", "commit", "-q", "--allow-empty", "-m", "i"], { cwd: sb.home })
  try {
    await withBench({ sandbox: sb, cols: 100, rows: 30 }, async (b) => {
      await b.waitFor("Local path")
      await b.send(Keys.enter)
      await b.settle()
      expect(b.screen()).not.toContain("Project name")
    })
  } finally { sb.cleanup() }
}, T)

test("duplicate project name is rejected at the name step, without a raw SQLite error", async () => {
  const sb = makeSandbox()
  try {
    cli(sb, "project", "add", "--name", "alpha", "--repo", makeRepo(sb, "alpha"))
    const beta = makeRepo(sb, "beta")
    await withBench({ sandbox: sb, cols: 100, rows: 30 }, async (b) => {
      await b.send("n")
      await b.waitFor("Select project")
      await b.send(Keys.down, Keys.enter)
      await b.waitFor("Local path")
      await b.type(beta)
      await b.settle()
      await b.send(Keys.enter)
      await b.waitFor("Project name")
      await b.send(Keys.cmdBackspace)
      await b.type("alpha")
      await b.settle()
      await b.send(Keys.enter)
      // Rejected right at the name step, before the rest of onboarding.
      await b.waitFor('A project named "alpha" already exists')
      expect(b.screen()).toContain("Project name")
      expect(b.screen()).not.toContain("SQLiteError")
      expect(b.screen()).not.toContain("UNIQUE constraint")
    })
  } finally { sb.cleanup() }
}, T)

// ---------------------------------------------------------------- focus / input leaks

test("Esc from a sidebar-opened modal returns focus to the sidebar, not the agent", async () => {
  await withWorktree({ cols: 140, rows: 24 }, async (b) => {
    await b.send("s")
    await b.waitFor("Settings for project")
    await b.send(Keys.esc)
    await b.settle()
    // Still in the sidebar: the sidebar shortcuts are shown and "d" opens archive.
    expect(b.screen()).toContain("n new")
    await b.send("d")
    await b.settle()
    expect(b.screen()).toContain("Archive worktree")
    expect(b.screen()).not.toContain("claude got: d")
  })
}, T)

test("F-keys are ignored while a confirm modal is open", async () => {
  await withWorktree({ cols: 140, rows: 24 }, async (b) => {
    await b.send("d")
    await b.waitFor("Archive worktree")
    await b.send(Keys.f(1))
    await b.settle()
    // The worktree must not be opened (sidebar hidden) behind the modal.
    expect(b.screen()).toContain("[+ New]")
  })
}, T)

test("mouse clicks don't act on sidebar rows behind a modal", async () => {
  await withWorktree({ cols: 140, rows: 24 }, async (b) => {
    await b.send("d")
    await b.waitFor("Archive worktree")
    const row = b.find(/ 1 {3}\S/)!
    await b.send(Keys.click(row.x + 6, row.y + 1))
    await b.settle()
    expect(b.screen()).toContain("[+ New]")
  })
}, T)

// ---------------------------------------------------------------- inline rename

test("inline rename cursor stays inside the sidebar for long names", async () => {
  await withWorktree({ cols: 140, rows: 24 }, async (b) => {
    await b.send("r")
    await b.send(Keys.cmdBackspace)
    await b.type("a-very-long-worktree-name-that-overflows")
    await b.settle()
    expect(b.cursor().x).toBeLessThan(30)
  })
}, T)

// ---------------------------------------------------------------- coalesced input

test("keystrokes that arrive in one read (text + Enter) are not dropped", async () => {
  // A busy event loop (or a fast typist / automation) can deliver several
  // keys in one stdin chunk. "abc\r" must type abc AND submit.
  const sb = makeSandbox()
  const repo = makeRepo(sb, "alpha")
  try {
    await withBench({ sandbox: sb, cols: 100, rows: 30 }, async (b) => {
      await b.waitFor("Local path")
      await b.send(repo + "\r")
      await b.settle()
      expect(b.screen()).toContain("Project name")
    })
  } finally { sb.cleanup() }
}, T)
