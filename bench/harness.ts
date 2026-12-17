// PTY test bench: runs the real treemux TUI inside a pseudo-terminal with an
// isolated HOME and DB, feeds it keystrokes, and reads the rendered screen +
// cursor back through @xterm/headless. Agents (claude/codex/gh) are stubbed on
// PATH so nothing talks to the network or a model.
import { Effect } from "effect"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { PtyService, PtyServiceLive, type PtyHandle } from "../src/services/PtyService.js"

const ROOT = resolve(import.meta.dir, "..")

export const Keys = {
  enter: "\r",
  tab: "\t",
  esc: "\x1b",
  backspace: "\x7f",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  home: "\x1b[H",
  end: "\x1b[F",
  shiftUp: "\x1b[1;2A",
  shiftDown: "\x1b[1;2B",
  optBackspace: "\x1b\x7f",
  cmdBackspace: "\x15",
  ctrl: (c: string) => String.fromCharCode(c.toUpperCase().charCodeAt(0) - 64),
  paste: (s: string) => `\x1b[200~${s}\x1b[201~`,
  f: (n: number) => ["\x1bOP", "\x1bOQ", "\x1bOR", "\x1bOS", "\x1b[15~", "\x1b[17~", "\x1b[18~", "\x1b[19~", "\x1b[20~"][n - 1]!,
  // SGR mouse click at 1-based col/row
  click: (col: number, row: number) => `\x1b[<0;${col};${row}M\x1b[<0;${col};${row}m`,
  wheelUp: (col: number, row: number) => `\x1b[<64;${col};${row}M`,
  wheelDown: (col: number, row: number) => `\x1b[<65;${col};${row}M`,
} as const

export interface LaunchOptions {
  cols?: number
  rows?: number
  args?: string[]
  /** Extra env vars for treemux. */
  env?: Record<string, string>
  /** Override stub scripts (name -> bash body). Defaults stub claude/codex/opencode/gh. */
  stubs?: Record<string, string>
  /** Reuse an existing sandbox (HOME) — e.g. to test restart/session restore. */
  sandbox?: Sandbox
}

export interface Sandbox {
  home: string
  bin: string
  dbPath: string
  cleanup(): void
}

const DEFAULT_STUBS: Record<string, string> = {
  // Fake agent: prints a banner, echoes every line typed, logs argv.
  // Headless calls (-p, e.g. setup-script suggestions) answer with nothing.
  claude: `if [ "$1" = "-p" ]; then exit 0; fi; echo "$@" >> "$HOME/claude-argv.log"; echo "FAKE-CLAUDE ready"; while IFS= read -r line; do echo "claude got: $line"; done`,
  codex: `echo "$@" >> "$HOME/codex-argv.log"; echo "FAKE-CODEX ready"; while IFS= read -r line; do echo "codex got: $line"; done`,
  opencode: `echo "FAKE-OPENCODE ready"; while IFS= read -r line; do echo "opencode got: $line"; done`,
  gh: `exit 0`,
}

export function makeSandbox(stubs: Record<string, string> = {}): Sandbox {
  const home = mkdtempSync(join(tmpdir(), "treemux-bench-"))
  const bin = join(home, "bin")
  mkdirSync(bin)
  for (const [name, body] of Object.entries({ ...DEFAULT_STUBS, ...stubs })) {
    const p = join(bin, name)
    writeFileSync(p, `#!/bin/bash\n${body}\n`)
    chmodSync(p, 0o755)
  }
  return {
    home, bin, dbPath: join(home, ".treemux", "treemux.db"),
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  }
}

