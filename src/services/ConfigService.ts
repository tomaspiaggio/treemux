import { Context, Effect, Layer } from "effect"
import { TreemuxConfig, Project, WorktreeEntry } from "../models/Config.js"
import { ConfigReadError, ConfigWriteError } from "../models/Errors.js"
import { DatabaseService } from "./DatabaseService.js"

export class ConfigService extends Context.Tag("ConfigService")<
  ConfigService,
  {
    readonly load: Effect.Effect<TreemuxConfig, ConfigReadError>
    readonly save: (config: TreemuxConfig) => Effect.Effect<void, ConfigWriteError>
    readonly update: (
      fn: (config: TreemuxConfig) => TreemuxConfig
    ) => Effect.Effect<TreemuxConfig, ConfigReadError | ConfigWriteError>
    // Persist just the sidebar ordering of worktrees (cheap UPDATEs, no full
    // rewrite). `orderedIds` is the desired top-to-bottom order; each id's
    // position becomes its sort_order. Ids not present are left untouched.
    readonly saveOrder: (
      orderedIds: readonly string[]
    ) => Effect.Effect<void, ConfigWriteError>
  }
>() {}

interface ProjectRow {
  id: string
  name: string
  repo_path: string
  setup_script: string
  default_command: string
  custom_command: string | null
  pr_instructions: string | null
  deleted_at: string | null
  created_at: string
  updated_at: string
}

interface WorktreeRow {
  id: string
  project_id: string
  branch_name: string
  path: string
  display_name: string
  description: string
  status: string
  sort_order: number | null
  branch_name_generated: number
  parent_id: string | null
  created_at: string
  updated_at: string
}

const rowToProject = (row: ProjectRow): Project =>
  new Project({
    id: row.id,
    name: row.name,
    repoPath: row.repo_path,
    setupScript: JSON.parse(row.setup_script) as string[],
    defaultCommand: row.default_command as "claude" | "codex" | "opencode" | "custom",
    customCommand: row.custom_command ?? undefined,
    prInstructions: row.pr_instructions ?? undefined,
    deletedAt: row.deleted_at ?? undefined,
  })

const rowToWorktree = (row: WorktreeRow): WorktreeEntry =>
  new WorktreeEntry({
    id: row.id,
    projectId: row.project_id,
    branchName: row.branch_name,
    path: row.path,
    displayName: row.display_name,
    description: row.description,
    status: row.status as "active" | "merged" | "archived",
    sortOrder: row.sort_order ?? undefined,
    branchNameGenerated: row.branch_name_generated === 1,
    parentId: row.parent_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })

