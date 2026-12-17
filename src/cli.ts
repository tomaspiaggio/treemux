import { Effect, Layer } from "effect"
import { realpathSync } from "node:fs"
import { DatabaseServiceLive } from "./services/DatabaseService.js"
import { ConfigServiceLive } from "./services/ConfigService.js"
import { GitServiceLive } from "./services/GitService.js"
import { ProjectServiceLive } from "./services/ProjectService.js"
import { ProjectService } from "./services/ProjectService.js"
import { WorktreeService, WorktreeServiceLive } from "./services/WorktreeService.js"
import { SetupService, SetupServiceLive } from "./services/SetupService.js"
import { DatabaseService } from "./services/DatabaseService.js"
import { ConfigService } from "./services/ConfigService.js"
import type { CommandType, Project, WorktreeEntry } from "./models/Config.js"
import { getSetting, isCommandType, setSetting, settingKeys } from "./utils/settings.js"

const ConfigLayer = ConfigServiceLive.pipe(Layer.provide(DatabaseServiceLive))
const BaseLayer = Layer.mergeAll(ConfigLayer, DatabaseServiceLive, GitServiceLive)
const FullLayer = ProjectServiceLive.pipe(Layer.provide(BaseLayer), Layer.merge(BaseLayer))
const WorktreeLayer = Layer.mergeAll(
  WorktreeServiceLive.pipe(Layer.provide(BaseLayer)),
  BaseLayer,
  SetupServiceLive,
)

export const USAGE = `treemux — git worktree manager with an embedded agent terminal per worktree

Usage:
  treemux                       Start the TUI (needs an interactive terminal)
  treemux project add --name <name> --repo <path> [--command claude|codex|opencode|custom]
                      [--custom-command "cmd"] [--pr-instructions "..."] [--setup "cmd"]...
  treemux project list
  treemux project remove <id>
  treemux worktree add --branch <branch> [--project <name|id>] [--display-name <label>]
                       [--base <ref>] [--pr <number>] [--command <cmd>]
                       [--parent <worktree-id> | --no-parent] [--no-setup] [--json]
  treemux worktree list [--project <name|id>] [--json]
  treemux --help

\`worktree add\` checks out the branch if it exists locally or on origin, otherwise
creates it from --base (default: the project's base branch). --project defaults to
the project of the current directory. Run inside a treemux worktree, the new one
nests under it (--no-parent to opt out). A running TUI picks the new worktree up.`

const fail = (msg: string): true => {
  console.error(msg)
  process.exitCode = 1
  return true
}

export async function handleCli(args: string[]): Promise<boolean> {
  const [cmd, sub] = args

  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(USAGE)
    return true
  }

  if (cmd === "worktree") {
    if (sub === "add") return runWorktreeAdd(args.slice(2))
    if (sub === "list") return runWorktreeList(args.slice(2))
    return fail("Usage: treemux worktree <add|list>  (see treemux --help)")
  }

  if (cmd === "project") {
    if (sub === "add") {
      return runProjectAdd(args.slice(2))
    }
    if (sub === "list") {
      return runProjectList()
    }
    if (sub === "remove") {
      return runProjectRemove(args.slice(2))
    }
    console.log("Usage: treemux project <add|list|remove>")
    return true
  }

  return false
}

// Flags that never take a value, so `--no-setup feat/x` doesn't eat feat/x.
const BOOLEAN_FLAGS = new Set(["no-setup", "json", "no-parent"])

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg.startsWith("--")) {
      const key = arg.slice(2)
      const value = args[i + 1]
      if (!BOOLEAN_FLAGS.has(key) && value !== undefined && !value.startsWith("--")) {
        flags[key] = value
        i++
      } else {
        flags[key] = "true"
      }
    }
  }
  return flags
}

async function runProjectAdd(args: string[]): Promise<boolean> {
  const flags = parseFlags(args)
  const name = flags["name"]
  const repo = flags["repo"]

  if (!name || !repo) {
    console.log('Usage: treemux project add --name <name> --repo <path> [--command claude|codex|opencode|custom] [--custom-command "cmd"] [--pr-instructions "..."] [--setup "cmd1" --setup "cmd2"]')
    return true
  }

  const command = (flags["command"] ?? "claude") as CommandType
  const customCommand = flags["custom-command"]
  const prInstructions = flags["pr-instructions"]
  const setupScripts: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--setup" && args[i + 1]) {
      setupScripts.push(args[i + 1]!)
    }
  }

  await Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* ProjectService
      const project = yield* svc.add({
        name,
        repoPath: repo,
        setupScript: setupScripts,
        defaultCommand: command,
        customCommand,
        prInstructions,
      })
      console.log(`Project added: ${project.name} (${project.id})`)
      console.log(`  Repo: ${project.repoPath}`)
      console.log(`  Command: ${project.defaultCommand}`)
      if (setupScripts.length > 0) {
        console.log(`  Setup: ${setupScripts.join("; ")}`)
      }
    }).pipe(Effect.provide(FullLayer))
  )

  return true
}

