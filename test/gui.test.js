// The memory window's pure half (gui/model.js), fed the rows the server builds,
// plus the parts of gui/ the app reads that nothing else would check.
import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import model from "../gui/model.js"
import { browseRows } from "../src/core.js"

const ROOT = path.join(import.meta.dir, "..")
const now = new Date("2026-07-27T00:00:00Z")
const rows = browseRows({
  userEntries: [{ text: "Prefers surgical diffs over refactors.", date: "2026-07-01", session: "ses_a" }],
  projectEntries: [
    { text: "Test with `bun vitest run`.", date: "2026-07-02", session: null },
    { text: "Memoizing the solver gave no gain.", date: "2026-07-03", negative: true },
  ],
  topics: [{ scope: "global", file: "forge.md", bytes: 2048, description: "Forgejo API traps", paths: ["**/forge/**"] }],
  projectName: "marginalia",
  now,
})
const keys = (items) => items.filter((i) => i.type === "row").map((i) => i.key)

describe("the list", () => {
  test("puts each group's heading before its first row", () => {
    const items = model.items(rows, "")
    expect(items.slice(0, 5).map((i) => (i.type === "heading" ? `# ${i.title}` : i.key))).toEqual([
      "# About you",
      "user/0",
      "# marginalia",
      "project/0",
      "project/1",
    ])
    expect(items.filter((i) => i.type === "heading").map((i) => i.title)).toEqual(["About you", "marginalia", "Topic files", "Marginalia"])
  })

  test("keeps the rows with every word of the query, in any order and case", () => {
    expect(keys(model.items(rows, "SOLVER memoizing"))).toEqual(["project/1"])
    expect(keys(model.items(rows, "forgejo"))).toEqual(["topic/global/forge.md"]) // by description
    expect(keys(model.items(rows, "forge/"))).toEqual(["topic/global/forge.md"]) // by glob
    expect(keys(model.items(rows, "cost"))).toEqual(["cost"])
    expect(model.items(rows, "nothing like this")).toEqual([])
  })

  test("matches the start of a word, at any length, never the middle of one", () => {
    expect(keys(model.items(rows, "surg"))).toEqual(["user/0"]) // still being typed
    expect(keys(model.items(rows, "actors"))).toEqual([]) // inside "refactors"
    expect(keys(model.items(rows, "api"))).toEqual(["topic/global/forge.md"])
  })

  test("drops a group's heading with its last matching row", () => {
    const items = model.items(rows, "surgical")
    expect(items.map((i) => i.type)).toEqual(["heading", "row"])
  })
})

describe("selection", () => {
  const items = model.items(rows, "")

  test("keeps a row while it is listed, else falls to the first", () => {
    expect(model.keep(items, "project/1")).toBe("project/1")
    expect(model.keep(model.items(rows, "forge"), "project/1")).toBe("topic/global/forge.md")
    expect(model.keep(items, null)).toBe("user/0")
    expect(model.keep([], "user/0")).toBe(null)
  })

  test("moves over headings and stops at either end", () => {
    expect(model.move(items, "user/0", 1)).toBe("project/0") // past the project's heading
    expect(model.move(items, "user/0", -1)).toBe("user/0")
    expect(model.move(items, "path", 1)).toBe("path")
    expect(model.move(items, "gone", 1)).toBe("user/0")
    expect(model.move([], "user/0", 1)).toBe(null)
  })

  test("indexOf counts headings, as the list's scroll does", () => {
    expect(model.indexOf(items, "project/0")).toBe(3)
    expect(model.indexOf(items, "gone")).toBe(-1)
  })
})

describe("detail requests", () => {
  const row = (key) => rows.find((r) => r.key === key)
  test("ask for exactly what the server's detail schema admits", () => {
    expect(model.detailInput(row("user/0"))).toEqual({ kind: "entry", session: "ses_a" })
    expect(model.detailInput(row("project/0"))).toBe(null) // no session recorded: nothing to ask
    expect(model.detailInput(row("topic/global/forge.md"))).toEqual({ kind: "topic", scope: "global", file: "forge.md" })
    expect(model.detailInput(row("history"))).toEqual({ kind: "history" })
  })
})

describe("formatting", () => {
  test("sizes read as the TUI's do", () => {
    expect(model.size(900)).toBe("900 B")
    expect(model.size(2048)).toBe("2.0 KB")
    expect(model.updateCommand("opencode-marginalia", "0.2.0")).toBe("opencode plugin add opencode-marginalia@0.2.0")
  })

  test("stored text escapes every mark markdown could read", () => {
    expect(model.literal("# a *b*")).toBe("&#35; a &#42;b&#42;")
    expect(model.literal("\\(x\\) $y$ &amp;")).toBe("&#92;&#40;x&#92;&#41; &#36;y&#36; &#38;amp&#59;")
    expect(model.literal("plain words 2026 ✗ …")).toBe("plain words 2026 ✗ …")
  })

  test("a code block's fence outlasts any backtick run inside", () => {
    expect(model.codeBlock("/home/x")).toBe("```\n/home/x\n```")
    expect(model.codeBlock("a ```` b")).toBe("`````\na ```` b\n`````")
  })
})

describe("the folder the app loads", () => {
  test("names the version package.json does, so a release cannot ship two", async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(ROOT, "package.json"), "utf8"))
    const toml = await fs.readFile(path.join(ROOT, "gui", "plugin.toml"), "utf8")
    expect(/^version = "([^"]+)"$/m.exec(toml)?.[1]).toBe(pkg.version)
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml")
    expect(pkg.files).toContain("gui")
  })

  test("asks only for the RPC it calls", async () => {
    const toml = await fs.readFile(path.join(ROOT, "gui", "plugin.toml"), "utf8")
    expect(/^capabilities = (.*)$/m.exec(toml)?.[1]).toBe('["server-rpc"]')
    expect(await fs.readFile(path.join(ROOT, "gui", "init.js"), "utf8")).toContain('const RPC = "marginalia"')
  })
})
