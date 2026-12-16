import { Context, Effect, Layer } from "effect"
import { rm } from "node:fs/promises"
import { GitError } from "../models/Errors.js"

const runGit = (args: string[], cwd: string): Effect.Effect<string, GitError> =>
  Effect.tryPromise({
    try: async () => {
      const proc = Bun.spawn(["git", ...args], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      if (exitCode !== 0) {
        throw { stderr, exitCode }
      }
      return stdout.trim()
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

  fetch: (repoPath, remote = "origin") =>
    runGit(["fetch", remote, "--quiet"], repoPath).pipe(Effect.asVoid),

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
      yield* runGit(["worktree", "prune"], repoPath).pipe(
        Effect.asVoid,
        Effect.timeout("5 seconds"),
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
    runGit(["rev-parse", "--show-toplevel"], path).pipe(
      Effect.mapError((e) => new GitError({ ...e, message: `${path} is not a git repository` })),
    ),

  // Picks the ref new worktrees branch from: the remote's default branch when
  // there is one, otherwise the local HEAD. Repos with no remote, or whose
  // default branch isn't `main`, used to fail on a hardcoded `origin/main`.
  resolveBaseBranch: (repoPath) =>
    Effect.gen(function* () {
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
