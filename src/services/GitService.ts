import { Context, Effect, Layer } from "effect"
import { existsSync } from "node:fs"
import { rm } from "node:fs/promises"
import { GitError } from "../models/Errors.js"

// git must never prompt: treemux owns the terminal, so a credential/host-key
// prompt would either steal keystrokes or hang forever on a background call.
const gitEnv = (): Record<string, string | undefined> => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
})

const FETCH_TIMEOUT_MS = 10_000

const missingRepoError = (repoPath: string, command: string) =>
  new GitError({
    message: `repository not found at ${repoPath} (was it moved or deleted?)`,
    command,
    stderr: "",
  })

const runGit = (
  args: string[],
  cwd: string,
  opts: { timeoutMs?: number } = {},
): Effect.Effect<string, GitError> =>
  Effect.tryPromise({
    try: async () => {
      if (!existsSync(cwd)) {
        throw { stderr: `directory does not exist: ${cwd}`, exitCode: undefined }
      }
      const proc = Bun.spawn(["git", ...args], {
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: gitEnv(),
      })
      // On timeout, kill git and stop waiting right away: helpers it spawned
      // (ssh, upload-pack) inherit its pipes and can keep them open, so
      // waiting for EOF would hang just like the original call.
      let timer: ReturnType<typeof setTimeout> | null = null
      const timeout = opts.timeoutMs
        ? new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              proc.kill("SIGKILL")
              reject({ stderr: `timed out after ${opts.timeoutMs}ms`, exitCode: undefined })
            }, opts.timeoutMs)
          })
        : null
      try {
        const done = Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])
        const [stdout, stderr, exitCode] = await (timeout ? Promise.race([done, timeout]) : done)
        if (exitCode !== 0) {
          throw { stderr, exitCode }
        }
        return stdout.trim()
      } finally {
        if (timer) clearTimeout(timer)
      }
    },
    catch: (e) => {
      const err = e as { stderr?: string; exitCode?: number }
      return new GitError({
        message: `git ${args.join(" ")} failed (exit ${err.exitCode ?? "?"})`,
        command: `git ${args.join(" ")}`,
        stderr: err.stderr ?? String(e),
      })
    },
  })

export class GitService extends Context.Tag("GitService")<
  GitService,
  {
    readonly addWorktree: (
      repoPath: string,
      destPath: string,
      branch: string,
      baseBranch: string
    ) => Effect.Effect<void, GitError>
    // Check out an already-existing branch into a new worktree. A branch that
    // only exists on origin gets a local tracking branch created for it.
    readonly addWorktreeForBranch: (
      repoPath: string,
      destPath: string,
      branch: string,
      opts: { remoteOnly: boolean }
    ) => Effect.Effect<void, GitError>
    // Where `branch` lives: local refs/heads, origin's remote-tracking ref, both or neither.
    readonly branchLocation: (
      repoPath: string,
      branch: string
    ) => Effect.Effect<{ local: boolean; remote: boolean }, GitError>
    // The path of the worktree (main checkout included) that has `branch`
    // checked out, or null when no worktree has it.
    readonly worktreePathForBranch: (
      repoPath: string,
      branch: string
    ) => Effect.Effect<string | null, GitError>
    // Fails unless `branch` is a valid branch name (git check-ref-format).
    readonly validateBranchName: (repoPath: string, branch: string) => Effect.Effect<void, GitError>
    readonly fetch: (repoPath: string, remote?: string) => Effect.Effect<void, GitError>
    readonly removeWorktree: (
      repoPath: string,
      worktreePath: string
    ) => Effect.Effect<void, GitError>
    readonly isBranchMerged: (
      repoPath: string,
      branch: string,
      into?: string
    ) => Effect.Effect<boolean, GitError>
    readonly listBranches: (repoPath: string) => Effect.Effect<readonly string[], GitError>
    readonly resolveRepoRoot: (path: string) => Effect.Effect<string, GitError>
    readonly resolveBaseBranch: (repoPath: string) => Effect.Effect<string, GitError>
  }
>() {}

const refExists = (ref: string, repoPath: string) =>
  runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repoPath).pipe(
    Effect.as(true),
    Effect.catchAll(() => Effect.succeed(false)),
  )

