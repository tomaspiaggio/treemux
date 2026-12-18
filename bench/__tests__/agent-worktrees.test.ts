// End to end: an agent inside a treemux worktree creates worktrees for a PR
// stack through the MCP server, and worktrees added from the CLI show up in a
// running TUI without a restart.
import { expect, test } from "bun:test"
import { cli, Keys, launch, makeRepo, makeSandbox } from "../harness.js"

function git(cwd: string, ...a: string[]) {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd })
  if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`)
}

// Fake claude: typing "mk" makes it call create_worktree for stack/1..4 over
// the MCP HTTP endpoint treemux injected into its env, like a real agent would.
const CLAUDE_STUB = `
if [ "$1" = "-p" ]; then exit 0; fi
echo "FAKE-CLAUDE ready"
call() {
  curl -s -X POST "$TREEMUX_MCP_URL" \\
    -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \\
    -H "X-Treemux-Token: $TREEMUX_TOKEN" \\
    -d "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":1,\\"method\\":\\"tools/call\\",\\"params\\":{\\"name\\":\\"create_worktree\\",\\"arguments\\":$1}}" >> "$HOME/mcp.log"
  echo >> "$HOME/mcp.log"
}
while IFS= read -r line; do
  if [ "$line" = "mk" ]; then
    for i in 1 2 3 4; do call "{\\"branch\\":\\"stack/$i\\",\\"displayName\\":\\"stack $i\\",\\"prNumber\\":$((377 + i))}"; done
    echo "MADE-ALL"
  else
    echo "claude got: $line"
  fi
done
`

test("create_worktree from an agent adds sidebar rows with PRs; the caller keeps running", async () => {
  const sb = makeSandbox({ claude: CLAUDE_STUB })
  try {
    const repo = makeRepo(sb, "alpha")
    for (let i = 1; i <= 4; i++) git(repo, "branch", `stack/${i}`)
    expect(cli(sb, "project", "add", "--name", "alpha", "--repo", repo).code).toBe(0)

    const b = await launch({ sandbox: sb, cols: 120, rows: 30 })
    try {
      await b.send("n")
      await b.waitFor("Select project")
      await b.send(Keys.enter)
      await b.waitFor("FAKE-CLAUDE ready", 20000)

      await b.type("mk\r")
      await b.waitFor("MADE-ALL", 20000)

      // Ctrl+P from the caller's terminal opens the session panel: every
      // worktree of the session with its PR. Esc closes it.
      await b.waitFor((x) => x.screen().includes("PRs (4)"), 10000)
      await b.send(Keys.ctrl("p"))
      await b.waitFor("Session worktrees & PRs", 5000)
      for (let i = 1; i <= 4; i++) expect(b.screen()).toMatch(new RegExp(`#${377 + i}\\s+\\S+\\s+└ stack ${i}`))
      expect(b.screen()).toMatch(/—\s+no PR/)
      expect(b.screen()).toContain("y copy path · d remove PR")
      await b.send(Keys.esc)
      await b.waitFor((x) => !x.screen().includes("Session worktrees"), 5000)

      // d dismisses a stale PR (locally); y copies the worktree path and closes.
      await b.send(Keys.ctrl("p"))
      await b.waitFor("Session worktrees & PRs", 5000)
      for (let i = 0; i < 4; i++) await b.send("j") // children list newest-first; stack 1 is last
      await b.send("d")
      await b.waitFor("Remove PR from list", 5000)
      await b.send("y")
      await b.waitFor((x) => x.screen().includes("Removed #378") && x.screen().includes("└ stack 2") && !x.screen().includes("└ stack 1"), 5000)
      await b.waitFor((x) => x.screen().includes("PRs (3)") || x.screen().includes("Session worktrees"), 5000)
      await b.send("y")
      await b.waitFor((x) => x.screen().includes("Copied ") && !x.screen().includes("Session worktrees"), 5000)
      await b.waitFor((x) => x.screen().includes("PRs (3)"), 10000)

      // Bring the sidebar back (Ctrl+B from terminal focus). The new rows are
      // children of the caller: collapsed under it behind a count.
      await b.send(Keys.ctrl("b"))
      await b.waitFor((x) => x.screen().includes("▸ 4"), 10000)
      expect(b.screen()).not.toContain("stack 1")

      // Tab unfolds them; ← folds them back.
      await b.send(Keys.tab)
      await b.waitFor((x) => [379, 380, 381].every((n) => x.screen().includes(`#${n}`)), 10000)
      const screen = b.screen()
      for (let i = 1; i <= 4; i++) expect(screen).toContain(`└ stack ${i}`)
      expect(screen).toContain("▾ 4")
      await b.send(Keys.left)
      await b.waitFor((x) => x.screen().includes("▸ 4") && !x.screen().includes("stack 1"), 5000)

      // The calling agent is still alive and responsive; none of the new
      // worktrees started a session (start defaults to false).
      const pids = Bun.spawnSync(["pgrep", "-f", `${sb.bin}/claude`]).stdout.toString().trim().split("\n").filter(Boolean)
      expect(pids.length).toBe(1)

      const log = await Bun.file(`${sb.home}/mcp.log`).text()
      expect(log).not.toContain('"isError":true')

      // The PRs were persisted for each new worktree, not just painted.
      const list = JSON.parse(cli(sb, "worktree", "list", "--json").stdout) as { branch: string; prNumber: number | null }[]
      expect(list.filter((w) => w.branch.startsWith("stack/")).map((w) => [w.branch, w.prNumber]).sort())
        .toEqual([["stack/1", null], ["stack/2", 379], ["stack/3", 380], ["stack/4", 381]])
      const parent = (list as { branch: string; worktreeId: string; parentWorktreeId: string | null }[])
        .find((w) => !w.branch.startsWith("stack/"))!
      expect(list.filter((w) => w.branch.startsWith("stack/")).every((w) => (w as { parentWorktreeId?: string }).parentWorktreeId === parent.worktreeId)).toBe(true)

      // Archiving the parent takes the children with it.
      await b.send("d")
      await b.waitFor("4 child worktrees", 5000)
      await b.send("y")
      await b.waitFor((x) => x.screen().includes("archived (5)"), 10000)
      const after = JSON.parse(cli(sb, "worktree", "list", "--json").stdout) as unknown[]
      expect(after).toEqual([])
    } finally { await b.close() }
  } finally { sb.cleanup() }
}, 60000)

test("a worktree added from the CLI appears in a running TUI without restart", async () => {
  const sb = makeSandbox()
  try {
    const repo = makeRepo(sb, "alpha")
    expect(cli(sb, "project", "add", "--name", "alpha", "--repo", repo).code).toBe(0)
    const b = await launch({ sandbox: sb, cols: 120, rows: 30 })
    try {
      await b.settle(300)
      const r = cli(sb, "worktree", "add", "--project", "alpha", "--branch", "feat/outside", "--display-name", "from cli", "--pr", "500")
      expect(r.code).toBe(0)
      await b.waitFor((x) => x.screen().includes("from cli") && x.screen().includes("#500"), 10000)
    } finally { await b.close() }
  } finally { sb.cleanup() }
}, 60000)
