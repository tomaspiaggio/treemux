import { join } from "node:path"
import { homedir } from "node:os"

export const safeSegment = (name: string): string => {
  const s = name.replace(/[\/\\\x00]/g, "-").trim()
  if (s === "" || /^\.+$/.test(s)) return s.replace(/\./g, "_") || "_"
  return s
}

const TREEMUX_DIR = join(homedir(), ".treemux")

export const paths = {
  root: TREEMUX_DIR,
  config: join(TREEMUX_DIR, "config.json"),
  worktrees: join(TREEMUX_DIR, "worktrees"),
  // The project name is user input; it becomes exactly one path segment, never
  // a separator or a "."/".." that could climb out of the worktrees dir.
  worktree: (projectName: string, branch: string) =>
    join(TREEMUX_DIR, "worktrees", safeSegment(projectName), branch),
} as const
