import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Keys, cli, launch, makeRepo, makeSandbox, type Bench } from "../harness.js"

// Fake agent: prints 200 numbered lines (so there's scrollback), then logs
// every raw input chunk as hex to $HOME/input.log.
const RAW_AGENT = `exec ${process.execPath} -e '
  const fs = require("fs")
  for (let i = 1; i <= 200; i++) console.log("line " + i)
  console.log("AGENT-READY")
  process.stdin.setRawMode(true)
  process.stdin.on("data", d => fs.appendFileSync(process.env.HOME + "/input.log", d.toString("hex") + "\\n"))
'`

async function openAgent(): Promise<{ b: Bench; log: () => string; done: () => Promise<void> }> {
  const sb = makeSandbox({ claude: RAW_AGENT })
  const repo = makeRepo(sb, "app")
  cli(sb, "project", "add", "--name", "app", "--repo", repo)
  const b = await launch({ sandbox: sb })
  await b.send("n")
  await b.waitFor("Select project")
  await b.send(Keys.enter)
  await b.waitFor("AGENT-READY", 15000)
  await b.settle()
  const log = () => { try { return readFileSync(join(sb.home, "input.log"), "utf8") } catch { return "" } }
  return { b, log, done: async () => { await b.close(); sb.cleanup() } }
}

test("arrow keys reach the agent immediately, including fast auto-repeat", async () => {
  const { b, log, done } = await openAgent()
  try {
    // Auto-repeat: ~30ms apart. The old heuristic swallowed these as wheel.
    for (let i = 0; i < 5; i++) { b.handle.write(Keys.up); await Bun.sleep(30) }
    await Bun.sleep(100)
    const ups = (log().match(/1b5b41/g) ?? []).length
    expect(ups).toBe(5)
    expect(b.screen()).toContain("AGENT-READY") // panel did not scroll
  } finally { await done() }
}, 30000)

test("wheel scrolls the panel and never reaches the agent", async () => {
  const { b, log, done } = await openAgent()
  try {
    // A fast wheel flick: several reports in a single read.
    b.handle.write(Keys.wheelUp(60, 10).repeat(10))
    await b.settle()
    expect(b.screen()).not.toContain("AGENT-READY")
    expect(b.screen()).toMatch(/line 1[5-9]\d/)
    expect(log()).toBe("")
    b.handle.write(Keys.wheelDown(60, 10).repeat(20))
    await b.waitFor("AGENT-READY")
    expect(log()).toBe("")
  } finally { await done() }
}, 30000)