async function runProjectList(): Promise<boolean> {
  await Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* ProjectService
      const projects = yield* svc.list()
      if (projects.length === 0) {
        console.log("No projects registered. Add one with: treemux project add --name <name> --repo <path>")
        return
      }
      for (const p of projects) {
        console.log(`  ${p.name} (${p.id})`)
        console.log(`    Repo: ${p.repoPath}`)
        console.log(`    Command: ${p.defaultCommand}`)
        if (p.setupScript.length > 0) {
          console.log(`    Setup: ${p.setupScript.join("; ")}`)
        }
        if (p.prInstructions) {
          console.log(`    PR instructions: ${p.prInstructions}`)
        }
      }
    }).pipe(Effect.provide(FullLayer))
  )
  return true
}

async function runProjectRemove(args: string[]): Promise<boolean> {
  const id = args[0]
  if (!id) {
    console.log("Usage: treemux project remove <id>")
    return true
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* ProjectService
      yield* svc.remove(id)
      console.log(`Project removed: ${id}`)
    }).pipe(
      Effect.provide(FullLayer),
      Effect.catchAll((e) => {
        console.error(`Error: ${e}`)
        return Effect.void
      })
    )
  )
  return true
}

// --project accepts a name or id; without it, use the project of the current
// directory (inside one of its treemux worktrees or its main checkout).
const resolveProject = (projects: readonly Project[], worktrees: readonly WorktreeEntry[], flag?: string) => {
  const live = projects.filter((p) => !p.deletedAt)
  if (flag) return live.find((p) => p.name === flag) ?? live.find((p) => p.id === flag) ?? null
  const envWt = process.env.TREEMUX_WORKTREE_ID
  const cwd = realpath(process.cwd())
  const inside = (dir: string) => {
    const d = realpath(dir)
    return cwd === d || cwd.startsWith(d + "/")
  }
  const wt = worktrees.find((w) => (envWt && w.id === envWt) || inside(w.path))
  if (wt) return live.find((p) => p.id === wt.projectId) ?? null
  return live.find((p) => inside(p.repoPath)) ?? null
}

const realpath = (p: string) => {
  try { return realpathSync(p) } catch { return p }
}

