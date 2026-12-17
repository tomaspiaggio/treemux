import { Context, Effect, Layer } from "effect"
import { nanoid } from "nanoid"
import { existsSync, realpathSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { relative, isAbsolute } from "node:path"
import { WorktreeEntry } from "../models/Config.js"
import {
  ConfigReadError,
  ConfigWriteError,
  GitError,
  ProjectNotFoundError,
  WorktreeCreateError,
  WorktreeDeleteError,
} from "../models/Errors.js"
import { paths } from "../utils/paths.js"
import { ConfigService } from "./ConfigService.js"
import { GitService } from "./GitService.js"

export class WorktreeService extends Context.Tag("WorktreeService")<
  WorktreeService,
  {
    readonly create: (params: {
      projectId: string
      branchName: string
      displayName?: string
      baseBranch?: string
      command?: string
      branchNameGenerated?: boolean
    }) => Effect.Effect<
      WorktreeEntry,
      | WorktreeCreateError
      | GitError
      | ConfigReadError
      | ConfigWriteError
      | ProjectNotFoundError
    >
    // Agent/CLI entry point: create a worktree for `branchName`, checking out
    // the branch if it already exists (locally or on origin) or creating it
    // from `baseBranch` otherwise. If treemux already manages a worktree for
    // that branch, returns it (restoring it if archived) with existed: true.
    readonly add: (params: {
      projectId: string
      branchName: string
      displayName?: string
      baseBranch?: string
      // undefined = auto-detect; true = the branch must already exist;
      // false = always create a new branch.
      existing?: boolean
      // Nest the new worktree under this one (resolved to its root, so
      // nesting stays one level deep). Ignored when the worktree already
      // existed, or when the parent is unknown / in another project.
      parentId?: string
    }) => Effect.Effect<
      AddWorktreeResult,
      | WorktreeCreateError
      | GitError
      | ConfigReadError
      | ConfigWriteError
      | ProjectNotFoundError
    >
    // Removes the worktree and all of its children.
    readonly remove: (
      worktreeId: string
    ) => Effect.Effect<
      void,
      WorktreeDeleteError | GitError | ConfigReadError | ConfigWriteError
    >
    // Archives the worktree and its active children.
    readonly archive: (
      worktreeId: string
    ) => Effect.Effect<
      WorktreeEntry,
      WorktreeDeleteError | ConfigReadError | ConfigWriteError
    >
    readonly rename: (
      worktreeId: string,
      displayName: string
    ) => Effect.Effect<
      WorktreeEntry,
      WorktreeDeleteError | ConfigReadError | ConfigWriteError
    >
    readonly renameBranch: (
      worktreeId: string,
      branchName: string,
      displayName?: string
    ) => Effect.Effect<
      WorktreeEntry,
      WorktreeDeleteError | ConfigReadError | ConfigWriteError
    >
    // Restores the worktree and its archived children.
    readonly restore: (
      worktreeId: string
    ) => Effect.Effect<
      WorktreeEntry,
      WorktreeDeleteError | ConfigReadError | ConfigWriteError
    >
    readonly listArchived: (
      projectId?: string
    ) => Effect.Effect<readonly WorktreeEntry[], ConfigReadError>
    readonly list: (
      projectId?: string
    ) => Effect.Effect<readonly WorktreeEntry[], ConfigReadError>
    // Persist the sidebar order. `orderedIds` is the desired top-to-bottom
    // order of active worktrees; each id's position becomes its sort_order.
    readonly reorder: (
      orderedIds: readonly string[]
    ) => Effect.Effect<void, ConfigWriteError>
    // The ref PRs should target / new worktrees branch from (e.g.
    // "origin/master"), resolved once per project and cached.
    readonly baseBranchFor: (
      projectId: string
    ) => Effect.Effect<string, GitError | ConfigReadError | ProjectNotFoundError>
    readonly checkMerged: (
      worktreeId: string
    ) => Effect.Effect<boolean, GitError | ConfigReadError>
  }
>() {}

export interface AddWorktreeResult {
  entry: WorktreeEntry
  // True when treemux already had this worktree and no git work was done.
  existed: boolean
  // True when a new branch was created (vs. checking out an existing one).
  branchCreated: boolean
}

const samePath = (a: string, b: string): boolean => {
  const real = (p: string) => { try { return realpathSync(p) } catch { return p } }
  return real(a) === real(b)
}

export const WorktreeServiceLive = Layer.effect(
  WorktreeService,
  Effect.gen(function* () {
    const config = yield* ConfigService
    const git = yield* GitService

    // A soft-deleted project (see ProjectService.remove) lingers only to keep
    // its still-open worktrees alive. Once the last active worktree of such a
    // project is archived or removed, there's nothing left to keep working — so
    // free any remaining (archived) worktrees from disk and purge the project
    // record along with all its worktree rows. No-op for live projects.
    const baseBranchCache = new Map<string, string>()

    const purgeOrphanedProject = (projectId: string) =>
      Effect.gen(function* () {
        const cfg = yield* config.load
        const project = cfg.projects.find((p) => p.id === projectId)
        if (!project || !project.deletedAt) return
        const worktrees = cfg.worktrees.filter((w) => w.projectId === projectId)
        if (worktrees.some((w) => w.status !== "archived")) return
        for (const wt of worktrees) {
          yield* git.removeWorktree(project.repoPath, wt.path).pipe(
            Effect.catchAll(() => Effect.void)
          )
        }
        yield* config.update((c) => ({
          ...c,
          projects: c.projects.filter((p) => p.id !== projectId),
          worktrees: c.worktrees.filter((w) => w.projectId !== projectId),
        }) as typeof c)
      })

    return {
      create: (params) =>
        Effect.gen(function* () {
          const cfg = yield* config.load
          const project = cfg.projects.find((p) => p.id === params.projectId)
          if (!project) {
            return yield* new ProjectNotFoundError({ projectId: params.projectId })
          }
          const wtPath = paths.worktree(project.name, params.branchName)
          yield* Effect.tryPromise({
            try: () => mkdir(paths.worktrees, { recursive: true }),
            catch: (e) =>
              new WorktreeCreateError({
                message: `Failed to create worktrees dir: ${e}`,
                repoPath: project.repoPath,
                branch: params.branchName,
              }),
          })
          yield* git.fetch(project.repoPath).pipe(Effect.catchAll(() => Effect.void))
          const baseBranch = params.baseBranch ?? (yield* git.resolveBaseBranch(project.repoPath))
          yield* git.addWorktree(project.repoPath, wtPath, params.branchName, baseBranch)
          const now = new Date().toISOString()
          const entry = new WorktreeEntry({
            id: nanoid(),
            projectId: params.projectId,
            branchName: params.branchName,
            path: wtPath,
            displayName: params.displayName ?? params.branchName,
            branchNameGenerated: params.branchNameGenerated ?? false,
            status: "active",
            createdAt: now,
            updatedAt: now,
          })
          yield* config.update((c) =>
            new (c.constructor as typeof import("../models/Config.js").TreemuxConfig)({
              ...c,
              worktrees: [entry, ...c.worktrees],
            })
          )
          return entry
        }),

      add: (params) =>
        Effect.gen(function* () {
          const branch = params.branchName.trim()
          const cfg = yield* config.load
          const project = cfg.projects.find((p) => p.id === params.projectId)
          if (!project || project.deletedAt) {
            return yield* new ProjectNotFoundError({ projectId: params.projectId })
          }
          const fail = (message: string) =>
            new WorktreeCreateError({ message, repoPath: project.repoPath, branch })
          yield* git.validateBranchName(project.repoPath, branch)

          const reuse = (wt: WorktreeEntry) =>
            Effect.gen(function* () {
              if (wt.status !== "archived") return { entry: wt, existed: true, branchCreated: false }
              const restored = new WorktreeEntry({ ...wt, status: "active", updatedAt: new Date().toISOString() })
              yield* config.update((c) => ({
                ...c,
                worktrees: c.worktrees.map((w) => (w.id === wt.id ? restored : w)),
              }) as typeof c)
              return { entry: restored, existed: true, branchCreated: false }
            })

          const mine = cfg.worktrees.filter((w) => w.projectId === project.id && existsSync(w.path))
          const known = mine.find((w) => w.branchName === branch && w.status !== "archived")
          if (known) return yield* reuse(known)

          // Checked out somewhere already? git refuses a second checkout.
          const checkedOutAt = yield* git.worktreePathForBranch(project.repoPath, branch)
          if (checkedOutAt) {
            const owner = mine.find((w) => samePath(w.path, checkedOutAt))
            if (owner) return yield* reuse(owner)
            return yield* fail(
              `branch ${branch} is already checked out at ${checkedOutAt}, which treemux doesn't manage`,
            )
          }

          const wtPath = paths.worktree(project.name, branch)
          const rel = relative(paths.worktrees, wtPath)
          if (rel.startsWith("..") || isAbsolute(rel)) {
            return yield* fail(`branch name ${branch} would place the worktree outside ${paths.worktrees}`)
          }
          if (existsSync(wtPath)) {
            return yield* fail(`${wtPath} already exists`)
          }
          yield* Effect.tryPromise({
            try: () => mkdir(paths.worktrees, { recursive: true }),
            catch: (e) => fail(`Failed to create worktrees dir: ${e}`),
          })
          yield* git.fetch(project.repoPath).pipe(Effect.catchAll(() => Effect.void))

          const where = yield* git.branchLocation(project.repoPath, branch)
          const exists = where.local || where.remote
          if (params.existing === true && !exists) {
            return yield* fail(`branch ${branch} doesn't exist locally or on origin`)
          }
          if (params.existing === false && exists) {
            return yield* fail(`branch ${branch} already exists; pass existing: true (or omit it) to check it out`)
          }
          if (exists) {
            yield* git.addWorktreeForBranch(project.repoPath, wtPath, branch, { remoteOnly: !where.local })
          } else {
            const base = params.baseBranch ?? (yield* git.resolveBaseBranch(project.repoPath))
            yield* git.addWorktree(project.repoPath, wtPath, branch, base)
          }

          const parent = params.parentId ? cfg.worktrees.find((w) => w.id === params.parentId) : undefined
          const rootId = parent && parent.projectId === project.id ? parent.parentId ?? parent.id : undefined

          const now = new Date().toISOString()
          const label = params.displayName?.trim()
          const entry = new WorktreeEntry({
            id: nanoid(),
            projectId: project.id,
            branchName: branch,
            path: wtPath,
            displayName: label && label.length > 0 ? label : branch,
            branchNameGenerated: false,
            status: "active",
            parentId: rootId,
            createdAt: now,
            updatedAt: now,
          })
          yield* config.update((c) => ({ ...c, worktrees: [entry, ...c.worktrees] }) as typeof c)
          return { entry, existed: false, branchCreated: !exists }
        }),

      remove: (worktreeId) =>
        Effect.gen(function* () {
          const cfg = yield* config.load
          const wt = cfg.worktrees.find((w) => w.id === worktreeId)
          if (!wt) {
            return yield* new WorktreeDeleteError({
              message: `Worktree not found: ${worktreeId}`,
              worktreeId,
            })
          }
          const project = cfg.projects.find((p) => p.id === wt.projectId)
          const doomed = [wt, ...cfg.worktrees.filter((w) => w.parentId === worktreeId)]
          if (project) {
            for (const w of doomed) {
              yield* git.removeWorktree(project.repoPath, w.path).pipe(
                Effect.catchAll(() => Effect.void)
              )
            }
          }
          const ids = new Set(doomed.map((w) => w.id))
          yield* config.update((c) => ({
            ...c,
            worktrees: c.worktrees.filter((w) => !ids.has(w.id)),
          }) as typeof c)
          yield* purgeOrphanedProject(wt.projectId)
        }),

      archive: (worktreeId) =>
        Effect.gen(function* () {
          const cfg = yield* config.load
          const wt = cfg.worktrees.find((w) => w.id === worktreeId)
          if (!wt) {
            return yield* new WorktreeDeleteError({
              message: `Worktree not found: ${worktreeId}`,
              worktreeId,
            })
          }
          const now = new Date().toISOString()
          const updated = new WorktreeEntry({ ...wt, status: "archived", updatedAt: now })
          yield* config.update((c) => ({
            ...c,
            worktrees: c.worktrees.map((w) =>
              w.id === worktreeId ? updated
                : w.parentId === worktreeId && w.status !== "archived"
                  ? new WorktreeEntry({ ...w, status: "archived", updatedAt: now })
                  : w),
          }) as typeof c)
          yield* purgeOrphanedProject(wt.projectId)
          return updated
        }),

      restore: (worktreeId) =>
        Effect.gen(function* () {
          const cfg = yield* config.load
          const wt = cfg.worktrees.find((w) => w.id === worktreeId)
          if (!wt) {
            return yield* new WorktreeDeleteError({
              message: `Worktree not found: ${worktreeId}`,
              worktreeId,
            })
          }
          const now = new Date().toISOString()
          const updated = new WorktreeEntry({ ...wt, status: "active", updatedAt: now })
          yield* config.update((c) => ({
            ...c,
            worktrees: c.worktrees.map((w) =>
              w.id === worktreeId ? updated
                // Only children archived together with the parent (archive
                // stamps them with the same updatedAt) — ones archived on
                // their own earlier stay archived.
                : w.parentId === worktreeId && w.status === "archived" && w.updatedAt === wt.updatedAt
                  ? new WorktreeEntry({ ...w, status: "active", updatedAt: now })
                  : w),
          }) as typeof c)
          return updated
        }),

      listArchived: (projectId) =>
        Effect.gen(function* () {
          const cfg = yield* config.load
          const worktrees = projectId
            ? cfg.worktrees.filter((w) => w.projectId === projectId)
            : cfg.worktrees
          // Sort by archive time (updatedAt is stamped when archived) descending,
          // so the most recently deleted worktrees appear first.
          return worktrees
            .filter((w) => w.status === "archived")
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        }),

      rename: (worktreeId, displayName) =>
        Effect.gen(function* () {
          const cfg = yield* config.load
          const wt = cfg.worktrees.find((w) => w.id === worktreeId)
          if (!wt) {
            return yield* new WorktreeDeleteError({
              message: `Worktree not found: ${worktreeId}`,
              worktreeId,
            })
          }
          const updated = new WorktreeEntry({
            ...wt,
            displayName,
            // The user gave it a real name; stop nudging agents to rename.
            branchNameGenerated: false,
            updatedAt: new Date().toISOString(),
          })
          yield* config.update((c) => ({
            ...c,
            worktrees: c.worktrees.map((w) => (w.id === worktreeId ? updated : w)),
          }) as typeof c)
          return updated
        }),

      // Agent renamed the git branch. Update branchName and, separately, the
      // sidebar label: prefer an explicit short displayName when the agent
      // supplied one, otherwise fall back to mirroring the branch name (only if
      // the label still tracked the old branch). DO NOT touch path — the
      // on-disk worktree directory is derived from the original branch and does
      // not move when the branch is renamed.
      renameBranch: (worktreeId, branchName, displayName) =>
        Effect.gen(function* () {
          const cfg = yield* config.load
          const wt = cfg.worktrees.find((w) => w.id === worktreeId)
          if (!wt) {
            return yield* new WorktreeDeleteError({
              message: `Worktree not found: ${worktreeId}`,
              worktreeId,
            })
          }
          const label = displayName?.trim()
          const updated = new WorktreeEntry({
            ...wt,
            branchName,
            displayName: label && label.length > 0
              ? label
              : wt.displayName === wt.branchName ? branchName : wt.displayName,
            // The branch now has a real name.
            branchNameGenerated: false,
            updatedAt: new Date().toISOString(),
          })
          yield* config.update((c) => ({
            ...c,
            worktrees: c.worktrees.map((w) => (w.id === worktreeId ? updated : w)),
          }) as typeof c)
          return updated
        }),

      list: (projectId) =>
        Effect.gen(function* () {
          const cfg = yield* config.load
          const worktrees = projectId
            ? cfg.worktrees.filter((w) => w.projectId === projectId)
            : cfg.worktrees
          return worktrees.filter((w) => w.status !== "archived")
        }),

      reorder: (orderedIds) => config.saveOrder(orderedIds),

      baseBranchFor: (projectId) =>
        Effect.gen(function* () {
          const cached = baseBranchCache.get(projectId)
          if (cached) return cached
          const cfg = yield* config.load
          const project = cfg.projects.find((p) => p.id === projectId)
          if (!project) return yield* new ProjectNotFoundError({ projectId })
          const ref = yield* git.resolveBaseBranch(project.repoPath)
          baseBranchCache.set(projectId, ref)
          return ref
        }),

      checkMerged: (worktreeId) =>
        Effect.gen(function* () {
          const cfg = yield* config.load
          const wt = cfg.worktrees.find((w) => w.id === worktreeId)
          if (!wt) return false
          const project = cfg.projects.find((p) => p.id === wt.projectId)
          if (!project) return false
          return yield* git.isBranchMerged(project.repoPath, wt.branchName)
        }),
    }
  })
)
