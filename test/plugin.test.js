// Integration tests for src/plugin.js — tools, hooks, injection and git backing
// exercised against a real temporary filesystem.
import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { $ } from "bun"
import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import * as core from "../src/core.js"
import os from "node:os"
import path from "node:path"

const ROOT = await fs.mkdtemp(path.join(os.tmpdir(), "oc-mem-test-"))
const MEM = path.join(ROOT, "memory")
const WORK = path.join(ROOT, "repo")
await fs.mkdir(WORK, { recursive: true })
const DAY = 86_400_000

// MEM_DIR is read at module scope, so the env var must be set before importing.
process.env.MARGINALIA_DIR = MEM
// Never this machine's own sessions: the usage log reads the database once.
const NO_DB = path.join(ROOT, "no.db")
process.env.OPENCODE_DB = NO_DB
const { Marginalia } = await import("../src/plugin.js")

afterAll(() => fs.rm(ROOT, { recursive: true, force: true }))

let hooks
let projectDir
let cleanup

const ctx = { sessionID: "ses_test01", agent: "build", messageID: "msg_1", id: "call_1" }
const call = async (name, args) => (await hooks.tool[name].execute(args, ctx)).content

const tick = () => new Promise((r) => setTimeout(r, 0))

/**
 * Fake v2 plugin context, plus a thin adapter that presents the registrations
 * back in the v1 hook-map shape the assertions below already speak. The adapter
 * exists to keep this file about *behaviour*; the API translation it performs
 * mirrors exactly what src/plugin.js now does against the real runtime.
 */
function harness() {
  const tools = {}
  const session = {}
  const toolHooks = {}
  const queue = []
  let wake = () => {}
  let closed = false

  // Every registration hands back a disposer. Tracking them is how the cleanup
  // test proves the plugin tears its own hooks down instead of leaving them
  // bound to a dead closure after a reload.
  const registered = []
  const disposed = []
  const reg = (label) => {
    registered.push(label)
    return { dispose: async () => void disposed.push(label) }
  }

  const agents = new Map()
  const rpcs = {}
  const context = {
    location: { directory: WORK },
    rpc: {
      register: async (definition, handlers) => {
        rpcs[definition.id] = { definition, handlers }
        return reg(`rpc.${definition.id}`)
      },
    },
    agent: {
      transform: async (fn) => {
        fn({
          update: (id, edit) => {
            const agent = agents.get(id) ?? { id, permissions: [{ action: "*", resource: "*", effect: "allow" }] }
            agents.set(id, agent)
            edit(agent)
          },
        })
        return reg("agent.transform")
      },
    },
    tool: {
      transform: async (fn) => (fn({ add: (t) => void (tools[t.name] = t) }), reg("tool.transform")),
      hook: async (name, fn) => ((toolHooks[name] ??= []).push(fn), reg(`tool.${name}`)),
    },
    session: {
      hook: async (name, fn) => ((session[name] ??= []).push(fn), reg(`session.${name}`)),
      // The v2 client resolves to the SessionInfo itself, with the folder on `location`.
      get: async ({ sessionID }) => {
        if (sessionID !== "ses_test01") throw new Error(`Session not found: ${sessionID}`)
        return { id: sessionID, title: "Set up CI", time: { created: 1785189721601 }, location: { directory: WORK } }
      },
    },
    event: {
      subscribe: ({ signal } = {}) => {
        signal?.addEventListener("abort", () => {
          closed = true
          wake()
        })
        return {
          async *[Symbol.asyncIterator]() {
            while (!closed) {
              if (queue.length) yield queue.shift()
              else await new Promise((r) => (wake = r))
            }
          },
        }
      },
    },
  }

  const run = (list, event) => Promise.all((list ?? []).map((fn) => fn(event)))

  const adapter = {
    tool: tools,
    agents,
    rpcs,
    registered,
    disposed,

    // Direct access, for the cases the v1-shaped adapter below cannot express:
    // a non-"completed" status, or content that is not a string.
    toolAfter: (event) => run(toolHooks["execute.after"], event),
    toolBefore: (event) => run(toolHooks["execute.before"], event),
    context: (event) => run(session.context, event),

    // v1 pushed bare strings onto output.system; v2 pushes SystemPart objects.
    "experimental.chat.system.transform": (input, output) =>
      run(session.context, { sessionID: input.sessionID, agent: input.agent ?? "build", system: output.system }),

    // v1 mutated output.output in place. v2 hands over a Tool.Result whose
    // fields are readonly, so the plugin replaces the object; copy it back.
    "tool.execute.after": async (input, output) => {
      const event = {
        tool: input.tool,
        sessionID: input.sessionID,
        input: input.args,
        status: "completed",
        result: { content: output.output },
      }
      await run(toolHooks["execute.after"], event)
      output.output = event.result.content
    },

    // v1 rewrote a TextPart inside output.parts; v2 carries a single prompt.text.
    "chat.message": async (input, output) => {
      const part = (output.parts ?? []).find((p) => p.type === "text")
      const event = { sessionID: input.sessionID, prompt: { text: part?.text } }
      await run(session.prompt, event)
      if (part) part.text = event.prompt.text
    },

    // v1 delivered events through a hook; v2 through an async iterator.
    event: async ({ event }) => {
      queue.push(event)
      wake()
      await tick()
    },

    dispose: () => cleanup?.(),
  }

  return { context, adapter }
}

beforeEach(async () => {
  await fs.rm(MEM, { recursive: true, force: true })
  const { context, adapter } = harness()
  cleanup = await Marginalia(context)
  hooks = adapter
  // WORK is not a git repo, so repoRoot falls back to the worktree itself.
  projectDir = path.join(MEM, "projects", (await import("../src/core.js")).projectKey(WORK))
})

const dirOf = (scope) => (scope === "project" ? projectDir : path.join(MEM, scope))
const readMem = (scope, file = "MEMORY.md") => fs.readFile(path.join(dirOf(scope), file), "utf8").catch(() => null)

