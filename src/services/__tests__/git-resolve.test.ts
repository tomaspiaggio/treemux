import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitService, GitServiceLive } from "../GitService.js"

const run = <A, E>(program: Effect.Effect<A, E, GitService>) =>
  Effect.runPromise(Effect.either(program.pipe(Effect.provide(GitServiceLive))))

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd })
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
}

const dirs: string[] = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "treemux-git-"))
  dirs.push(d)
  return d
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

describe("GitService resolution", () => {
  test("resolveRepoRoot fails for a non-repo directory", async () => {
    const res = await run(Effect.flatMap(GitService, (g) => g.resolveRepoRoot(tmp())))
    expect(res._tag).toBe("Left")
  })

  test("resolveBaseBranch fails with a clear message on an empty repo", async () => {
    const dir = tmp()
    git(dir, "init", "-q")
    const res = await run(Effect.flatMap(GitService, (g) => g.resolveBaseBranch(dir)))
    expect(res._tag).toBe("Left")
    if (res._tag === "Left") expect(res.left.message).toContain("no commits")
  })

  test("resolveBaseBranch falls back to HEAD when there is no remote", async () => {
    const dir = tmp()
    git(dir, "init", "-q", "-b", "master")
    git(dir, "commit", "-q", "--allow-empty", "-m", "init")
    const res = await run(Effect.flatMap(GitService, (g) => g.resolveBaseBranch(dir)))
    expect(res).toMatchObject({ _tag: "Right", right: "HEAD" })
  })

  test("resolveBaseBranch prefers the remote's default branch", async () => {
    const origin = tmp()
    git(origin, "init", "-q", "-b", "trunk")
    git(origin, "commit", "-q", "--allow-empty", "-m", "init")
    const parent = tmp()
    git(parent, "clone", "-q", origin, "clone")
    const res = await run(Effect.flatMap(GitService, (g) => g.resolveBaseBranch(join(parent, "clone"))))
    expect(res).toMatchObject({ _tag: "Right", right: "origin/trunk" })
  })
})