export const ConfigServiceLive = Layer.effect(
  ConfigService,
  Effect.gen(function* () {
    const { db } = yield* DatabaseService

    const loadConfig = (): TreemuxConfig => {
      const projects = db.query("SELECT * FROM projects ORDER BY name").all() as ProjectRow[]
      // Honour the persisted sidebar order (sort_order). Worktrees that don't
      // have one yet (freshly created, or pre-dating this feature) sort to the
      // top in newest-first order, matching the old created_at DESC behaviour.
      const worktrees = db
        .query(
          "SELECT * FROM worktrees ORDER BY (sort_order IS NULL) DESC, sort_order ASC, created_at DESC"
        )
        .all() as WorktreeRow[]
      return new TreemuxConfig({
        projects: projects.map(rowToProject),
        worktrees: worktrees.map(rowToWorktree),
      })
    }

    // Writes the config as a diff against what's in the DB: upsert every row we
    // were given and delete only rows that are gone. A blanket
    // `DELETE FROM worktrees` would cascade into worktree_locks (FK ON DELETE
    // CASCADE) and silently drop every instance's locks on any config write.
    const writeConfig = (config: TreemuxConfig) => {
      const upsertProject = db.prepare(`
        INSERT INTO projects (id, name, repo_path, setup_script, default_command, custom_command, pr_instructions, deleted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          repo_path = excluded.repo_path,
          setup_script = excluded.setup_script,
          default_command = excluded.default_command,
          custom_command = excluded.custom_command,
          pr_instructions = excluded.pr_instructions,
          deleted_at = excluded.deleted_at,
          updated_at = datetime('now')
      `)
      const upsertWorktree = db.prepare(`
        INSERT INTO worktrees (id, project_id, branch_name, path, display_name, description, status, sort_order, branch_name_generated, parent_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          project_id = excluded.project_id,
          branch_name = excluded.branch_name,
          path = excluded.path,
          display_name = excluded.display_name,
          description = excluded.description,
          status = excluded.status,
          sort_order = excluded.sort_order,
          branch_name_generated = excluded.branch_name_generated,
          parent_id = excluded.parent_id,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `)
      const deleteWorktree = db.prepare("DELETE FROM worktrees WHERE id = ?")
      const deleteProject = db.prepare("DELETE FROM projects WHERE id = ?")

      const keepWorktrees = new Set(config.worktrees.map((w) => w.id))
      const keepProjects = new Set(config.projects.map((p) => p.id))
      const existingWorktrees = db.query("SELECT id FROM worktrees").all() as { id: string }[]
      const existingProjects = db.query("SELECT id FROM projects").all() as { id: string }[]

      // Deletions first so a removed project's name is free for a new row.
      for (const { id } of existingWorktrees) if (!keepWorktrees.has(id)) deleteWorktree.run(id)
      for (const { id } of existingProjects) if (!keepProjects.has(id)) deleteProject.run(id)

      for (const p of config.projects) {
        upsertProject.run(
          p.id,
          p.name,
          p.repoPath,
          JSON.stringify(p.setupScript),
          p.defaultCommand,
          p.customCommand ?? null,
          p.prInstructions ?? null,
          p.deletedAt ?? null
        )
      }
      for (const w of config.worktrees) {
        upsertWorktree.run(
          w.id,
          w.projectId,
          w.branchName,
          w.path,
          w.displayName,
          w.description,
          w.status,
          w.sortOrder ?? null,
          w.branchNameGenerated ? 1 : 0,
          w.parentId ?? null,
          w.createdAt,
          w.updatedAt
        )
      }
    }

    const saveConfig = (config: TreemuxConfig) => {
      db.transaction(() => writeConfig(config))()
    }

    // Read-modify-write in one IMMEDIATE transaction so two treemux instances
    // (or the CLI) sharing the DB can't interleave and lose each other's writes.
    const updateConfig = (fn: (config: TreemuxConfig) => TreemuxConfig): TreemuxConfig =>
      db.transaction(() => {
        const updated = fn(loadConfig())
        writeConfig(updated)
        return updated
      }).immediate()

    const saveOrder = (orderedIds: readonly string[]) => {
      const tx = db.transaction(() => {
        const upd = db.prepare("UPDATE worktrees SET sort_order = ? WHERE id = ?")
        orderedIds.forEach((id, i) => upd.run(i, id))
      })
      tx()
    }

    return {
      load: Effect.try({
        try: () => loadConfig(),
        catch: (e) =>
          new ConfigReadError({
            message: `Failed to load config from DB: ${e}`,
            path: "treemux.db",
          }),
      }),

      save: (config: TreemuxConfig) =>
        Effect.try({
          try: () => saveConfig(config),
          catch: (e) =>
            new ConfigWriteError({
              message: `Failed to save config to DB: ${e}`,
              path: "treemux.db",
            }),
        }),

      update: (fn: (config: TreemuxConfig) => TreemuxConfig) =>
        Effect.try({
          try: () => updateConfig(fn),
          catch: (e) =>
            new ConfigReadError({
              message: `Failed to update config in DB: ${e}`,
              path: "treemux.db",
            }),
        }),

      saveOrder: (orderedIds: readonly string[]) =>
        Effect.try({
          try: () => saveOrder(orderedIds),
          catch: (e) =>
            new ConfigWriteError({
              message: `Failed to save worktree order to DB: ${e}`,
              path: "treemux.db",
            }),
        }),
    }
  })
)
