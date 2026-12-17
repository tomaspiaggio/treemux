import { expect, test } from "bun:test"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { registerTools, type CreateWorktreeRequest, type McpEvent, type ToolDeps, type WorktreeContext } from "../tools.js"

const ctx = (worktreeId: string): WorktreeContext => ({
  worktreeId, branchName: "b", worktreePath: "/p", projectName: "proj", prNumber: null, hasPR: false,
  baseBranch: "origin/main", branchNameIsGenerated: false, defaultCommand: "claude",
})

async function connect(deps: Partial<ToolDeps> = {}) {
  const events: McpEvent[] = []
  const server = new McpServer({ name: "treemux", version: "test" })
  registerTools(server, {
    worktreeId: "self",
    emit: (e) => events.push(e),
    getContext: (id) => (id === "self" || id === "other" ? ctx(id) : null),
    ...deps,
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test", version: "test" })
  await Promise.all([server.connect(a), client.connect(b)])
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    return { text: r.content[0]?.text ?? "", isError: !!r.isError }
  }
  return { events, call }
}

test("report_pr defaults to the caller's worktree", async () => {
  const { events, call } = await connect()
  await call("report_pr", { number: 7 })
  expect(events).toEqual([{ kind: "report_pr", worktreeId: "self", number: 7, url: undefined, state: undefined }])
})

test("report_pr with worktreeId targets that worktree", async () => {
  const { events, call } = await connect()
  const r = await call("report_pr", { number: 380, worktreeId: "other", state: "open" })
  expect(r.isError).toBe(false)
  expect(events).toEqual([{ kind: "report_pr", worktreeId: "other", number: 380, url: undefined, state: "open" }])
})

test("report_pr rejects an unknown worktreeId", async () => {
  const { events, call } = await connect()
  const r = await call("report_pr", { number: 1, worktreeId: "ghost" })
  expect(r.isError).toBe(true)
  expect(events).toEqual([])
})

test("create_worktree forwards the request with the caller's id and returns the result", async () => {
  const seen: CreateWorktreeRequest[] = []
  const { call } = await connect({
    createWorktree: async (req) => {
      seen.push(req)
      return {
        worktreeId: "new", path: "/wt/new", branch: req.branch, displayName: req.displayName ?? req.branch,
        projectName: "proj", parentWorktreeId: "self", alreadyExisted: false, branchCreated: false, prNumber: req.prNumber ?? null,
        setup: "none", started: false,
      }
    },
  })
  const r = await call("create_worktree", { branch: "stack/1", displayName: "stack 1", prNumber: 378 })
  expect(r.isError).toBe(false)
  expect(JSON.parse(r.text)).toMatchObject({ worktreeId: "new", branch: "stack/1", prNumber: 378 })
  expect(seen).toEqual([expect.objectContaining({ callerWorktreeId: "self", branch: "stack/1", prNumber: 378 })])
})

test("create_worktree surfaces failures (with git stderr) as tool errors", async () => {
  const { call } = await connect({
    createWorktree: async () => { throw Object.assign(new Error("git worktree add failed"), { stderr: "fatal: bad ref" }) },
  })
  const r = await call("create_worktree", { branch: "x" })
  expect(r.isError).toBe(true)
  expect(r.text).toContain("git worktree add failed")
  expect(r.text).toContain("fatal: bad ref")
})

test("create_worktree errors cleanly when no handler is registered", async () => {
  const { call } = await connect()
  expect((await call("create_worktree", { branch: "x" })).isError).toBe(true)
})
