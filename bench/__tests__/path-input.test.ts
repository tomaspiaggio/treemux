import { expect, test } from "bun:test"
import { Keys, launch, makeRepo, makeSandbox, type Bench } from "../harness.js"

// Waits for the frame to show `text` with the caret right after it.
const caretAfter = (b: Bench, text: string) =>
  b.waitFor((b) => {
    const at = b.find(text)
    const c = b.cursor()
    return !!at && c.x === at.x + text.length && c.y === at.y
  }, 2000)

async function onboarding(cols = 100, rows = 30) {
  const sb = makeSandbox()
  makeRepo(sb, "alpha")
  makeRepo(sb, "beta")
  const b = await launch({ sandbox: sb, cols, rows })
  await b.waitFor("Local path to git repo")
  return { b, done: async () => { await b.close(); sb.cleanup() } }
}

test("caret follows the text after typing and Tab completion", async () => {
  const { b, done } = await onboarding()
  try {
    await b.type("~/co")
    await caretAfter(b, "> ~/co")
    await b.send(Keys.tab)
    await b.settle()
    await caretAfter(b, "> ~/code/")
  } finally { await done() }
}, 15000)

test("ambiguous Tab lists candidates; unique Tab completes the dir", async () => {
  const { b, done } = await onboarding()
  try {
    await b.type("~/code/")
    await b.send(Keys.tab)
    await b.waitFor("alpha/")
    expect(b.screen()).toContain("beta/")
    await caretAfter(b, "> ~/code/")
    await b.type("a")
    await b.send(Keys.tab)
    await b.settle()
    await caretAfter(b, "> ~/code/alpha/")
    expect(b.screen()).not.toContain("beta/")
  } finally { await done() }
}, 15000)

test("left/right/home/end move the caret and edits happen at the caret", async () => {
  const { b, done } = await onboarding()
  try {
    await b.type("/tmp/foo")
    await b.send(Keys.left, Keys.left, Keys.left)
    await b.type("X")
    await b.settle()
    expect(b.screen()).toContain("> /tmp/Xfoo")
    await caretAfter(b, "> /tmp/X")
    await b.send(Keys.home)
    await b.settle()
    await caretAfter(b, "> ")
    await b.send(Keys.end, Keys.optBackspace)
    await b.settle()
    expect(b.screen()).toContain("> /tmp/")
    await caretAfter(b, "> /tmp/")
  } finally { await done() }
}, 15000)

test("long paths scroll horizontally instead of overflowing the modal", async () => {
  const { b, done } = await onboarding(70, 20)
  try {
    const long = "/very/long/path/" + "segment/".repeat(12) + "END"
    await b.type(long, 1)
    await b.settle()
    const row = b.lines()[b.cursor().y]!
    expect(row).toContain("END")
    // Caret stays inside the right border.
    expect(b.cursor().x).toBeLessThan(row.lastIndexOf("│"))
  } finally { await done() }
}, 15000)

test("Tab on a bare ~ completes to ~/ and CSI-u Tab works", async () => {
  const { b, done } = await onboarding()
  try {
    await b.type("~")
    await b.send(Keys.tab)
    await caretAfter(b, "> ~/")
    await b.type("co")
    await b.send("\x1b[9u") // Tab under the kitty keyboard protocol
    await caretAfter(b, "> ~/code/")
  } finally { await done() }
}, 15000)
