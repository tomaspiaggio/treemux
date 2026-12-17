import { afterEach, beforeEach, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Project, TreemuxConfig, WorktreeEntry } from "../../models/Config.js"
import { ConfigService, ConfigServiceLive } from "../ConfigService.js"
import { DatabaseServiceLive } from "../DatabaseService.js"
import { GitServiceLive } from "../GitService.js"
import { WorktreeService, WorktreeServiceLive } from "../WorktreeService.js"

const ConfigLayer = ConfigServiceLive.pipe(Layer.provide(DatabaseServiceLive))
const TestLayer = Layer.mergeAll(
  ConfigLayer,
  WorktreeServiceLive.pipe(Layer.provide(Layer.mergeAll(ConfigLayer, GitServiceLive))),
)
const run = <A>(program: Effect.Effect<A, unknown, ConfigService | WorktreeService>): Promise<A> =>
  Effect.runPromise(
    (program as Effect.Effect<A, never, ConfigService | WorktreeService>).pipe(Effect.provide(TestLayer), Effect.scoped),
  )

let counter = 0
let dbPath = ""
beforeEach(() => {
  dbPath = join(tmpdir(), `treemux-children-test-${process.pid}-${counter++}.db`)
  process.env.TREEMUX_DB_PATH = dbPath
})
afterEach(() => {
  delete process.env.TREEMUX_DB_PATH
  for (const s of ["", "-wal", "-shm"]) try { rmSync(dbPath + s) } catch { /* ignore */ }
})

const PROJECT = new Project({ id: "p1", name: "proj", repoPath: "/tmp/treemux-nonexistent-proj" })
const wt = (id: string, extra: Partial<{ parentId: string; status: "active" | "archived" }> = {}) =>
  new WorktreeEntry({
    id, projectId: PROJECT.id, branchName: `b-${id}`, path: `/tmp/treemux-nonexistent-proj/${id}`,
    displayName: id, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...extra,
  })

const seed = (worktrees: WorktreeEntry[]) =>
  run(Effect.gen(function* () {
    const c = yield* ConfigService
    yield* c.save(new TreemuxConfig({ projects: [PROJECT], worktrees }))
  }))

const statuses = () =>
  run(Effect.gen(function* () {
    const c = yield* ConfigService
    const cfg = yield* c.load
    return Object.fromEntries(cfg.worktrees.map((w) => [w.id, w.status]))
  }))

test("parentId round-trips through the DB", async () => {
  await seed([wt("root"), wt("kid", { parentId: "root" })])
  const cfg = await run(Effect.gen(function* () { return yield* (yield* ConfigService).load }))
  expect(cfg.worktrees.find((w) => w.id === "kid")?.parentId).toBe("root")
  expect(cfg.worktrees.find((w) => w.id === "root")?.parentId).toBeUndefined()
})

test("archiving a parent archives its children; restoring brings back only those", async () => {
  await seed([wt("root"), wt("a", { parentId: "root" }), wt("b", { parentId: "root", status: "archived" }), wt("other")])
  await run(Effect.gen(function* () { yield* (yield* WorktreeService).archive("root") }))
  expect(await statuses()).toEqual({ root: "archived", a: "archived", b: "archived", other: "active" })

  await run(Effect.gen(function* () { yield* (yield* WorktreeService).restore("root") }))
  // b was archived on its own before the parent; it stays archived.
  expect(await statuses()).toEqual({ root: "active", a: "active", b: "archived", other: "active" })
})

test("removing a parent removes all of its children", async () => {
  await seed([wt("root"), wt("a", { parentId: "root" }), wt("b", { parentId: "root", status: "archived" }), wt("other")])
  await run(Effect.gen(function* () { yield* (yield* WorktreeService).remove("root") }))
  expect(await statuses()).toEqual({ other: "active" })
})

test("removing a child leaves the parent alone", async () => {
  await seed([wt("root"), wt("a", { parentId: "root" })])
  await run(Effect.gen(function* () { yield* (yield* WorktreeService).remove("a") }))
  expect(await statuses()).toEqual({ root: "active" })
})
