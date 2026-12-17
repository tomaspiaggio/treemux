// `treemux worktree add|list` and the CLI safety guards. These go through the
// real binary against a sandboxed HOME/DB, exercising WorktreeService.add.
import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { cli, makeRepo, makeSandbox, type Sandbox } from "../harness.js"

const ROOT = join(import.meta.dir, "..", "..")

function git(cwd: string, ...a: string[]) {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd })
  if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`)
  return r.stdout.toString().trim()
}

function setup(opts: { withOrigin?: boolean } = {}) {
  const sb = makeSandbox()
  const repo = makeRepo(sb, "alpha", { withOrigin: opts.withOrigin })
  const r = cli(sb, "project", "add", "--name", "alpha", "--repo", repo)
  if (r.code !== 0) throw new Error(r.stderr)
  return { sb, repo }
}

function add(sb: Sandbox, ...args: string[]) {
  const r = cli(sb, "worktree", "add", "--project", "alpha", "--json", ...args)
  return { ...r, json: r.code === 0 ? JSON.parse(r.stdout) : null }
}

test("worktree add creates a new branch from the base", () => {
  const { sb, repo } = setup()
  try {
    const r = add(sb, "--branch", "feat/new", "--display-name", "new thing")
    expect(r.code).toBe(0)
    expect(r.json).toMatchObject({ branch: "feat/new", displayName: "new thing", branchCreated: true, alreadyExisted: false })
    expect(existsSync(r.json.path)).toBe(true)
    expect(git(r.json.path, "branch", "--show-current")).toBe("feat/new")
    expect(git(repo, "branch", "--list", "feat/new")).toContain("feat/new")
  } finally { sb.cleanup() }
}, 20000)

test("worktree add checks out an existing local branch", () => {
  const { sb, repo } = setup()
  try {
    git(repo, "branch", "stack/1")
    const r = add(sb, "--branch", "stack/1")
    expect(r.code).toBe(0)
    expect(r.json).toMatchObject({ branch: "stack/1", branchCreated: false, alreadyExisted: false })
    expect(git(r.json.path, "branch", "--show-current")).toBe("stack/1")
  } finally { sb.cleanup() }
}, 20000)

test("worktree add tracks a branch that only exists on origin", () => {
  const { sb, repo } = setup({ withOrigin: true })
  try {
    git(repo, "checkout", "-q", "-b", "stack/remote")
    git(repo, "commit", "-q", "--allow-empty", "-m", "remote work")
    const sha = git(repo, "rev-parse", "HEAD")
    git(repo, "push", "-q", "origin", "stack/remote")
    git(repo, "checkout", "-q", "main")
    git(repo, "branch", "-q", "-D", "stack/remote")

    const r = add(sb, "--branch", "stack/remote")
    expect(r.code).toBe(0)
    expect(r.json).toMatchObject({ branch: "stack/remote", branchCreated: false })
    expect(git(r.json.path, "rev-parse", "HEAD")).toBe(sha)
    expect(git(r.json.path, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/stack/remote")
  } finally { sb.cleanup() }
}, 20000)

test("worktree add on an already-managed branch returns the existing worktree", () => {
  const { sb, repo } = setup()
  try {
    git(repo, "branch", "stack/2")
    const first = add(sb, "--branch", "stack/2")
    const second = add(sb, "--branch", "stack/2")
    expect(second.code).toBe(0)
    expect(second.json).toMatchObject({ worktreeId: first.json.worktreeId, path: first.json.path, alreadyExisted: true })
    const list = JSON.parse(cli(sb, "worktree", "list", "--json").stdout)
    expect(list.filter((w: { branch: string }) => w.branch === "stack/2").length).toBe(1)
  } finally { sb.cleanup() }
}, 20000)

test("worktree add refuses a branch checked out outside treemux, and bad branch names", () => {
  const { sb } = setup()
  try {
    const main = add(sb, "--branch", "main")
    expect(main.code).toBe(1)
    expect(main.stderr).toContain("already checked out")

    const evil = add(sb, "--branch", "../../escape")
    expect(evil.code).toBe(1)
    expect(evil.stderr).toContain("invalid branch name")

    const unknown = cli(sb, "worktree", "add", "--project", "nope", "--branch", "x")
    expect(unknown.code).toBe(1)
    expect(unknown.stderr).toContain("Unknown project")
  } finally { sb.cleanup() }
}, 20000)

test("worktree add --pr is stored and shown by worktree list", () => {
  const { sb } = setup()
  try {
    const r = add(sb, "--branch", "stack/3", "--pr", "381")
    expect(r.json.prNumber).toBe(381)
    const list = JSON.parse(cli(sb, "worktree", "list", "--project", "alpha", "--json").stdout)
    expect(list).toEqual([expect.objectContaining({ branch: "stack/3", prNumber: 381, worktreeId: r.json.worktreeId })])
  } finally { sb.cleanup() }
}, 20000)

test("--no-setup skips the project's setup commands", () => {
  const sb = makeSandbox()
  try {
    const repo = makeRepo(sb, "alpha")
    cli(sb, "project", "add", "--name", "alpha", "--repo", repo, "--setup", "touch SETUP_RAN")
    const ran = add(sb, "--branch", "with-setup")
    expect(ran.json.setup).toBe("ran")
    expect(existsSync(join(ran.json.path, "SETUP_RAN"))).toBe(true)
    const skipped = add(sb, "--no-setup", "--branch", "no-setup")
    expect(skipped.json.setup).toBe("skipped")
    expect(existsSync(join(skipped.json.path, "SETUP_RAN"))).toBe(false)
  } finally { sb.cleanup() }
}, 20000)

test("--help, unknown flags and non-TTY never start the TUI", () => {
  const sb = makeSandbox()
  try {
    const help = cli(sb, "--help")
    expect(help.code).toBe(0)
    expect(help.stdout).toContain("treemux worktree add")
    expect(cli(sb, "-h").code).toBe(0)

    const bogus = cli(sb, "--version-ish")
    expect(bogus.code).toBe(2)
    expect(bogus.stderr).toContain("unknown arguments")

    // Bare `treemux` from a non-interactive shell (stdin/stdout are pipes).
    const bare = Bun.spawnSync([process.execPath, join(ROOT, "bin/treemux.ts")], {
      env: { ...process.env, HOME: sb.home, TREEMUX_DB_PATH: sb.dbPath, TREEMUX_WORKTREE_ID: "" },
      stdin: "pipe",
    })
    expect(bare.exitCode).toBe(1)
    expect(bare.stderr.toString()).toContain("interactive terminal")
  } finally { sb.cleanup() }
}, 20000)
