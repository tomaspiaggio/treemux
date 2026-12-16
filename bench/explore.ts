// Ad-hoc driver for poking at the TUI from a shell:
//   bun bench/explore.ts '["n"]' '"~/code/"' tab enter
// Each arg is a JSON string (raw keys) or a Keys name. Prints the final screen.
import { Keys, launch, makeRepo, makeSandbox } from "./harness.js"

const sb = makeSandbox()
makeRepo(sb, "alpha")
makeRepo(sb, "beta")
const b = await launch({ sandbox: sb })
try {
  for (const a of process.argv.slice(2)) {
    const key = (Keys as any)[a]
    await b.send(typeof key === "string" ? key : JSON.parse(a))
    await b.settle()
  }
  console.log(b.dump())
} finally {
  await b.close()
  sb.cleanup()
  process.exit(0)
}
