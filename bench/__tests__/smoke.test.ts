import { expect, test } from "bun:test"
import { withBench } from "../harness.js"

test("boots into onboarding when there are no projects", async () => {
  await withBench({}, async (b) => {
    await b.waitFor("Local path to git repo")
    expect(b.screen()).toContain("Local path to git repo")
  })
}, 15000)
