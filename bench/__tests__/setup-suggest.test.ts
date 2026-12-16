import { expect, test } from "bun:test"
import { Keys, launch, makeRepo, makeSandbox } from "../harness.js"

// Headless (-p) calls answer after a delay; interactive launches act like the
// default stub.
const CLAUDE = `if [ "$1" = "-p" ]; then echo "$PWD" > "$HOME/suggest-cwd"; sleep 1; printf '\`\`\`sh\\npnpm i\\ncp $PWD/.env .env\\n\`\`\`\\n'; exit 0; fi
echo "FAKE-CLAUDE ready"; while IFS= read -r line; do echo "claude got: $line"; done`

async function toSetupStep() {
  const sb = makeSandbox({ claude: CLAUDE })
  makeRepo(sb, "app", { files: { "pnpm-lock.yaml": "", "package.json": "{}" } })
  const b = await launch({ sandbox: sb })
  await b.waitFor("Local path to git repo")
  await b.type("~/code/app")
  await b.send(Keys.enter)
  await b.waitFor("Project name", 10000)
  await b.send(Keys.enter)
  await b.waitFor("Default command")
  await b.send(Keys.enter) // claude
  await b.waitFor("Setup scripts")
  return { b, sb, done: async () => { await b.close(); sb.cleanup() } }
}

test("setup editor asks the agent, shows a spinner, then fills the commands", async () => {
  const { b, done } = await toSetupStep()
  try {
    await b.waitFor("Asking claude for setup commands")
    expect(b.screen()).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Asking claude/)
    await b.waitFor(b => !b.screen().includes("Asking claude"), 8000)
    expect(b.screen()).toContain("pnpm i")
    expect(b.screen()).not.toContain("```")
    expect(b.screen()).toContain("cp $PWD/.env .env")
  } finally { await done() }
}, 30000)

test("typing while the agent thinks keeps the user's text", async () => {
  const { b, done } = await toSetupStep()
  try {
    await b.waitFor("Asking claude")
    await b.type("make deps")
    await b.waitFor("Kept your edits", 8000)
    expect(b.screen()).toContain("make deps")
    expect(b.screen()).not.toContain("code/app/.env")
  } finally { await done() }
}, 30000)

test("Ctrl+G re-asks after clearing", async () => {
  const { b, done } = await toSetupStep()
  try {
    await b.waitFor(b => !b.screen().includes("Asking claude"), 8000)
    for (let i = 0; i < 3; i++) await b.send(Keys.cmdBackspace, Keys.backspace)
    await b.type("x")
    await b.settle()
    expect(b.screen()).not.toContain("code/app/.env")
    await b.send(Keys.cmdBackspace)
    await b.send(Keys.ctrl("g"))
    await b.waitFor("Asking claude")
    await b.waitFor("cp $PWD/.env .env", 8000)
  } finally { await done() }
}, 30000)
