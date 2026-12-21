// The memory window's pure half (gui/model.js), fed the rows the server builds,
// plus the parts of gui/ the app reads that nothing else would check.
import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import model from "../gui/model.js"
import { BROWSE_UTILITIES, browseRows } from "../src/core.js"

const ROOT = path.join(import.meta.dir, "..")
const now = new Date("2026-07-27T00:00:00Z")
// As the server's overview sends them: the overview shows or links to the
// utility rows itself.
const utilities = new Set(BROWSE_UTILITIES.map((u) => u.kind))
const rows = browseRows({
  userEntries: [{ text: "Prefers surgical diffs over refactors.", date: "2026-07-01", session: "ses_a" }],
  projectEntries: [
    { text: "Test with `bun vitest run`.", date: "2026-07-02", session: null },
    { text: "Memoizing the solver gave no gain.", date: "2026-07-03", negative: true },
  ],
  topics: [{ scope: "global", file: "forge.md", bytes: 2048, description: "Forgejo API traps", paths: ["**/forge/**"] }],
  projectName: "marginalia",
  now,
}).filter((row) => !utilities.has(row.key))
const keys = (items) => items.filter((i) => i.type === "row").map((i) => i.key)

describe("the list", () => {
  test("opens on the overview, then each group's heading before its first row", () => {
    const items = model.items(rows, "")
    expect(items.slice(0, 6).map((i) => (i.type === "heading" ? `# ${i.title}` : i.key))).toEqual([
      "home",
      "# About you",
      "user/0",
      "# marginalia",
      "project/0",
      "project/1",
    ])
    expect(items.filter((i) => i.type === "heading").map((i) => i.title)).toEqual(["About you", "marginalia", "Topic files"])
  })

  test("keeps the rows with every word of the query, in any order and case", () => {
    expect(keys(model.items(rows, "SOLVER memoizing"))).toEqual(["project/1"])
    expect(keys(model.items(rows, "forgejo"))).toEqual(["topic/global/forge.md"]) // by description
    expect(keys(model.items(rows, "forge/"))).toEqual(["topic/global/forge.md"]) // by glob
    expect(keys(model.items(rows, "overview"))).toEqual([])
    expect(model.items(rows, "nothing like this")).toEqual([])
  })

  test("narrows to the rows a filter names, without the overview", () => {
    expect(keys(model.items(rows, "", { only: new Set(["topic/global/forge.md", "user/0"]) }))).toEqual(["user/0", "topic/global/forge.md"])
    expect(keys(model.items(rows, "surgical", { only: new Set(["topic/global/forge.md"]) }))).toEqual([])
  })

  test("puts what the server found inside topic files last, under its own heading, unless already listed", () => {
    const more = [...rows, { key: "topic/project/solver.md", kind: "topic", group: "Topic files", topic: { scope: "project", file: "solver.md", bytes: 10, description: "", paths: [] } }]
    const found = [
      { scope: "global", file: "forge.md", line: "Forgejo has no resolve API.", hits: 1 },
      { scope: "project", file: "solver.md", line: "The forge solver is slow.", hits: 1 },
      { scope: "user", file: "gone.md", line: "No row any more.", hits: 1 },
    ]
    const items = model.items(more, "forge", { found })
    expect(items.map((i) => (i.type === "heading" ? `# ${i.title}` : i.key))).toEqual([
      "# Topic files",
      "topic/global/forge.md",
      "# Inside topic files",
      "found/project/solver.md",
    ])
    expect(items.at(-1).row).toMatchObject({ kind: "found", line: "The forge solver is slow.", topic: { file: "solver.md" } })
    expect(keys(model.items(more, "", { found }))).not.toContain("found/project/solver.md")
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
    expect(model.keep(items, null)).toBe("home")
    expect(model.keep([], "user/0")).toBe(null)
  })

  test("moves over headings and stops at either end", () => {
    expect(model.move(items, "home", 1)).toBe("user/0")
    expect(model.move(items, "user/0", 1)).toBe("project/0") // past the project's heading
    expect(model.move(items, "home", -1)).toBe("home")
    expect(model.move(items, "topic/global/forge.md", 1)).toBe("topic/global/forge.md")
    expect(model.move(items, "gone", 1)).toBe("home")
    expect(model.move([], "user/0", 1)).toBe(null)
  })

  test("indexOf counts headings, as the list's scroll does", () => {
    expect(model.indexOf(items, "project/0")).toBe(4)
    expect(model.indexOf(items, "gone")).toBe(-1)
  })
})

