import { Effect, Layer } from "effect"
import { handleCli, USAGE } from "./cli.js"
import { DatabaseServiceLive } from "./services/DatabaseService.js"
import { ConfigServiceLive } from "./services/ConfigService.js"
import { GitServiceLive } from "./services/GitService.js"
import { ProjectServiceLive } from "./services/ProjectService.js"
import { WorktreeServiceLive } from "./services/WorktreeService.js"
import { SetupServiceLive } from "./services/SetupService.js"
import { PtyServiceLive } from "./services/PtyService.js"
import { McpServiceLive } from "./services/McpService.js"
import { startApp } from "./app.js"

const args = process.argv.slice(2)

async function main() {
  const handled = await handleCli(args)
  if (handled) return
  // Anything we don't recognise must never fall through to the TUI: an agent
  // probing `treemux --version` from its shell would otherwise get a
  // full-screen app that takes over (and can kill) its own session.
  if (args.length > 0) {
    console.error(`treemux: unknown arguments: ${args.join(" ")}\n\n${USAGE}`)
    process.exit(2)
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("treemux: the TUI needs an interactive terminal. Run `treemux --help` for the CLI.")
    process.exit(1)
  }
  // Inside a treemux-managed terminal, a nested TUI would take over the
  // worktree locks and kill the sessions of the outer instance — including the
  // one it was started from.
  if (process.env.TREEMUX_WORKTREE_ID) {
    console.error("treemux: already running inside a treemux worktree; refusing to start a nested TUI.\nUse `treemux worktree add` / `treemux --help` for the CLI.")
    process.exit(1)
  }

  const ConfigLayer = ConfigServiceLive.pipe(Layer.provide(DatabaseServiceLive))
  const BaseLayer = Layer.mergeAll(
    ConfigLayer,
    DatabaseServiceLive,
    GitServiceLive,
    SetupServiceLive,
    PtyServiceLive
  )
  const WorktreeLayer = WorktreeServiceLive.pipe(Layer.provide(BaseLayer))
  const ProjectLayer = ProjectServiceLive.pipe(Layer.provide(BaseLayer))
  // McpService shares the single DatabaseServiceLive instance (memoized by
  // reference across the merged graph, same as ConfigLayer does).
  const McpLayer = McpServiceLive.pipe(Layer.provide(DatabaseServiceLive))
  const MainLayer = Layer.mergeAll(BaseLayer, WorktreeLayer, ProjectLayer, McpLayer)

  await Effect.runPromise(startApp.pipe(Effect.provide(MainLayer), Effect.scoped))
}

main().catch((e) => {
  console.error("Fatal error:", e)
  process.exit(1)
})
