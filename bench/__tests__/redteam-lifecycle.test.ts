// Red-team findings for worktree/project lifecycle + git edge cases.
// Each test reproduces a bug found by red-teaming (all fixed); kept as regressions.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { cli, Keys, launch, makeRepo, makeSandbox, withBench, type Bench, type Sandbox } from "../harness.js"

// The stub echoes its (very long) argv, so the banner can scroll off; the
// tail of the appended system prompt is a reliable "agent is up" marker.
const AGENT_UP = /FAKE-CLAUDE ready|Do not mention these tools/
const ROOT = join(import.meta.dir, "..", "..")

function q<T>(sb: Sandbox, sql: string): T[] {
  const db = new Database(sb.dbPath, { readonly: true })
  try { return db.query(sql).all() as T[] } finally { db.close() }
}

function git(cwd: string, ...a: string[]) {
  const r = Bun.spawnSync(["git", ...a], { cwd })
  if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`)
  return r.stdout.toString().trim()
}

function addProject(sb: Sandbox, name: string, repo: string, ...extra: string[]) {
  const r = cli(sb, "project", "add", "--name", name, "--repo", repo, ...extra)
  if (r.code !== 0) throw new Error(`project add failed: ${r.stderr}`)
}

/** n → Enter on the first project in the picker → wait for the fake agent. */
async function createViaUi(b: Bench, timeoutMs = 20000) {
  await b.send("n")
  await b.waitFor("Select project")
  await b.send(Keys.enter)
  await b.waitFor(AGENT_UP, timeoutMs)
}

// ---------------------------------------------------------------------------

test("worktree locks survive unrelated config writes (another instance / CLI adding a project)", async () => {
  const sb = makeSandbox()
  try {
    addProject(sb, "alpha", makeRepo(sb, "alpha"))
    const a = await launch({ sandbox: sb })
    try {
      await createViaUi(a)
      expect(q(sb, "SELECT * FROM worktree_locks").length).toBe(1)
      // Any ConfigService.update (here: a second project registered from the
      // CLI or another treemux instance) rewrites the worktrees table.
      addProject(sb, "beta", makeRepo(sb, "beta"))
      expect(q(sb, "SELECT * FROM worktree_locks").length).toBe(1)
    } finally { await a.close() }
  } finally { sb.cleanup() }
}, 60000)

test("second instance takes over (kills) the first instance's agent even after a config write", async () => {
  const sb = makeSandbox()
  try {
    addProject(sb, "alpha", makeRepo(sb, "alpha"))
    const a = await launch({ sandbox: sb })
    try {
      await createViaUi(a)
      // Unrelated config write wipes the locks...
      addProject(sb, "beta", makeRepo(sb, "beta"))
      // ...so instance B, restoring the same last-active worktree, doesn't
      // know A's agent exists and starts a second agent in the same dir.
      const b = await launch({ sandbox: sb })
      try {
        await b.waitFor(AGENT_UP, 20000)
        await Bun.sleep(500)
        const pids = Bun.spawnSync(["pgrep", "-f", `${sb.bin}/claude`]).stdout.toString().trim().split("\n").filter(Boolean)
        expect(pids.length).toBe(1)
      } finally { await b.close() }
    } finally { await a.close() }
  } finally { sb.cleanup() }
}, 60000)

test("a hanging `git fetch` doesn't leave the worktree stuck on 'cloning…' forever", async () => {
  const sb = makeSandbox()
  try {
    const repo = makeRepo(sb, "alpha", { withOrigin: true })
    // Simulate an unreachable/slow remote: upload-pack never answers.
    git(repo, "config", "remote.origin.uploadpack", "sleep 120; git-upload-pack")
    addProject(sb, "alpha", repo)
    await withBench({ sandbox: sb }, async (b) => {
      await b.send("n")
      await b.waitFor("Select project")
      await b.send(Keys.enter)
      await b.waitFor("cloning")
      // A bounded fetch would give up and fall back to the local refs; 15s is
      // already very generous for "is the remote alive".
      await b.waitFor(AGENT_UP, 15000)
    })
  } finally {
    Bun.spawnSync(["pkill", "-f", "sleep 120; git-upload-pack"])
    sb.cleanup()
  }
}, 60000)

test("switching to the archived view while a worktree is cloning doesn't break the post-create open", async () => {
  const sb = makeSandbox()
  try {
    const repo = makeRepo(sb, "alpha", { withOrigin: true })
    git(repo, "config", "remote.origin.uploadpack", "sleep 2; git-upload-pack")
    addProject(sb, "alpha", repo, "--setup", "true")
    await withBench({ sandbox: sb }, async (b) => {
      await b.send("n")
      await b.waitFor("Select project")
      await b.send(Keys.enter)
      await b.waitFor("cloning")
      await b.send("a") // peek at the archived view during the slow clone
      await Bun.sleep(4000)
      await b.settle()
      // The app must still be alive and the new worktree's agent running.
      expect(b.handle.pid && (() => { try { process.kill(b.handle.pid, 0); return true } catch { return false } })()).toBe(true)
      expect(existsSync(join(sb.home, "claude-argv.log"))).toBe(true)
    })
  } finally { sb.cleanup() }
}, 60000)

test("relative --repo paths are stored absolute", () => {
  const sb = makeSandbox()
  try {
    makeRepo(sb, "alpha")
    const r = Bun.spawnSync([process.execPath, join(ROOT, "bin/treemux.ts"), "project", "add", "--name", "alpha", "--repo", "alpha"], {
      cwd: join(sb.home, "code"),
      env: { ...process.env, HOME: sb.home, TREEMUX_DB_PATH: sb.dbPath, PATH: `${sb.bin}:${process.env.PATH}` },
    })
    expect(r.exitCode).toBe(0)
    const [row] = q<{ repo_path: string }>(sb, "SELECT repo_path FROM projects")
    expect(row!.repo_path.startsWith("/")).toBe(true)
  } finally { sb.cleanup() }
})

test("a project can be re-added under the same name after deleting it while it still has open worktrees", async () => {
  const sb = makeSandbox()
  try {
    const repo = makeRepo(sb, "alpha")
    addProject(sb, "alpha", repo)
    await withBench({ sandbox: sb }, async (b) => {
      await createViaUi(b)
      // Back to the sidebar, open the picker and delete the project (it keeps
      // running as a soft-deleted project because of the open worktree).
      await b.send(Keys.ctrl("b"))
      await b.send("n")
      await b.waitFor("Select project")
      await b.send("d")
      await b.waitFor("Delete project")
      await b.send("y")
      await b.waitFor("Deleted project")
    })
    // Re-register the same repo under the same (now free-looking) name.
    const r = cli(sb, "project", "add", "--name", "alpha", "--repo", repo)
    expect(r.code).toBe(0)
  } finally { sb.cleanup() }
}, 60000)

test("get_context reports the real base branch (repo whose default is master)", async () => {
  const sb = makeSandbox({
    claude: `env | grep ^TREEMUX_ > "$HOME/mcp.env"; echo "FAKE-CLAUDE ready"; while IFS= read -r line; do :; done`,
  })
  try {
    // Repo + origin whose default branch is master.
    const repo = makeRepo(sb, "alpha", { branch: "master" })
    const origin = join(sb.home, "remotes", "alpha.git")
    Bun.spawnSync(["mkdir", "-p", origin])
    git(origin, "init", "-q", "--bare", "-b", "master")
    git(repo, "remote", "add", "origin", origin)
    git(repo, "push", "-q", "-u", "origin", "master")
    git(repo, "remote", "set-head", "origin", "-a")
    addProject(sb, "alpha", repo)
    await withBench({ sandbox: sb }, async (b) => {
      await createViaUi(b)
      const env = Object.fromEntries(readFileSync(join(sb.home, "mcp.env"), "utf8").trim().split("\n").map(l => {
        const i = l.indexOf("="); return [l.slice(0, i), l.slice(i + 1)]
      }))
      const res = await fetch(env.TREEMUX_MCP_URL!, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-treemux-token": env.TREEMUX_TOKEN!,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_context", arguments: {} } }),
      })
      const text = await res.text()
      const m = text.match(/\\"baseBranch\\": \\"([^\\]+)\\"/)
      expect(m?.[1]).toBe("origin/master")
    })
  } finally { sb.cleanup() }
}, 60000)

test("creating a worktree after the repo was moved says the repo is missing, not 'no commits yet'", async () => {
  const sb = makeSandbox()
  try {
    const repo = makeRepo(sb, "alpha")
    addProject(sb, "alpha", repo)
    renameSync(repo, repo + "-moved")
    await withBench({ sandbox: sb }, async (b) => {
      await b.send("n")
      await b.waitFor("Select project")
      await b.send(Keys.enter)
      await b.waitFor("Couldn't create worktree", 8000)
      expect(b.screen()).not.toContain("no commits yet")
    })
  } finally { sb.cleanup() }
}, 60000)

test("opening a worktree whose directory was deleted on disk explains why instead of just 'Session ended'", async () => {
  const sb = makeSandbox()
  try {
    addProject(sb, "alpha", makeRepo(sb, "alpha"))
    const a = await launch({ sandbox: sb })
    try { await createViaUi(a) } finally { await a.close() }
    const [wt] = q<{ path: string }>(sb, "SELECT path FROM worktrees")
    rmSync(wt!.path, { recursive: true, force: true })
    // Restart: session restore reopens the last-active worktree.
    await withBench({ sandbox: sb }, async (b) => {
      await b.settle(1500)
      expect(b.screen()).toMatch(/no longer exists|not found|missing|does not exist/i)
    })
  } finally { sb.cleanup() }
}, 60000)

test("a slow `gh` doesn't pile up one process per refresh", async () => {
  const sb = makeSandbox({ gh: `echo $$ >> "$HOME/gh.log"; sleep 60` })
  try {
    addProject(sb, "alpha", makeRepo(sb, "alpha"))
    await withBench({ sandbox: sb }, async (b) => {
      await createViaUi(b)
      // Each sidebar show triggers refresh() → fetchAllPRs().
      for (let i = 0; i < 4; i++) {
        await b.send(Keys.ctrl("b")) // terminal → sidebar (refresh)
        await b.send(Keys.ctrl("b")) // sidebar → fullscreen terminal
      }
      await Bun.sleep(500)
      const spawned = readFileSync(join(sb.home, "gh.log"), "utf8").trim().split("\n").length
      expect(spawned).toBeLessThanOrEqual(1)
    })
  } finally {
    Bun.spawnSync(["pkill", "-f", `${sb.bin}/gh`])
    sb.cleanup()
  }
}, 60000)

test("project names can't escape ~/.treemux/worktrees via path traversal", async () => {
  const sb = makeSandbox()
  try {
    addProject(sb, "../../escaped", makeRepo(sb, "alpha"))
    await withBench({ sandbox: sb }, async (b) => { await createViaUi(b) })
    const [wt] = q<{ path: string }>(sb, "SELECT path FROM worktrees")
    expect(wt!.path.startsWith(join(sb.home, ".treemux", "worktrees") + "/")).toBe(true)
  } finally { sb.cleanup() }
}, 60000)
