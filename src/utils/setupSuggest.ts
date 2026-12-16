// Ask the project's coding agent to propose setup commands for a fresh
// worktree (e.g. `pnpm i`, `cp <repo>/.env .env`). Runs the agent headless
// with read-only access, and falls back to lockfile detection when the agent
// isn't available or fails.
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import type { CommandType } from "../models/Config.js"

const TIMEOUT_MS = 90_000
const MAX_LINES = 10

export const buildSetupPrompt = (repoPath: string, untrackedEnv: readonly string[]) => `\
You are choosing setup commands that run automatically inside a brand-new git worktree of the repository in the current directory, right after \`git worktree add\`. The worktree contains only tracked files: no installed dependencies, no build output, and no untracked files such as .env.

Inspect the repo (lockfiles, package.json scripts, README, Makefile, pyproject, .env.example, etc.) and decide the minimal commands a developer needs before they can work: install dependencies with the right package manager, copy local env files, and run required codegen.
${untrackedEnv.length > 0
    ? `These untracked env files exist in the main checkout and should usually be copied in: ${untrackedEnv.map(f => `cp ${join(repoPath, f)} ${f}`).join("; ")}`
    : "There are no untracked env files in the main checkout."}

Reply with ONLY the shell commands, one per line, in order. No commentary, no numbering, no code fences. Reply with nothing if no setup is needed.`

/** Untracked .env-style files at the repo root (gitignored, so missing from worktrees). */
export const findUntrackedEnvFiles = (repoPath: string): string[] => {
  let names: string[]
  try { names = readdirSync(repoPath) } catch { return [] }
  const candidates = names.filter(n => /^\.env(\..+)?$/.test(n) && !/\.(example|sample|template)$/.test(n))
  if (candidates.length === 0) return []
  const r = Bun.spawnSync(["git", "ls-files", "--error-unmatch", ...candidates], { cwd: repoPath, stderr: "pipe" })
  if (r.exitCode === 0) return [] // all tracked
  // Re-check individually to find the untracked ones.
  return candidates.filter(n =>
    Bun.spawnSync(["git", "ls-files", "--error-unmatch", n], { cwd: repoPath, stderr: "pipe" }).exitCode !== 0)
}

/** Deterministic fallback based on lockfiles. */
export const heuristicSetup = (repoPath: string): string[] => {
  const has = (f: string) => existsSync(join(repoPath, f))
  const out: string[] = []
  if (has("pnpm-lock.yaml")) out.push("pnpm i")
  else if (has("bun.lock") || has("bun.lockb")) out.push("bun install")
  else if (has("yarn.lock")) out.push("yarn")
  else if (has("package-lock.json")) out.push("npm ci")
  else if (has("package.json")) out.push("npm i")
  if (has("uv.lock")) out.push("uv sync")
  else if (has("poetry.lock")) out.push("poetry install")
  if (has("Gemfile.lock")) out.push("bundle install")
  if (has("go.mod")) out.push("go mod download")
  for (const f of findUntrackedEnvFiles(repoPath)) out.push(`cp ${join(repoPath, f)} ${f}`)
  return out
}

/** Turn agent prose into a clean command list. */
export const parseSuggestion = (text: string): string[] =>
  text
    .split("\n")
    .map(l => l.trim())
    .filter(l => l && !l.startsWith("```") && !l.startsWith("#"))
    .map(l => l.replace(/^(?:[-*]|\d+[.)])\s+/, "").replace(/^\$\s+/, "").replace(/^`(.*)`$/, "$1"))
    .filter(Boolean)
    .slice(0, MAX_LINES)

const agentArgv = (command: CommandType, prompt: string): string[] | null => {
  if (command === "claude" && Bun.which("claude")) {
    return ["claude", "-p", "--model", "haiku", "--allowedTools", "Read", "Glob", "Grep", "LS", "--", prompt]
  }
  if (command === "codex" && Bun.which("codex")) {
    return ["codex", "exec", "-s", "read-only", "--skip-git-repo-check", prompt]
  }
  return null
}

export interface SetupSuggestion {
  commands: string[]
  source: "agent" | "heuristic"
}

/**
 * Suggest setup commands for `repoPath`. Resolves with the heuristic result if
 * the agent is missing, errors, or times out. Abort via `signal` (kills the agent).
 */
export const suggestSetup = async (
  repoPath: string,
  command: CommandType,
  signal?: AbortSignal,
): Promise<SetupSuggestion> => {
  const fallback = (): SetupSuggestion => ({ commands: heuristicSetup(repoPath), source: "heuristic" })
  const argv = agentArgv(command, buildSetupPrompt(repoPath, findUntrackedEnvFiles(repoPath)))
  if (!argv) return fallback()
  try {
    const proc = Bun.spawn(argv, { cwd: repoPath, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const kill = () => { try { proc.kill() } catch {} }
    signal?.addEventListener("abort", kill, { once: true })
    const timer = setTimeout(kill, TIMEOUT_MS)
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    clearTimeout(timer)
    signal?.removeEventListener("abort", kill)
    if (signal?.aborted) return { commands: [], source: "agent" }
    if (code !== 0) return fallback()
    return { commands: parseSuggestion(stdout), source: "agent" }
  } catch {
    return fallback()
  }
}