export const GitServiceLive = Layer.succeed(GitService, {
  addWorktree: (repoPath, destPath, branch, baseBranch) =>
    runGit(["worktree", "add", "-b", branch, destPath, baseBranch], repoPath).pipe(
      Effect.asVoid
    ),

  addWorktreeForBranch: (repoPath, destPath, branch, { remoteOnly }) =>
    runGit(
      remoteOnly
        ? ["worktree", "add", "--track", "-b", branch, destPath, `origin/${branch}`]
        : ["worktree", "add", destPath, branch],
      repoPath,
    ).pipe(Effect.asVoid),

  branchLocation: (repoPath, branch) =>
    !existsSync(repoPath)
      ? Effect.fail(missingRepoError(repoPath, "git rev-parse --verify"))
      : Effect.all({
          local: refExists(`refs/heads/${branch}`, repoPath),
          remote: refExists(`refs/remotes/origin/${branch}`, repoPath),
        }),

  worktreePathForBranch: (repoPath, branch) =>
    runGit(["worktree", "list", "--porcelain"], repoPath).pipe(
      Effect.map((out) => {
        // Records are blank-line separated: "worktree <path>\nHEAD ..\nbranch refs/heads/<b>"
        for (const record of out.split("\n\n")) {
          const lines = record.split("\n")
          const wt = lines.find((l) => l.startsWith("worktree "))
          const br = lines.find((l) => l.startsWith("branch "))
          if (wt && br === `branch refs/heads/${branch}`) return wt.slice("worktree ".length)
        }
        return null
      }),
    ),

  validateBranchName: (repoPath, branch) =>
    (branch.startsWith("-")
      ? Effect.fail(new GitError({ message: `invalid branch name: ${branch}`, command: "git check-ref-format", stderr: "" }))
      : runGit(["check-ref-format", "--branch", branch], repoPath)
    ).pipe(
      Effect.asVoid,
      Effect.mapError((e) => new GitError({ ...e, message: `invalid branch name: ${branch}` })),
    ),

  fetch: (repoPath, remote = "origin") =>
    // Bounded: an unreachable or slow remote must not hold worktree creation
    // (and its "cloning…" placeholder) hostage. Callers treat failure as
    // "use whatever refs we already have".
    runGit(["fetch", remote, "--quiet"], repoPath, { timeoutMs: FETCH_TIMEOUT_MS }).pipe(Effect.asVoid),

  // Robust removal:
  //   1. rm -rf the directory directly (fast, can't hang waiting on git).
  //   2. Run `git worktree prune` with a 5s timeout to clean stale records.
  // We intentionally do NOT call `git worktree remove --force` because that
  // can hang indefinitely (lock files, dirty working trees, network mounts),
  // which previously caused the whole delete pipeline to stall and the DB
  // row to never get removed.
  removeWorktree: (repoPath, worktreePath) =>
    Effect.gen(function* () {
      yield* Effect.tryPromise({
        try: () => rm(worktreePath, { recursive: true, force: true }),
        catch: (e) => new GitError({
          message: `rm -rf failed`,
          command: `rm -rf ${worktreePath}`,
          stderr: String(e),
        }),
      }).pipe(Effect.catchAll(() => Effect.void))
      yield* runGit(["worktree", "prune"], repoPath, { timeoutMs: 5000 }).pipe(
        Effect.asVoid,
        Effect.catchAll(() => Effect.void),
      )
    }),

  isBranchMerged: (repoPath, branch, into = "main") =>
    runGit(["branch", "--merged", into], repoPath).pipe(
      Effect.map((output) =>
        output
          .split("\n")
          .map((line) => line.trim().replace(/^\*\s*/, ""))
          .includes(branch)
      )
    ),

  listBranches: (repoPath) =>
    runGit(["branch", "--format=%(refname:short)"], repoPath).pipe(
      Effect.map((output) => output.split("\n").filter((b) => b.length > 0))
    ),

  // Fails with a readable message when `path` isn't inside a git repository.
  resolveRepoRoot: (path) =>
    !existsSync(path) ? Effect.fail(new GitError({
      message: `${path} does not exist`,
      command: "git rev-parse --show-toplevel",
      stderr: "",
    })) : runGit(["rev-parse", "--show-toplevel"], path).pipe(
      Effect.mapError((e) => new GitError({ ...e, message: `${path} is not a git repository` })),
    ),

  // Picks the ref new worktrees branch from: the remote's default branch when
  // there is one, otherwise the local HEAD. Repos with no remote, or whose
  // default branch isn't `main`, used to fail on a hardcoded `origin/main`.
  resolveBaseBranch: (repoPath) =>
    Effect.gen(function* () {
      // Without this, every probe below fails on the missing cwd and we'd
      // misreport a moved/deleted repo as "no commits yet".
      if (!existsSync(repoPath)) {
        return yield* missingRepoError(repoPath, "git rev-parse --verify HEAD")
      }
      const originHead = yield* runGit(
        ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
        repoPath,
      ).pipe(Effect.catchAll(() => Effect.succeed("")))
      const candidates = [originHead, "origin/main", "origin/master", "HEAD"].filter(Boolean)
      for (const ref of candidates) {
        if (yield* refExists(ref, repoPath)) return ref
      }
      return yield* new GitError({
        message: "repository has no commits yet; make an initial commit first",
        command: "git rev-parse --verify HEAD",
        stderr: "",
      })
    }),
})