async function runWorktreeAdd(args: string[]): Promise<boolean> {
  const flags = parseFlags(args)
  const branch = flags["branch"]
  if (!branch || branch === "true") {
    return fail("Usage: treemux worktree add --branch <branch> [--project <name|id>] [--display-name <label>] [--base <ref>] [--pr <number>] [--command <cmd>] [--parent <id> | --no-parent] [--no-setup] [--json]")
  }
  const pr = flags["pr"] !== undefined ? Number(flags["pr"]) : undefined
  if (pr !== undefined && !(Number.isInteger(pr) && pr > 0)) return fail(`--pr must be a positive integer, got ${flags["pr"]}`)
  const command = flags["command"]
  if (command !== undefined && !isCommandType(command)) return fail(`--command must be one of claude, codex, opencode, custom`)
  const json = flags["json"] === "true"

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const config = yield* ConfigService
      const wtSvc = yield* WorktreeService
      const { db } = yield* DatabaseService
      const cfg = yield* config.load
      const project = resolveProject(cfg.projects, cfg.worktrees, flags["project"])
      if (!project) {
        return yield* Effect.fail(
          flags["project"]
            ? `Unknown project: ${flags["project"]}`
            : "Not inside a treemux project; pass --project <name>",
        )
      }
      const res = yield* wtSvc.add({
        projectId: project.id,
        branchName: branch,
        displayName: flags["display-name"],
        baseBranch: flags["base"],
        // Run from inside a treemux worktree (an agent's shell), the new
        // worktree nests under it unless told otherwise.
        parentId: flags["no-parent"] === "true" ? undefined : flags["parent"] ?? process.env.TREEMUX_WORKTREE_ID,
      })
      const id = res.entry.id
      if (pr !== undefined) setSetting(db, settingKeys.mcpPr(id), JSON.stringify({ number: pr }))
      if (command) setSetting(db, settingKeys.worktreeCommand(id), command)

      let setup: "ran" | "none" | "skipped" = "none"
      if (res.existed || flags["no-setup"] === "true") setup = "skipped"
      else if (project.setupScript.length > 0) {
        if (!json) console.log(`Running setup in ${res.entry.path}…`)
        const setupSvc = yield* SetupService
        yield* setupSvc.runSetup(res.entry.path, project.setupScript).pipe(
          Effect.mapError((e) => `Worktree created at ${res.entry.path}, but setup failed: ${e.message}`),
        )
        setup = "ran"
      }
      return { project, res, setup, prNumber: pr ?? prFrom(getSetting(db, settingKeys.mcpPr(id))) }
    }).pipe(
      Effect.provide(WorktreeLayer),
      Effect.scoped,
      Effect.mapError((e) => (typeof e === "string" ? e : describe(e))),
      Effect.either,
    ),
  )
  if (result._tag === "Left") return fail(`Error: ${result.left}`)
  const { project, res, setup, prNumber } = result.right
  const out = {
    worktreeId: res.entry.id,
    path: res.entry.path,
    branch: res.entry.branchName,
    displayName: res.entry.displayName,
    projectName: project.name,
    parentWorktreeId: res.entry.parentId ?? null,
    alreadyExisted: res.existed,
    branchCreated: res.branchCreated,
    prNumber,
    setup,
  }
  if (json) {
    console.log(JSON.stringify(out, null, 2))
  } else {
    console.log(`${res.existed ? "Already exists" : "Worktree added"}: ${out.displayName} (${out.worktreeId})`)
    console.log(`  Branch: ${out.branch}${res.existed ? "" : res.branchCreated ? " (new)" : " (existing)"}`)
    console.log(`  Path: ${out.path}`)
    if (prNumber) console.log(`  PR: #${prNumber}`)
  }
  return true
}

async function runWorktreeList(args: string[]): Promise<boolean> {
  const flags = parseFlags(args)
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const config = yield* ConfigService
      const { db } = yield* DatabaseService
      const cfg = yield* config.load
      let projectId: string | undefined
      if (flags["project"]) {
        const p = resolveProject(cfg.projects, cfg.worktrees, flags["project"])
        if (!p) return yield* Effect.fail(`Unknown project: ${flags["project"]}`)
        projectId = p.id
      }
      return cfg.worktrees
        .filter((w) => w.status !== "archived" && (!projectId || w.projectId === projectId))
        .map((w) => ({
          worktreeId: w.id,
          projectName: cfg.projects.find((p) => p.id === w.projectId)?.name ?? "",
          branch: w.branchName,
          displayName: w.displayName,
          path: w.path,
          parentWorktreeId: w.parentId ?? null,
          prNumber: prFrom(getSetting(db, settingKeys.mcpPr(w.id))),
        }))
    }).pipe(
      Effect.provide(BaseLayer),
      Effect.scoped,
      Effect.mapError((e) => (typeof e === "string" ? e : describe(e))),
      Effect.either,
    ),
  )
  if (result._tag === "Left") return fail(`Error: ${result.left}`)
  const rows = result.right
  if (flags["json"] === "true") {
    console.log(JSON.stringify(rows, null, 2))
    return true
  }
  if (rows.length === 0) {
    console.log("No worktrees.")
    return true
  }
  for (const r of rows) {
    console.log(`  ${r.projectName}/${r.displayName}${r.prNumber ? ` #${r.prNumber}` : ""} (${r.worktreeId})`)
    console.log(`    Branch: ${r.branch}`)
    console.log(`    Path: ${r.path}`)
  }
  return true
}

const prFrom = (raw: string | null): number | null => {
  if (!raw) return null
  try {
    const n = (JSON.parse(raw) as { number?: number })?.number
    return typeof n === "number" ? n : null
  } catch {
    return null
  }
}

const describe = (e: unknown): string => {
  const err = e as { _tag?: string; message?: string; stderr?: string; projectId?: string }
  if (err?._tag === "ProjectNotFoundError") return `Unknown project: ${err.projectId}`
  return [err?.message ?? String(e), err?.stderr?.trim()].filter(Boolean).join("\n")
}
