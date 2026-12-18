import type { Database } from "bun:sqlite"
import { CommandType } from "../models/Config.js"

// app_settings keys shared between the TUI, the MCP tools and the CLI. The CLI
// runs in a separate process and the TUI picks its writes up from the DB, so
// both sides must agree on these.
export const settingKeys = {
  // Authoritative PR reported by an agent (or `worktree add --pr`): JSON {number, url?, state?}.
  mcpPr: (worktreeId: string) => `mcp_pr_${worktreeId}`,
  // PR number the user dismissed from the PR panel; the gh poll ignores it.
  dismissedPr: (worktreeId: string) => `pr_dismissed_${worktreeId}`,
  // Per-worktree override of the project's default command.
  worktreeCommand: (worktreeId: string) => `worktree_command_${worktreeId}`,
} as const

export const getSetting = (db: Database, key: string): string | null => {
  const row = db.query("SELECT value FROM app_settings WHERE key = ?").get(key) as { value: string } | null
  return row?.value ?? null
}

export const setSetting = (db: Database, key: string, value: string): void => {
  db.query(
    "INSERT INTO app_settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value)
}

export const COMMAND_TYPES: readonly CommandType[] = CommandType.literals

export const isCommandType = (s: string): s is CommandType =>
  (COMMAND_TYPES as readonly string[]).includes(s)
