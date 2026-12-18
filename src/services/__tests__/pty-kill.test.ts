import { expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PtyService, PtyServiceLive } from "../PtyService.js"

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch { return false }
}

// Sleeping a worktree must actually free its memory: the agent and everything
// it spawned have to die, even if they shrug off SIGTERM/SIGHUP (Claude Code
// survived a bare SIGTERM, so a slept session kept its whole footprint).
test("kill() takes down a stubborn leader and its children", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pty-kill-"))
  const childPidFile = join(dir, "child.pid")
  await Effect.runPromise(Effect.gen(function* () {
    const pty = yield* PtyService
    let onExitCalled = false
    const handle = yield* pty.spawn({
      worktreeId: "stubborn",
      command: "/bin/sh",
      // Ignored dispositions are inherited, so the `sleep` child is just as
      // deaf. Keep writing so the PTY buffer fills once nobody reads it.
      args: ["-c", `trap '' TERM HUP INT; sleep 600 & echo $! > ${childPidFile}; while :; do echo spam; done`],
      cwd: dir, cols: 80, rows: 24,
      onExit: () => { onExitCalled = true },
    })
    yield* Effect.promise(() => Bun.sleep(300))
    const childPid = parseInt(readFileSync(childPidFile, "utf8"), 10)
    expect(alive(handle.pid)).toBe(true)
    expect(alive(childPid)).toBe(true)

    yield* pty.kill("stubborn")
    expect(pty.get("stubborn")).toBeUndefined()

    const deadline = Date.now() + 5000
    while (Date.now() < deadline && (alive(handle.pid) || alive(childPid))) {
      yield* Effect.promise(() => Bun.sleep(50))
    }
    expect(alive(handle.pid)).toBe(false)
    expect(alive(childPid)).toBe(false)
    // Explicit kills don't report a spontaneous "session ended".
    expect(onExitCalled).toBe(false)
  }).pipe(Effect.provide(PtyServiceLive)))
}, 10000)