describe("detail requests", () => {
  const row = (key) => rows.find((r) => r.key === key)
  test("ask for exactly what the server's detail schema admits", () => {
    expect(model.detailInput(row("user/0"))).toEqual({ kind: "entry", session: "ses_a" })
    expect(model.detailInput(row("project/0"))).toBe(null) // no session recorded: nothing to ask
    expect(model.detailInput(row("topic/global/forge.md"))).toEqual({ kind: "topic", scope: "global", file: "forge.md" })
    expect(model.detailInput({ key: "found/global/forge.md", kind: "found", topic: row("topic/global/forge.md").topic })).toEqual({
      kind: "topic",
      scope: "global",
      file: "forge.md",
    })
    expect(model.detailInput({ key: "help", kind: "help" })).toEqual({ kind: "help" })
    expect(model.detailInput(model.HOME)).toBe(null) // the overview has a call of its own
  })
})

describe("the overview", () => {
  test("names the topic files no agent used", () => {
    expect([...model.unused(rows, { topics: [] })]).toEqual(["topic/global/forge.md"])
    expect(model.unused(rows, { topics: [{ scope: "global", file: "forge.md", loaded: 1, read: 0 }] }).size).toBe(0)
  })

  test("counts days from today", () => {
    expect(model.dayOffset("2026-12-21", "2026-12-21")).toBe(0)
    expect(model.dayOffset("2026-12-20", "2026-12-21")).toBe(-1)
    expect(model.dayOffset("2026-03-28", "2026-03-30")).toBe(-2) // over a clock change
    expect(new Date(model.dayMs("2026-12-21")).toISOString()).toBe("2026-12-21T12:00:00.000Z")
  })

  test("lays the grid out a row a weekday, shading by quarter of the busy days", () => {
    const day = (d, learned) => ({ day: d, learned, changed: 0, removed: 0 })
    const { weeks, cells } = model.grid({
      since: "2026-11-30",
      today: "2026-12-16",
      days: [day("2026-12-16", 40), day("2026-12-15", 3), day("2026-12-08", 2), day("2026-12-01", 1)],
    })
    expect(weeks).toBe(3)
    expect(cells).toHaveLength(21)
    // Mondays first, a week to a column.
    expect(cells.slice(0, 3).map((c) => c.day)).toEqual(["2026-11-30", "2026-12-07", "2026-12-14"])
    expect(cells.slice(3, 6).map((c) => [c.day, c.level])).toEqual([
      ["2026-12-01", 1],
      ["2026-12-08", 2],
      ["2026-12-15", 3],
    ])
    expect(cells.find((c) => c.day === "2026-12-16")).toMatchObject({ level: 4, learned: 40 })
    expect(cells.find((c) => c.day === "2026-12-14").level).toBe(0)
    expect(cells.find((c) => c.day === "2026-12-17")).toEqual({ day: "2026-12-17", later: true })
  })

  test("tallies a day leaving out what is none", () => {
    expect(model.tally({ learned: 5, changed: 0, removed: 2 })).toBe("5 new · 2 removed")
    expect(model.tally({ learned: 0, changed: 0, removed: 0 })).toBe("")
  })

  test("splits a day into its own facts, its topic files and each dream's changes, keyed to rows still there", () => {
    const at = 1
    const feed = model.feed(
      {
        day: "2026-12-21",
        items: [
          { at, commit: "c1", kind: "learned", scope: "user", text: "Prefers surgical diffs over refactors.", negative: false, dream: null },
          { at, commit: "c1", kind: "changed", scope: "project", text: "Since reworded.", negative: false, previous: "x", dream: null },
          { at, commit: "c1", kind: "removed", scope: "project", text: "Memoizing the solver gave no gain.", negative: true, dream: null },
          { at, commit: "c1", kind: "changed", scope: "global", topic: "forge.md", dream: null },
          { at, commit: "d1", kind: "learned", scope: "project", text: "Memoizing the solver gave no gain.", negative: true, dream: "tidy" },
          { at, commit: "d1", kind: "removed", scope: "user", text: "Old.", negative: false, dream: "tidy" },
        ],
      },
      rows,
    )
    expect(feed.facts.map((f) => [f.kind, f.key])).toEqual([
      ["learned", "user/0"],
      ["changed", null],
      ["removed", null],
    ])
    expect(feed.topics.map((t) => t.key)).toEqual(["topic/global/forge.md"])
    expect(feed.dreams).toHaveLength(1)
    expect(feed.dreams[0]).toMatchObject({ commit: "d1", title: "tidy", learned: 1, changed: 0, removed: 1 })
    expect(feed.dreams[0].items[0].key).toBe("project/1")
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
