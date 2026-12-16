import { expect, test } from "bun:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { heuristicSetup, parseSuggestion } from "../setupSuggest.js"

test("parseSuggestion strips fences, bullets, prompts and prose markers", () => {
  expect(parseSuggestion("```bash\n$ pnpm i\n- cp a b\n1. `make gen`\n# comment\n```\n")).toEqual([
    "pnpm i", "cp a b", "make gen",
  ])
})

test("heuristicSetup picks the package manager and copies untracked .env", () => {
  const dir = mkdtempSync(join(tmpdir(), "treemux-suggest-"))
  try {
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir })
    writeFileSync(join(dir, "pnpm-lock.yaml"), "")
    writeFileSync(join(dir, ".env"), "X=1")
    writeFileSync(join(dir, ".env.example"), "X=")
    expect(heuristicSetup(dir)).toEqual(["pnpm i", `cp ${join(dir, ".env")} .env`])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