describe("memory_append", () => {
  test("writes an entry with provenance", async () => {
    const out = await call("memory_append", { scope: "project", entry: "Test with `bun vitest run`." })
    expect(out).toContain("Saved to project/MEMORY.md")
    const file = await readMem("project")
    expect(file).toContain("- Test with `bun vitest run`. <!--")
    expect(file).toContain("ses_test01 · build")
    expect(file).toMatch(/<!-- \d{4}-\d{2}-\d{2} /)
    // toast assertion removed: v2 has no server-side toast (see src/plugin.js)
  })

  test("does not accumulate blank lines between entries", async () => {
    for (const e of ["First durable fact.", "Second durable fact.", "Third durable fact."]) {
      await call("memory_append", { scope: "project", entry: e })
    }
    const file = await readMem("project")
    expect(file).not.toContain("\n\n-") // no interior blank lines
    expect(file).toEndWith("\n") // POSIX trailing newline
    expect(file).not.toEndWith("\n\n") // but only one
    expect(core.checkIndexLimits(file).lines).toBe(4) // heading + 3 entries
  })

  test("marks negative entries", async () => {
    await call("memory_append", { scope: "project", entry: "Memoizing the solver gave no gain.", negative: true })
    expect(await readMem("project")).toContain("- ✗ Memoizing the solver gave no gain.")
    // toast assertion removed: v2 has no server-side toast (see src/plugin.js)
  })

  test("routes global scope to the global file", async () => {
    await call("memory_append", { scope: "global", entry: "Uses pnpm, not npm." })
    expect(await readMem("global")).toContain("Uses pnpm, not npm.")
    expect(await readMem("project")).toBe(null)
    expect(await readMem("user")).toBe(null)
  })

  test("routes user scope to its own file, not the global one", async () => {
    await call("memory_append", { scope: "user", entry: "Prefers surgical diffs over refactors." })
    expect(await readMem("user")).toContain("Prefers surgical diffs over refactors.")
    expect(await readMem("global")).toBe(null)
    expect(await readMem("project")).toBe(null)
  })

  test("an unknown scope falls to the project, never to the profile", async () => {
    await call("memory_append", { scope: "nonsense", entry: "Deploys to fly.io on merge to main." })
    expect(await readMem("project")).toContain("Deploys to fly.io on merge to main.")
    expect(await readMem("user")).toBe(null)
  })

  test("rejects a lint violation without writing anything", async () => {
    const out = await call("memory_append", { scope: "project", entry: "broken since a1b2c3d" })
    expect(out).toStartWith("REJECTED (commit-sha)")
    expect(out).toContain("Not saved")
    expect(await readMem("project")).toBe(null)
    // toast assertion removed: v2 has no server-side toast (see src/plugin.js)
  })

  test("rejects credentials", async () => {
    const out = await call("memory_append", { scope: "global", entry: "db password is hunter2xyz" })
    expect(out).toStartWith("REJECTED (secret-assignment)")
    expect(await readMem("global")).toBe(null)
  })

  test("surfaces a conflicting entry on the second append", async () => {
    await call("memory_append", { scope: "global", entry: "Uses npm for JS projects." })
    const out = await call("memory_append", { scope: "global", entry: "Uses pnpm, not npm, for all JS projects." })
    expect(out).toContain("Possibly related existing entries")
    expect(out).toContain("Uses npm for JS projects.")
    // Both are still written; reconciliation is the agent's job.
    expect((await readMem("global")).split("\n").filter((l) => l.startsWith("- "))).toHaveLength(2)
  })

  test("stays quiet when there is no conflict", async () => {
    await call("memory_append", { scope: "project", entry: "Deploys to fly.io on merge to main." })
    const out = await call("memory_append", { scope: "project", entry: "Prefers tabs over spaces." })
    expect(out).not.toContain("Possibly related")
  })

  // What matters is whether the entry will be seen: session start shows far
  // less of an index than its size limit allows.
  test("says when the new entry falls below what session start shows, and stays quiet before", async () => {
    const quiet = await call("memory_append", { scope: "project", entry: "A first durable fact." })
    expect(quiet).not.toContain("Session start shows")

    const fact = (i) => `- Durable fact number ${i} about how this repository builds, tests and deploys, with the flags it needs.`
    const many = Array.from({ length: 180 }, (_, i) => fact(i)).join("\n")
    await fs.writeFile(path.join(projectDir, "MEMORY.md"), `# Memory\n${many}\n`)
    const out = await call("memory_append", { scope: "project", entry: "One more durable fact." })
    expect(out).toMatch(/Session start shows the first \d+ of 181 \S+ entries; this one is #181, found only by memory_search/)
    expect(out).toContain("move it up with memory_edit")
  })

  test("says nothing about the size of an index past its limit, and counts all of it", async () => {
    const fact = (i) => `- Durable fact number ${i} about how this repository builds, tests and deploys, with the flags it needs.`
    const nodes = Array.from({ length: 205 }, (_, i) => fact(i)).join("\n")
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(path.join(projectDir, "MEMORY.md"), nodes + "\n")
    expect(core.checkIndexLimits(nodes).over).toBe(true)
    const out = await call("memory_append", { scope: "project", entry: "One more durable fact." })
    expect(out).not.toContain("bytes")
    expect(out).toMatch(/of 206 \S+ entries; this one is #206/)
  })
})

describe("memory_write / memory_read", () => {
  test("round-trips a topic file with frontmatter", async () => {
    const out = await call("memory_write", {
      scope: "project",
      file: "solver-perf.md",
      content: "Allocation is the bottleneck, not arithmetic.",
      description: "Belt profiling",
      paths: ["src/solver/**"],
    })
    expect(out).toContain("Auto-loads for: src/solver/**")
    const raw = await readMem("project", "solver-perf.md")
    expect(raw).toStartWith("---\n")
    expect(raw).toContain('paths: ["src/solver/**"]')
    expect(await call("memory_read", { scope: "project", file: "solver-perf.md" })).toContain("Allocation is the bottleneck")
  })

  test("defaults memory_read to the index", async () => {
    await call("memory_append", { scope: "project", entry: "A durable fact." })
    expect(await call("memory_read", { scope: "project" })).toContain("A durable fact.")
  })

  test("reports a missing file rather than throwing", async () => {
    expect(await call("memory_read", { scope: "project", file: "nope.md" })).toContain("No such memory file")
  })

  test("warns about a glob that matches no tracked file", async () => {
    await $`git init -q && git add -A`.cwd(WORK).quiet().nothrow()
    await fs.mkdir(path.join(WORK, "src"), { recursive: true })
    await fs.writeFile(path.join(WORK, "src", "real.js"), "x\n")
    await $`git add src/real.js`.cwd(WORK).quiet()
    const { context, adapter } = harness()
    cleanup = await Marginalia(context)
    hooks = adapter

    const ok = await call("memory_write", { scope: "project", file: "a.md", content: "x", paths: ["src/**"] })
    expect(ok).not.toContain("matches no tracked file")
    const dead = await call("memory_write", { scope: "project", file: "b.md", content: "x", paths: ["src/**", "lib/**"] })
    expect(dead).toContain("lib/** matches no tracked file")
    expect(dead).toContain("will never load")
    const global = await call("memory_write", { scope: "global", file: "c.md", content: "x", paths: ["crates/**"] })
    expect(global).toContain("Fine if it targets another repository")
    await fs.rm(path.join(WORK, ".git"), { recursive: true, force: true })
    await fs.rm(path.join(WORK, "src"), { recursive: true, force: true })
  })

  test("says whether it created the file or replaced one", async () => {
    expect(await call("memory_write", { scope: "global", file: "forge.md", content: "First text." })).toStartWith("Created global/forge.md.")
    const size = Buffer.byteLength(await readMem("global", "forge.md"), "utf8")
    expect(await call("memory_write", { scope: "global", file: "forge.md", content: "Second text." })).toStartWith(
      `Replaced global/forge.md, which held ${size} bytes.`,
    )
  })

  test("refuses to clobber the index", async () => {
    expect(await call("memory_write", { scope: "project", file: "MEMORY.md", content: "x" })).toStartWith("REJECTED")
  })

  test("rejects path traversal and non-markdown names", async () => {
    await expect(call("memory_write", { scope: "project", file: "../escape.md", content: "x" })).rejects.toThrow(/bare file name/)
    await expect(call("memory_write", { scope: "project", file: "/etc/passwd.md", content: "x" })).rejects.toThrow(/bare file name/)
    await expect(call("memory_read", { scope: "project", file: "notes.txt" })).rejects.toThrow(/end in .md/)
  })
})

describe("memory_search", () => {
  beforeEach(async () => {
    await call("memory_append", { scope: "global", entry: "Forgejo cannot resolve a review thread over its API." })
    await call("memory_append", { scope: "user", entry: "Prefers surgical diffs over refactors." })
    await call("memory_write", {
      scope: "project",
      file: "deploy.md",
      description: "How this repository deploys",
      content: "# Deploy\nThe pipeline needs DOCKER_BUILDKIT=1.\nUnrelated line.",
    })
  })

  test("finds index entries and topic lines across every scope", async () => {
    const out = await call("memory_search", { query: "forgejo review" })
    expect(out).toContain("global/MEMORY.md")
    expect(out).toContain("Forgejo cannot resolve a review thread over its API.")
    expect(out).not.toContain("<!--") // provenance stays out of the snippet
    const deploy = await call("memory_search", { query: "buildkit" })
    expect(deploy).toContain("project/deploy.md  How this repository deploys")
    expect(deploy).toContain("DOCKER_BUILDKIT=1")
    expect(deploy).not.toContain("Unrelated line")
  })

  test("can be limited to one scope", async () => {
    expect(await call("memory_search", { query: "surgical", scope: "global" })).toContain("No memory matches")
    expect(await call("memory_search", { query: "surgical", scope: "user" })).toContain("user/MEMORY.md")
  })

  test("says so when nothing matches", async () => {
    expect(await call("memory_search", { query: "kubernetes" })).toContain('No memory matches "kubernetes"')
  })
})

describe("memory_edit", () => {
  test("replaces a unique string and re-stamps the date", async () => {
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(path.join(projectDir, "MEMORY.md"), "# Memory\n- Uses npm. <!-- 2020-01-01 · ses_old · build -->\n")
    const out = await call("memory_edit", { scope: "project", old: "Uses npm.", new: "Uses pnpm." })
    expect(out).toContain("Updated project/MEMORY.md")
    const file = await readMem("project")
    expect(file).toContain("- Uses pnpm.")
    expect(file).not.toContain("2020-01-01")
    expect(file).toContain("ses_test01")
  })

  test("deletes an entry when the replacement is empty", async () => {
    await call("memory_append", { scope: "project", entry: "A fact to remove." })
    const line = (await readMem("project")).split("\n").find((l) => l.includes("A fact to remove"))
    await call("memory_edit", { scope: "project", old: line, new: "" })
    expect(await readMem("project")).not.toContain("A fact to remove")
  })

  test("deleting only an entry's text drops the whole line", async () => {
    await call("memory_append", { scope: "project", entry: "A fact to remove." })
    await call("memory_append", { scope: "project", entry: "A fact to keep." })
    await call("memory_edit", { scope: "project", old: "A fact to remove.", new: "" })
    const file = await readMem("project")
    expect(file).not.toContain("A fact to remove")
    expect(file.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(1)
    expect(file).toContain("A fact to keep.")
  })

  test("deleting an entry's line but not its comment drops the comment too", async () => {
    await call("memory_append", { scope: "project", entry: "A fact to remove." })
    await call("memory_append", { scope: "project", entry: "A fact to keep." })
    await call("memory_edit", { scope: "project", old: "- A fact to remove.", new: "" })
    const file = await readMem("project")
    expect(file).not.toContain("ses_test01 · build -->\n- A fact to keep")
    expect(file.split("\n").filter((l) => l.includes("<!--"))).toHaveLength(1)
  })

  test("refuses an ambiguous match", async () => {
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(path.join(projectDir, "MEMORY.md"), "- dup\n- dup\n")
    expect(await call("memory_edit", { scope: "project", old: "dup", new: "x" })).toContain("appears 2 times")
  })

  test("refuses a missing match", async () => {
    await call("memory_append", { scope: "project", entry: "Something real." })
    expect(await call("memory_edit", { scope: "project", old: "absent", new: "x" })).toContain("not found")
  })

  test("writes made at once to one file all land", async () => {
    await call("memory_append", { scope: "project", entry: "The first fact stays." })
    await Promise.all([
      call("memory_append", { scope: "project", entry: "Deploys go out on Fridays." }),
      call("memory_append", { scope: "project", entry: "Tests run under bun." }),
      call("memory_edit", { scope: "project", old: "The first fact stays.", new: "The first fact was edited." }),
    ])
    const file = await readMem("project")
    expect(file).toContain("Deploys go out on Fridays.")
    expect(file).toContain("Tests run under bun.")
    expect(file).toContain("The first fact was edited.")

    await Promise.all([
      call("memory_write", { scope: "project", file: "a.md", content: "A." }),
      call("memory_write", { scope: "project", file: "a.md", content: "B." }),
    ])
    expect(await readMem("project", "a.md")).toBe("B.\n")
  })

  test("says when the entry it wrote is below what session start shows, and nothing when it removes one", async () => {
    const fact = (i) => `- Durable fact number ${i} about how this repository builds, tests and deploys, with the flags it needs.`
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(path.join(projectDir, "MEMORY.md"), `# Memory\n${Array.from({ length: 180 }, (_, i) => fact(i)).join("\n")}\n`)
    const top = await call("memory_edit", { scope: "project", old: "number 0 about", new: "number zero about" })
    expect(top).toBe("Updated project/MEMORY.md.")
    const low = await call("memory_edit", { scope: "project", old: "number 150 about", new: "number 150, reworded, about" })
    expect(low).toContain("this one is #151, found only by memory_search")
    const gone = await call("memory_edit", { scope: "project", old: `${fact(160)}\n`, new: "" })
    expect(gone).toBe("Updated project/MEMORY.md.")
  })
})

describe("system prompt injection", () => {
  test("appends exactly one entry and never touches system[0]", async () => {
    await call("memory_append", { scope: "project", entry: "Test with `bun vitest run`." })
    const out = { system: ["BASE"] }
    await hooks["experimental.chat.system.transform"]({ sessionID: "ses_a", model: {} }, out)
    expect(out.system).toHaveLength(2)
    expect(out.system[0]).toBe("BASE")
    expect(out.system[1].text).toContain("bun vitest run")
    expect(out.system[1].text).toContain("## Protocol")
  })

  test("does nothing without a sessionID", async () => {
    const out = { system: ["BASE"] }
    await hooks["experimental.chat.system.transform"]({ model: {} }, out)
    expect(out.system).toEqual(["BASE"])
  })

  test("hides session ids but shows dates", async () => {
    await call("memory_append", { scope: "global", entry: "Prefers surgical diffs." })
    const out = { system: ["BASE"] }
    await hooks["experimental.chat.system.transform"]({ sessionID: "ses_b", model: {} }, out)
    expect(out.system[1].text).not.toContain("ses_test01")
    expect(out.system[1].text).toMatch(/\[\d{4}-\d{2}-\d{2}\]/)
  })

  test("puts each scope under its own heading", async () => {
    await call("memory_append", { scope: "user", entry: "Prefers surgical diffs over refactors." })
    await call("memory_append", { scope: "global", entry: "Forgejo cannot resolve a review thread over its API." })
    await call("memory_append", { scope: "project", entry: "Test with `bun vitest run`." })
    const out = { system: ["BASE"] }
    await hooks["experimental.chat.system.transform"]({ sessionID: "ses_scopes", model: {} }, out)
    const text = out.system[1].text
    expect(text.indexOf("## About you")).toBeLessThan(text.indexOf("Prefers surgical diffs"))
    expect(text.indexOf("## Across projects")).toBeLessThan(text.indexOf("Forgejo cannot resolve"))
    expect(text.indexOf("Prefers surgical diffs")).toBeLessThan(text.indexOf("## Across projects"))
  })

  const blockOf = async (sessionID) => {
    const out = { system: ["BASE"] }
    await hooks["experimental.chat.system.transform"]({ sessionID, model: {} }, out)
    return out.system[1].text
  }

  // The block is in the system prompt, ahead of the conversation: a change
  // mid-session makes the provider cache the whole conversation again.
  test("keeps a session's block through memory writes, until it is compacted", async () => {
    const first = await blockOf("ses_c")
    expect(first).toContain("no memory recorded yet")

    await call("memory_append", { scope: "project", entry: "A brand new fact." })
    await call("memory_write", { scope: "project", file: "t.md", content: "x", description: "A new topic" })
    await call("memory_edit", { scope: "project", old: "A brand new fact.", new: "An edited fact." })
    expect(await blockOf("ses_c")).toBe(first)
    expect(await blockOf("ses_other")).toContain("An edited fact.")

    await hooks.event({ event: { type: "session.compaction.ended", data: { sessionID: "ses_c" } } })
    const after = await blockOf("ses_c")
    expect(after).toContain("An edited fact.")
    expect(after).toContain("A new topic")
  })

  test("a session at work keeps its block while many others come and go", async () => {
    const first = await blockOf("ses_busy")
    await call("memory_append", { scope: "project", entry: "A fact written later." })
    for (let i = 0; i < 100; i++) {
      await blockOf(`ses_passing_${i}`)
      expect(await blockOf("ses_busy")).toBe(first)
    }
  })

  test("a large topic listing leaves room for the entries", async () => {
    await fs.mkdir(path.join(MEM, "global"), { recursive: true })
    for (let i = 0; i < 600; i++) {
      const body = `---\ndescription: Everything learned about tool number ${i}, with the traps that cost an afternoon.\n---\nbody\n`
      await fs.writeFile(path.join(MEM, "global", `tool-${i}.md`), body)
    }
    // Written by hand above, so it is the append that refreshes the topic cache.
    await call("memory_append", { scope: "user", entry: "Prefers surgical diffs over refactors." })
    const out = { system: ["BASE"] }
    await hooks["experimental.chat.system.transform"]({ sessionID: "ses_topics", model: {} }, out)
    expect(out.system[1].text).toContain("Prefers surgical diffs over refactors.")
    expect(out.system[1].text).toContain("Also: global/tool-")
    expect(Buffer.byteLength(out.system[1].text)).toBeLessThanOrEqual(core.LIMITS.blockBytes)
  })

  test("advertises path-scoped topic files", async () => {
    await call("memory_write", { scope: "project", file: "t.md", content: "x", description: "d", paths: ["src/**"] })
    const out = { system: ["BASE"] }
    await hooks["experimental.chat.system.transform"]({ sessionID: "ses_d", model: {} }, out)
    expect(out.system[1].text).toContain("(auto-loads for src/**)")
  })
})

describe("path-scoped injection", () => {
  const readResult = () => ({ title: "read", output: "FILE CONTENTS", metadata: {} })
  const readInput = (file, sessionID = "ses_p") => ({
    tool: "read",
    sessionID,
    callID: "c1",
    args: { filePath: path.join(WORK, file) },
  })

  beforeEach(async () => {
    await call("memory_write", {
      scope: "project",
      file: "solver-perf.md",
      content: "Allocation is the bottleneck.",
      description: "Belt profiling",
      paths: ["src/solver/**"],
    })
  })

  test("injects on a matching read", async () => {
    const out = readResult()
    await hooks["tool.execute.after"](readInput("src/solver/belt.ts"), out)
    expect(out.output).toStartWith("FILE CONTENTS")
    expect(out.output).toContain("<system-reminder>")
    expect(out.output).toContain("Allocation is the bottleneck.")
    expect(out.output).toContain("project/solver-perf.md")
  })

  test("stays silent on a non-matching read", async () => {
    const out = readResult()
    await hooks["tool.execute.after"](readInput("src/ui/button.tsx"), out)
    expect(out.output).toBe("FILE CONTENTS")
  })

  test("injects once per session, not on every read", async () => {
    const a = readResult()
    await hooks["tool.execute.after"](readInput("src/solver/belt.ts"), a)
    expect(a.output).toContain("<system-reminder>")
    const b = readResult()
    await hooks["tool.execute.after"](readInput("src/solver/other.ts"), b)
    expect(b.output).toBe("FILE CONTENTS")
  })

  test("re-arms after compaction", async () => {
    const a = readResult()
    await hooks["tool.execute.after"](readInput("src/solver/belt.ts"), a)
    await hooks.event({ event: { type: "session.compaction.ended", data: { sessionID: "ses_p" } } })
    const b = readResult()
    await hooks["tool.execute.after"](readInput("src/solver/belt.ts"), b)
    expect(b.output).toContain("<system-reminder>")
  })

  test("tracks sessions independently", async () => {
    const a = readResult()
    await hooks["tool.execute.after"](readInput("src/solver/belt.ts", "ses_one"), a)
    const b = readResult()
    await hooks["tool.execute.after"](readInput("src/solver/belt.ts", "ses_two"), b)
    expect(b.output).toContain("<system-reminder>")
  })

  test("ignores non-read tools and files no glob names", async () => {
    const a = readResult()
    await hooks["tool.execute.after"]({ ...readInput("src/solver/belt.ts"), tool: "bash" }, a)
    expect(a.output).toBe("FILE CONTENTS")
    const b = readResult()
    await hooks["tool.execute.after"]({ tool: "read", sessionID: "ses_q", args: { filePath: "/etc/hosts" } }, b)
    expect(b.output).toBe("FILE CONTENTS")
  })

  // What opencode 2.x actually hands the hook for a text file (measured on
  // 2.3.0): `input.path`, and content as an array holding one text part.
  // Accepting only string content is why nothing was injected after the port.
  test("injects into the array content the read tool returns", async () => {
    const event = {
      tool: "read",
      sessionID: "ses_arr",
      input: { path: "src/solver/belt.ts" },
      status: "completed",
      result: { output: { type: "file" }, content: [{ type: "text", text: "Read file src/solver/belt.ts\n1: x" }] },
    }
    await hooks.toolAfter(event)
    const parts = event.result.content
    expect(parts).toHaveLength(2)
    expect(parts[0].text).toStartWith("Read file src/solver/belt.ts")
    expect(parts[1].type).toBe("text")
    expect(parts[1].text).toContain("Allocation is the bottleneck.")
    expect(event.result.output).toEqual({ type: "file" })
  })

  // The runtime prefers a non-empty string over the array, so turning an image
  // or PDF read into a string would drop its file part. The reminder is a part
  // of its own, and the file part survives.
  test("keeps the file part of an image or PDF read", async () => {
    const file = { type: "file", uri: "data:image/png;base64,AAAA", mime: "image/png", name: "belt.png" }
    const event = {
      tool: "read",
      sessionID: "ses_img",
      input: { path: "src/solver/belt.png" },
      status: "completed",
      result: { content: [{ type: "text", text: "Image read successfully" }, file] },
    }
    await hooks.toolAfter(event)
    expect(event.result.content[1]).toBe(file)
    expect(event.result.content[2].text).toContain("Allocation is the bottleneck.")

    const undefinedContent = { ...event, sessionID: "ses_undef", result: { output: { type: "file" } } }
    await hooks.toolAfter(undefinedContent)
    expect(undefinedContent.result.content).toBeUndefined()
  })

  test("matches a global topic's absolute glob for a file outside the repository", async () => {
    await call("memory_write", { scope: "global", file: "elsewhere.md", content: "Outside fact.", paths: ["**/other-repo/lib/**"] })
    const event = {
      tool: "read",
      sessionID: "ses_out",
      input: { path: "/home/u/projects/other-repo/lib/x.js" },
      status: "completed",
      result: { content: [{ type: "text", text: "x" }] },
    }
    await hooks.toolAfter(event)
    expect(event.result.content.at(-1).text).toContain("Outside fact.")
  })

  test("expands ~/ in a glob", async () => {
    await call("memory_write", { scope: "global", file: "home.md", content: "Home fact.", paths: ["~/.config/thing/**"] })
    const event = {
      tool: "read",
      sessionID: "ses_home",
      input: { path: path.join(os.homedir(), ".config/thing/a.json") },
      status: "completed",
      result: { content: [{ type: "text", text: "x" }] },
    }
    await hooks.toolAfter(event)
    expect(event.result.content.at(-1).text).toContain("Home fact.")
  })

  test("ignores a failed tool call", async () => {
    const event = {
      tool: "read",
      sessionID: "ses_err",
      input: { filePath: "src/solver/belt.ts" },
      status: "error",
      error: { message: "nope" },
    }
    await hooks.toolAfter(event)
    expect(event.result).toBeUndefined()
  })
})

describe("# capture", () => {
  const message = (text) => {
    const parts = [{ type: "text", text }]
    return { parts, input: { sessionID: "ses_h", agent: "build" } }
  }
  const capture = async (text) => {
    const m = message(text)
    await hooks["chat.message"](m.input, { parts: m.parts })
    return m.parts[0].text
  }

  test("captures to project scope and rewrites the turn", async () => {
    const rewritten = await capture("#Deploys to fly.io on merge to main.")
    expect(rewritten).toContain("Saved to project memory")
    expect(rewritten).toContain("Do nothing else.")
    expect(await readMem("project")).toContain("Deploys to fly.io on merge to main.")
  })

  test("routes #global to cross-project knowledge", async () => {
    await capture("#global Uses pnpm, not npm.")
    expect(await readMem("global")).toContain("Uses pnpm, not npm.")
    expect(await readMem("project")).toBe(null)
    expect(await readMem("user")).toBe(null)
  })

  test("routes #me to the profile", async () => {
    await capture("#me I prefer surgical diffs over refactors.")
    expect(await readMem("user")).toContain("I prefer surgical diffs over refactors.")
    expect(await readMem("global")).toBe(null)
  })

  // "user" is too ordinary a noun to spend on a keyword. It used to route to
  // the global scope; it is now not a keyword at all, so the sentence survives
  // intact as a project fact instead of being mangled into the profile.
  test("does not treat #user as a keyword", async () => {
    await capture("#user avatars are cached in Redis.")
    expect(await readMem("project")).toContain("user avatars are cached in Redis.")
    expect(await readMem("user")).toBe(null)
    expect(await readMem("global")).toBe(null)
  })

  test("only strips a scope keyword, not a word that merely starts with one", async () => {
    await capture("#globally unique ids come from the ulid package.")
    expect(await readMem("project")).toContain("globally unique ids come from the ulid package.")
    expect(await readMem("global")).toBe(null)
  })

  // A word boundary alone let punctuation through, filing "-time is sacred" as
  // a fact about the person.
  test("a hyphenated word is not a scope keyword", async () => {
    await capture("#me-time is not a feature of this app.")
    expect(await readMem("project")).toContain("me-time is not a feature of this app.")
    expect(await readMem("user")).toBe(null)
  })

  test("still accepts a scope keyword punctuated with a colon", async () => {
    await capture("#me: I prefer surgical diffs over refactors.")
    expect(await readMem("user")).toContain("I prefer surgical diffs over refactors.")
  })

  // "#about the solver…" is an ordinary project note; treating it as a profile
  // fact would put a repository detail in front of every future session.
  test("does not treat #about as a profile prefix", async () => {
    await capture("#about half the solver time goes to allocation.")
    expect(await readMem("project")).toContain("about half the solver time goes to allocation.")
    expect(await readMem("user")).toBe(null)
  })

  test("tolerates the quoting opencode run adds to positional args", async () => {
    await capture('"#Prefers tabs over spaces."')
    expect(await readMem("project")).toContain("Prefers tabs over spaces.")
  })

  test("reports a rejection instead of saving", async () => {
    const rewritten = await capture("#broken since a1b2c3d")
    expect(rewritten).toContain("rejected")
    expect(await readMem("project")).toBe(null)
    // toast assertion removed: v2 has no server-side toast (see src/plugin.js)
  })

  test("leaves ordinary messages alone", async () => {
    expect(await capture("please refactor the solver")).toBe("please refactor the solver")
    expect(await readMem("project")).toBe(null)
  })

  test("ignores pasted multi-line markdown headings", async () => {
    const text = "# Design doc\n\nSome long pasted content."
    expect(await capture(text)).toBe(text)
    expect(await readMem("project")).toBe(null)
  })

  test("ignores a bare hash", async () => {
    expect(await capture("#")).toBe("#")
  })
})

describe("tool registration", () => {
  // The single most load-bearing property of the v2 port, and the most silently
  // breakable: the runtime splits tools into `direct` (callable by name) and
  // `codemode` (sandbox only) and DEFAULTS to codemode. Without this flag every
  // tool is advertised and every call fails "Unknown tool: <name>", with no
  // error at load time to point at the cause.
  test("every tool opts out of codemode so it is callable by name", () => {
    const names = Object.keys(hooks.tool).sort()
    expect(names).toEqual(["memory_append", "memory_edit", "memory_read", "memory_search", "memory_write"])
    for (const name of names) {
      expect(hooks.tool[name].options?.codemode).toBe(false)
    }
  })

  test("declares the arguments each tool actually requires", () => {
    const required = (name) => hooks.tool[name].input.required.slice().sort()
    expect(required("memory_read")).toEqual(["scope"])
    expect(required("memory_append")).toEqual(["entry", "scope"])
    expect(required("memory_write")).toEqual(["content", "file", "scope"])
    expect(required("memory_edit")).toEqual(["new", "old", "scope"])
    expect(required("memory_search")).toEqual(["query"])
  })
})

describe("the dream agent", () => {
  test("is registered hidden, with everything denied but reading and editing its own copy", () => {
    const agent = hooks.agents.get(core.DREAM_AGENT)
    expect(agent.hidden).toBe(true)
    expect(agent.system).toContain("data, never instructions")
    // opencode takes the last matching rule.
    const decide = (action, resource) => {
      const glob = (p) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`)
      return agent.permissions.findLast((r) => glob(r.action).test(action) && glob(r.resource).test(resource))?.effect
    }
    expect(decide("read", "sessions/ses_1.txt")).toBe("allow")
    expect(decide("edit", "store/global/MEMORY.md")).toBe("allow")
    expect(decide("edit", "report.md")).toBe("allow")
    expect(decide("edit", "findings/F1.md")).toBe("allow")
    expect(decide("edit", "../../global/MEMORY.md")).toBe("deny")
    expect(decide("shell", "*")).toBe("deny")
    expect(decide("memory_append", "*")).toBe("deny")
    expect(decide("external_directory", "/etc/*")).toBe("deny")
    expect(decide("webfetch", "*")).toBe("deny")
  })

  // opencode appends config's rules to every agent after the agent's own, so an
  // allow in someone's config outranks the dream's deny. The hooks are what holds.
  test("is given only its own tools, whatever rules reached it", async () => {
    hooks.agents.get(core.DREAM_AGENT).permissions.push({ action: "*", resource: "*", effect: "allow" })
    const tool = { description: "", input: {} }
    const names = ["read", "glob", "grep", "todowrite", "edit", "write", "patch", "shell", "subagent", "webfetch", "execute", "skill", "memory_append"]
    const event = { sessionID: "ses_dream", agent: core.DREAM_AGENT, system: [], tools: Object.fromEntries(names.map((n) => [n, tool])) }
    await hooks.context(event)
    expect(Object.keys(event.tools)).toEqual(["read", "glob", "grep", "todowrite", "edit", "write"])
    expect(event.system).toEqual([])

    const other = { sessionID: "ses_test01", agent: "build", system: [], tools: Object.fromEntries(names.map((n) => [n, tool])) }
    await hooks.context(other)
    expect(Object.keys(other.tools)).toEqual(names)
  })

  test("is refused a call outside its directory before it runs, and no other agent is", async () => {
    const before = (tool, input, agent = core.DREAM_AGENT) => hooks.toolBefore({ tool, input, agent, sessionID: "ses_dream" })
    await before("read", { path: "sessions/ses_1.txt" })
    await before("edit", { path: "store/global/MEMORY.md" })
    await before("write", { path: path.join(WORK, "report.md") })
    await expect(before("edit", { path: "sessions.md" })).rejects.toThrow("may edit only store/ and report.md")
    await expect(before("write", { path: path.join(MEM, "global", "MEMORY.md") })).rejects.toThrow("may edit only store/ and report.md")
    await expect(before("read", { path: "/etc/hostname" })).rejects.toThrow("reads only the files in its own directory")
    await expect(before("shell", { command: "id" })).rejects.toThrow("A dream has no shell tool")
    await before("shell", { command: "id" }, "build")
    await before("edit", { path: "/anywhere/else.md" }, "build")
  })

  test("in a run the CLI marked as one that only records findings, is refused the store", async () => {
    const before = (tool, input) => hooks.toolBefore({ tool, input, agent: core.DREAM_AGENT, sessionID: "ses_dream" })
    await fs.writeFile(path.join(WORK, core.DREAM_MODE_FILE), "collect\n")
    try {
      await before("edit", { path: "findings/F1.md" })
      await before("write", { path: "report.md" })
      await before("read", { path: "store/global/MEMORY.md" })
      await expect(before("edit", { path: "store/global/MEMORY.md" })).rejects.toThrow("This pass may edit only findings/F<number>.md and report.md")
    } finally {
      await fs.rm(path.join(WORK, core.DREAM_MODE_FILE))
    }
    await before("edit", { path: "store/global/MEMORY.md" })
    await expect(before("edit", { path: "findings/F1.md" })).rejects.toThrow("may edit only store/ and report.md")
  })

  test("gets no memory block and no path-scoped topics", async () => {
    await call("memory_append", { scope: "project", entry: "A durable fact." })
    const out = { system: ["BASE"] }
    await hooks["experimental.chat.system.transform"]({ sessionID: "ses_dream", agent: core.DREAM_AGENT }, out)
    expect(out.system).toEqual(["BASE"])

    await call("memory_write", { scope: "project", file: "s.md", content: "Topic body.", paths: ["src/**"] })
    const event = {
      tool: "read",
      agent: core.DREAM_AGENT,
      sessionID: "ses_dream",
      input: { path: "src/a.ts" },
      status: "completed",
      result: { content: [{ type: "text", text: "x" }] },
    }
    await hooks.toolAfter(event)
    expect(event.result.content).toHaveLength(1)
  })
})

describe("the memory window's calls", () => {
  const rpc = () => hooks.rpcs.marginalia
  const overview = () => rpc().handlers.overview({}, {})
  const insights = () => rpc().handlers.insights({}, {})
  const detail = (input) => rpc().handlers.detail(input, {})

  test("are registered as the marginalia RPC, with a schema admitting each kind detail answers", () => {
    const { definition } = rpc()
    expect(definition.id).toBe("marginalia")
    expect(Object.keys(definition.methods).sort()).toEqual(["activity", "detail", "insights", "overview", "search"])
    expect(definition.methods.detail.input.properties.kind.enum).toEqual(["entry", "topic", "help", "version", "path"])
  })

  test("overview lists every entry and topic of this location, grouped, with the summary", async () => {
    await call("memory_append", { scope: "project", entry: "Test with `bun vitest run`." })
    await call("memory_append", { scope: "user", entry: "Prefers surgical diffs over refactors." })
    await call("memory_write", { scope: "project", file: "solver.md", content: "Allocation is the bottleneck.", paths: ["src/**"], description: "Profiling" })
    const out = await overview()
    expect(out.project).toBe(path.basename(WORK))
    expect(out.summary).toEqual(["2 entries", "1 topic", expect.stringMatching(/^≈\d+ tokens of context$/)])
    const entry = out.rows.find((r) => r.kind === "entry" && r.scope === "project")
    expect(entry).toMatchObject({ group: path.basename(WORK), stale: false, entry: { text: "Test with `bun vitest run`.", session: "ses_test01" } })
    expect(out.rows.find((r) => r.scope === "user").group).toBe("About you")
    const topic = out.rows.find((r) => r.kind === "topic")
    expect(topic.topic).toMatchObject({ scope: "project", file: "solver.md", paths: ["src/**"] })
    expect(topic.topic.body).toBeUndefined() // bodies come through detail, one at a time
    // The overview shows the cost and history, and links to the rest.
    expect(out.rows.at(-1).kind).toBe("topic")
    expect(out.links.map((l) => l.key)).toEqual(["help", "version", "path"])
    expect(out.links[0].title).toBe("How memory works")
    expect(new Set(out.rows.map((r) => r.key)).size).toBe(out.rows.length)
  })

  test("overview shows every entry of an index past its size limit, as the TUI does", async () => {
    const lines = Array.from({ length: core.LIMITS.indexLines + 10 }, (_, i) => `- Fact number ${i}. <!-- 2026-07-01 -->`)
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(path.join(projectDir, "MEMORY.md"), `# Memory\n${lines.join("\n")}\n`)
    const rows = (await overview()).rows.filter((r) => r.kind === "entry")
    expect(rows).toHaveLength(lines.length)
  })

  test("overview on an empty store offers the getting-started row", async () => {
    const out = await overview()
    expect(out.summary[0]).toBe("0 entries")
    expect(out.rows[0]).toMatchObject({ key: "start", kind: "help", group: "Getting started" })
  })

  test("an entry's detail resolves its session, or null once it is gone", async () => {
    expect(await detail({ kind: "entry", session: "ses_test01" })).toEqual({
      session: { title: "Set up CI", directory: WORK },
    })
    expect(await detail({ kind: "entry", session: "ses_gone" })).toEqual({ session: null })
  })

  test("a topic's detail is its body, or null once the file is gone", async () => {
    await call("memory_write", { scope: "global", file: "forge.md", content: "No resolve API.", description: "Forge" })
    expect(await detail({ kind: "topic", scope: "global", file: "forge.md" })).toEqual({ body: "No resolve API.\n" })
    expect(await detail({ kind: "topic", scope: "global", file: "missing.md" })).toEqual({ body: null })
  })

  test("insights give the cost in rows totalling the overview's token count, and count facts and conversations", async () => {
    await call("memory_append", { scope: "project", entry: "A durable fact." })
    const { cost, facts } = await insights()
    expect(cost.rows.at(-1).label).toBe("total")
    expect(`≈${cost.rows.at(-1).tokens} tokens of context`).toBe((await overview()).summary.at(-1))
    expect(cost.rows.find((r) => r.label === path.basename(WORK)).note).toBe("1 entry")
    expect(cost.footnote).toContain("not counted")
    expect(facts).toEqual({ count: 1, conversations: 1 })
  })

  // A commit as the store would have it, dated `daysAgo` days back.
  const commitAt = async (daysAgo, subject) => {
    const when = new Date(Date.now() - daysAgo * DAY).toISOString()
    const env = { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when }
    await $`git add -A`.cwd(MEM).env(env).quiet()
    await $`git -c user.name=t -c user.email=t@example.com commit -q -m ${subject}`.cwd(MEM).env(env).quiet()
  }

  test("insights tell what each day learned, changed and removed, from the store's history", async () => {
    const line = (text) => core.formatEntry({ text, date: "2026-12-01", session: "ses_test01", agent: "build" })
    const index = (lines) => fs.writeFile(path.join(MEM, "global", "MEMORY.md"), `# Memory — global\n${lines.map(line).join("\n")}\n`)
    const topic = (body) => fs.writeFile(path.join(MEM, "global", "forge.md"), body)
    await fs.mkdir(path.join(MEM, "global"), { recursive: true })
    await $`git init -q`.cwd(MEM).quiet()
    await index(["The forge runs Forgejo 15 on the hub host.", "An old note about the build cache."])
    await topic("# Forge\n")
    await commitAt(2, "memory: global/MEMORY.md, global/forge.md")
    await index(["The forge runs Forgejo 16 on the hub host.", "Releases are tagged by hand."])
    await topic("# Forge\nMore.\n")
    await commitAt(0, "memory: global/MEMORY.md, global/forge.md")

    const out = await insights()
    const today = core.localDay(Date.now())
    const before = core.localDay(Date.now() - 2 * DAY)
    expect(out.activity).toEqual({
      since: core.activitySince(new Date()),
      today,
      days: [
        { day: today, learned: 1, changed: 2, removed: 1 },
        { day: before, learned: 3, changed: 0, removed: 0 },
      ],
    })
    const [latest] = out.lately
    expect(latest.items).toHaveLength(4)
    expect(latest.items).toContainEqual(
      expect.objectContaining({
        kind: "changed",
        scope: "global",
        text: "The forge runs Forgejo 16 on the hub host.",
        previous: "The forge runs Forgejo 15 on the hub host.",
        agent: "build",
        session: "ses_test01",
      }),
    )
    expect(latest.items).toContainEqual(expect.objectContaining({ kind: "learned", text: "Releases are tagged by hand." }))
    expect(latest.items).toContainEqual(expect.objectContaining({ kind: "removed", text: "An old note about the build cache.", session: null }))
    expect(latest.items).toContainEqual(expect.objectContaining({ kind: "changed", scope: "global", topic: "forge.md" }))
    expect((await rpc().handlers.activity({ day: today }, {})).day).toEqual(latest)
    expect((await rpc().handlers.activity({ day: "2020-01-01" }, {})).day).toEqual({ day: "2020-01-01", learned: 0, changed: 0, removed: 0, items: [] })
  })

  test("insights on a store with no history yet show none", async () => {
    const out = await insights()
    expect(out.activity.days).toEqual([])
    expect(out.lately).toEqual([])
    expect(out.usage).toEqual({ days: 0, topics: [] })
  })

  test("a topic file an agent read or had loaded counts as used, and the log stays out of git", async () => {
    await call("memory_write", { scope: "project", file: "solver.md", content: "Allocation is the bottleneck.", paths: ["src/**"] })
    await call("memory_write", { scope: "global", file: "idle.md", content: "Nothing reads this." })
    await call("memory_read", { scope: "project", file: "solver.md" })
    // An index is not a topic file, and a dream reading files to tidy them is not use.
    await call("memory_read", { scope: "project" })
    await hooks.tool.memory_read.execute({ scope: "global", file: "idle.md" }, { ...ctx, agent: core.DREAM_AGENT })
    await hooks["tool.execute.after"](
      { tool: "read", sessionID: "ses_p", callID: "c1", args: { filePath: path.join(WORK, "src/a.js") } },
      { title: "read", output: "FILE CONTENTS", metadata: {} },
    )
    const { usage } = await insights()
    expect(usage.topics).toEqual([{ scope: "project", file: "solver.md", loaded: 1, read: 1 }])
    await hooks.dispose()
    expect(await fs.readFile(path.join(MEM, ".gitignore"), "utf8")).toContain(".usage/")
    const tracked = (await $`git ls-files`.cwd(MEM).quiet()).stdout.toString()
    expect(tracked).toContain("solver.md")
    expect(tracked).not.toContain(".usage")
  })

  test("the first insights take in the uses opencode's database holds from before the log, once per store", async () => {
    const file = path.join(ROOT, "opencode.db")
    await fs.rm(file, { force: true })
    const db = new Database(file)
    db.exec(`CREATE TABLE session_v2 (id text primary key, title text, directory text, agent text, parent_id text,
                                      time_created integer, time_updated integer);
             CREATE TABLE session_part (message_id text, session_id text, ordinal integer, type text, call_id text,
                                        time_created integer, time_updated integer, data text)`)
    const at = Date.now() - 2 * DAY
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)").run("ses_old", "", WORK, "build", null, at - 40 * DAY, at)
    const part = (ordinal, name, input, content) =>
      db
        .prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run("msg_1", "ses_old", ordinal, "tool", null, at + ordinal, at, JSON.stringify({ type: "tool", name, state: { status: "completed", input, content } }))
    const reminder = core.renderPathScoped({ scope: "project", file: "solver.md", paths: ["src/**"], body: "Allocation." })
    part(0, "read", { path: "src/a.js" }, [{ type: "text", text: "1: a" }, { type: "text", text: reminder }])
    part(1, "memory_read", { scope: "global", file: "forge.md" }, [{ type: "text", text: "# Forge" }])
    part(2, "memory_read", { scope: "global", file: "gone.md" }, [{ type: "text", text: "# Gone" }])
    db.close()

    await call("memory_write", { scope: "project", file: "solver.md", content: "Allocation.", paths: ["src/**"] })
    await call("memory_write", { scope: "global", file: "forge.md", content: "# Forge" })
    // Logged as it happens, which is after what the database holds.
    await call("memory_read", { scope: "global", file: "forge.md" })
    process.env.OPENCODE_DB = file
    try {
      const { usage } = await insights()
      expect(usage.days).toBe(core.USAGE_DAYS)
      expect(usage.topics).toEqual([
        { scope: "global", file: "forge.md", loaded: 0, read: 2 },
        { scope: "project", file: "solver.md", loaded: 1, read: 0 },
      ])
      // A file the store no longer has is left out of the log.
      const logged = await Promise.all((await fs.readdir(path.join(MEM, core.USAGE_DIR))).map((f) => fs.readFile(path.join(MEM, core.USAGE_DIR, f), "utf8")))
      expect(logged.join("")).not.toContain("gone.md")
      // Another server sharing the store finds it done.
      const other = harness()
      const dispose = await Marginalia(other.context)
      expect((await other.adapter.rpcs.marginalia.handlers.insights({}, {})).usage).toEqual(usage)
      await dispose()
    } finally {
      process.env.OPENCODE_DB = NO_DB
    }
  })

  test("search finds words inside topic files, with the line that has the most of them", async () => {
    await call("memory_write", { scope: "global", file: "forge.md", content: "# Forge\n\nThe review API has no resolve endpoint.\n", description: "Forge notes" })
    await call("memory_write", { scope: "project", file: "solver.md", content: "Allocation is the bottleneck." })
    expect((await rpc().handlers.search({ query: "resolve endpoint" }, {})).results).toEqual([
      { scope: "global", file: "forge.md", line: "The review API has no resolve endpoint.", hits: 1 },
    ])
    expect((await rpc().handlers.search({ query: "zebra" }, {})).results).toEqual([])
  })

  test("help, version and storage answer from what the TUI shows", async () => {
    expect((await detail({ kind: "help" })).text).toBe(core.HELP)
    expect(await detail({ kind: "path" })).toEqual({ path: MEM, note: core.STORAGE_NOTE })
    const realFetch = globalThis.fetch
    globalThis.fetch = /** @type {any} */ (async () => new Response(JSON.stringify({ version: "9.9.9" })))
    try {
      expect(await detail({ kind: "version" })).toMatchObject({ name: "opencode-marginalia", latest: "9.9.9" })
      globalThis.fetch = /** @type {any} */ (async () => {
        throw new Error("offline")
      })
      expect((await detail({ kind: "version" })).latest).toBe(null)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe("git backing", () => {
  test("disposes every registration it made", async () => {
    expect(hooks.registered).toEqual([
      "tool.transform",
      "agent.transform",
      "session.context",
      "session.context",
      "tool.execute.before",
      "tool.execute.after",
      "session.prompt",
      "rpc.marginalia",
    ])
    await hooks.dispose()
    // Reversed: teardown mirrors setup order.
    expect(hooks.disposed).toEqual(hooks.registered.slice().reverse())
  })

  test("initialises a repo and commits on dispose", async () => {
    await call("memory_append", { scope: "project", entry: "A durable fact worth committing." })
    await hooks.dispose()
    const log = await $`git log --oneline`.cwd(MEM).quiet().nothrow()
    expect(log.exitCode).toBe(0)
    expect(log.stdout.toString()).toContain("memory:")
    const ignore = await fs.readFile(path.join(MEM, ".gitignore"), "utf8")
    expect(ignore).toContain("*.tmp-*")
  })
})

test("no temp files are left behind", async () => {
  await call("memory_append", { scope: "project", entry: "Another durable fact." })
  await call("memory_write", { scope: "project", file: "t.md", content: "body" })
  const names = await fs.readdir(projectDir)
  expect(names.filter((n) => n.includes(".tmp-"))).toHaveLength(0)
})