/** Create a git repo under the sandbox. Defaults: one commit, no remote. */
export function makeRepo(
  sandbox: Sandbox,
  name: string,
  opts: { commit?: boolean; files?: Record<string, string>; branch?: string; withOrigin?: boolean } = {},
): string {
  const dir = join(sandbox.home, "code", name)
  mkdirSync(dir, { recursive: true })
  const git = (cwd: string, ...a: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=bench", "-c", "user.email=b@b", ...a], { cwd })
    if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`)
  }
  git(dir, "init", "-q", "-b", opts.branch ?? "main")
  for (const [f, c] of Object.entries(opts.files ?? {})) writeFileSync(join(dir, f), c)
  if (opts.commit ?? true) {
    git(dir, "add", "-A")
    git(dir, "commit", "-q", "--allow-empty", "-m", "init")
  }
  if (opts.withOrigin) {
    const origin = join(sandbox.home, "remotes", `${name}.git`)
    mkdirSync(origin, { recursive: true })
    git(origin, "init", "-q", "--bare")
    git(dir, "remote", "add", "origin", origin)
    git(dir, "push", "-q", "-u", "origin", opts.branch ?? "main")
    git(dir, "remote", "set-head", "origin", "-a")
  }
  return dir
}

export class Bench {
  constructor(
    readonly handle: PtyHandle,
    readonly sandbox: Sandbox,
    private readonly ownsSandbox: boolean,
  ) {}

  get cols() { return this.handle.terminal.cols }
  get rows() { return this.handle.terminal.rows }

  /** Visible viewport lines (trailing spaces trimmed). */
  lines(): string[] {
    const buf = this.handle.terminal.buffer.active
    return Array.from({ length: this.rows }, (_, i) =>
      buf.getLine(buf.viewportY + i)?.translateToString(true) ?? "")
  }

  screen(): string { return this.lines().join("\n") }

  /** 0-based cursor position within the viewport. */
  cursor(): { x: number; y: number } {
    const buf = this.handle.terminal.buffer.active
    return { x: buf.cursorX, y: buf.cursorY }
  }

  /** Character under/at a viewport cell. */
  cellAt(x: number, y: number) {
    const buf = this.handle.terminal.buffer.active
    const cell = buf.getLine(buf.viewportY + y)?.getCell(x)
    return cell ? { char: cell.getChars(), inverse: !!cell.isInverse(), fg: cell.getFgColor(), bg: cell.getBgColor() } : null
  }

  /** Locate the first occurrence of text on screen (0-based). */
  find(text: string | RegExp): { x: number; y: number } | null {
    const ls = this.lines()
    for (let y = 0; y < ls.length; y++) {
      const m = typeof text === "string" ? ls[y]!.indexOf(text) : ls[y]!.search(text)
      if (m >= 0) return { x: m, y }
    }
    return null
  }

  /** Screen dump with the cursor drawn as █, handy in failure output. */
  dump(): string {
    const { x, y } = this.cursor()
    const ls = this.lines().map(l => l.padEnd(this.cols))
    ls[y] = ls[y]!.slice(0, x) + "█" + ls[y]!.slice(x + 1)
    const border = "+" + "-".repeat(this.cols) + "+"
    return [border, ...ls.map(l => "|" + l + "|"), border, `cursor=(${x},${y})`].join("\n")
  }

  async send(...chunks: string[]) {
    for (const c of chunks) {
      this.handle.write(c)
      await Bun.sleep(40)
    }
  }

  async type(text: string, perCharMs = 5) {
    for (const ch of text) {
      this.handle.write(ch)
      await Bun.sleep(perCharMs)
    }
    await Bun.sleep(40)
  }

  async waitFor(
    match: string | RegExp | ((b: Bench) => boolean),
    timeoutMs = 4000,
  ): Promise<void> {
    const test = typeof match === "function" ? match
      : (b: Bench) => typeof match === "string" ? b.screen().includes(match) : match.test(b.screen())
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      // A frame is written in several chunks; require the match to survive a
      // second read so we don't act on a half-painted (torn) frame.
      // Skip reads while a frame is mid-flight (inside DEC 2026 sync).
      if (this.frameComplete() && test(this)) return
      await Bun.sleep(25)
    }
    throw new Error(`waitFor(${String(match)}) timed out after ${timeoutMs}ms\n${this.dump()}`)
  }

  /** Wait until the screen stops changing for `quietMs`. */
  async settle(quietMs = 150, timeoutMs = 3000) {
    let last = this.dump()
    let since = Date.now()
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await Bun.sleep(25)
      if (!this.frameComplete()) continue
      const now = this.dump()
      if (now !== last) { last = now; since = Date.now() }
      else if (Date.now() - since >= quietMs) return
    }
  }

  private inFrame = false
  /** Number of complete frames treemux has painted. */
  frames = 0

  /** Track DEC 2026 begin/end straight from the parser. */
  trackFrames() {
    const p = this.handle.terminal.parser
    const has2026 = (params: any) => Array.from({ length: params.length }, (_, i) => params.params?.[i] ?? params[i]).includes(2026)
    p.registerCsiHandler({ prefix: "?", final: "h" }, (params) => { if (has2026(params)) this.inFrame = true; return false })
    p.registerCsiHandler({ prefix: "?", final: "l" }, (params) => { if (has2026(params)) { this.inFrame = false; this.frames++ } return false })
  }

  /** False while treemux is between SYNC_BEGIN and SYNC_END of a frame. */
  frameComplete(): boolean {
    return !this.inFrame
  }

  /** Screen text once the current frame has finished painting. */
  async frame(): Promise<string> {
    const deadline = Date.now() + 2000
    while (!this.frameComplete() && Date.now() < deadline) await Bun.sleep(5)
    return this.screen()
  }

  resize(cols: number, rows: number) { this.handle.resize(cols, rows) }

  async close() {
    try { this.handle.kill() } catch {}
    await Bun.sleep(50)
    if (this.ownsSandbox) this.sandbox.cleanup()
  }
}

/** Run a treemux CLI subcommand (e.g. project add) against the sandbox. */
export function cli(sandbox: Sandbox, ...args: string[]) {
  const r = Bun.spawnSync([process.execPath, join(ROOT, "bin/treemux.ts"), ...args], {
    env: sandboxEnv(sandbox),
  })
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
}

function sandboxEnv(sandbox: Sandbox, extra: Record<string, string> = {}) {
  return {
    ...process.env,
    HOME: sandbox.home,
    TREEMUX_DB_PATH: sandbox.dbPath,
    PATH: `${sandbox.bin}:${process.env.PATH}`,
    // Tests may run from inside a treemux worktree; don't let the outer
    // instance's identity leak in (it would trip the nested-TUI guard).
    TREEMUX_WORKTREE_ID: "",
    TREEMUX_TOKEN: "",
    TREEMUX_MCP_URL: "",
    ...extra,
  } as Record<string, string>
}

export async function launch(opts: LaunchOptions = {}): Promise<Bench> {
  const sandbox = opts.sandbox ?? makeSandbox(opts.stubs)
  const handle = await Effect.runPromise(Effect.gen(function* () {
    const pty = yield* PtyService
    return yield* pty.spawn({
      worktreeId: `bench-${Math.random().toString(36).slice(2)}`,
      command: process.execPath,
      args: [join(ROOT, "bin/treemux.ts"), ...(opts.args ?? [])],
      cwd: sandbox.home,
      cols: opts.cols ?? 100,
      rows: opts.rows ?? 30,
      env: sandboxEnv(sandbox, opts.env),
    })
  }).pipe(Effect.provide(PtyServiceLive)))
  const bench = new Bench(handle, sandbox, !opts.sandbox)
  bench.trackFrames()
  await bench.settle(200, 5000)
  return bench
}

/** Convenience wrapper that always closes the bench, dumping the screen on failure. */
export async function withBench(opts: LaunchOptions, fn: (b: Bench) => Promise<void>) {
  const b = await launch(opts)
  try {
    await fn(b)
  } catch (e) {
    console.error(b.dump())
    throw e
  } finally {
    await b.close()
  }
}
