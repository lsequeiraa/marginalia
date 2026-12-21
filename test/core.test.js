import { describe, expect, test } from "bun:test"
import {
  HELP,
  LIMITS,
  activitySince,
  browseRows,
  buildOptions,
  checkIndexLimits,
  costBreakdown,
  costRows,
  dailyActivity,
  daysBetween,
  dropEmptyEntries,
  entriesOf,
  estimateTokens,
  formatEntry,
  formatCost,
  formatProvenance,
  formatSearch,
  globToRegExp,
  injectedTopics,
  isStale,
  lintEntry,
  matchesPaths,
  menuParts,
  menuTitle,
  orderTopics,
  parseActivity,
  parseEntry,
  parseFrontmatter,
  parseMemoryFile,
  parseUsage,
  projectKey,
  provenanceNote,
  relevantTopics,
  renderBlock,
  renderPathScoped,
  searchMemory,
  serializeFrontmatter,
  serializeMemoryFile,
  similarEntries,
  similarity,
  tokenize,
  usageCounts,
  usageFiles,
  visibilityNote,
  withStoreIgnores,
  wrap,
} from "../src/core.js"

describe("projectKey", () => {
  test("is stable and derived from the repo root", () => {
    expect(projectKey("/home/luigi/projects/endfield-calc")).toBe(projectKey("/home/luigi/projects/endfield-calc"))
    expect(projectKey("/home/luigi/projects/endfield-calc")).toStartWith("endfield-calc-")
  })
  test("distinguishes same-named repos in different places", () => {
    expect(projectKey("/a/endfield-calc")).not.toBe(projectKey("/b/endfield-calc"))
  })
  test("tolerates trailing slashes and odd characters", () => {
    expect(projectKey("/a/endfield-calc/")).toBe(projectKey("/a/endfield-calc"))
    expect(projectKey("/a/My Repo!")).toMatch(/^my-repo-[0-9a-f]{8}$/)
  })
  test("handles the filesystem root", () => {
    expect(projectKey("/")).toStartWith("root-")
  })
})

describe("lintEntry — rejects", () => {
  const rejected = {
    "secret-pattern": [
      "the key is sk-abcdefghijklmnopqrstuvwx",
      "token ghp_abcdefghijklmnopqrstuvwxyz12",
      "uses AKIA1234567890ABCDEF for s3",
      "slack hook xoxb-1234567890-abcdef",
      "-----BEGIN RSA PRIVATE KEY-----",
    ],
    "secret-assignment": ["db password is hunter2xyz", "API key = Ab3defghijkl", "secret: Zx99totallyreal"],
    "commit-sha": ["broken since a1b2c3d", "regression introduced in deadbe3f0011"],
    "file-line": ["bug lives in src/solver/belt.ts:412", "see app/main.py:17"],
    transient: [
      "currently on the feat/x branch",
      "the build is broken right now",
      "for now we skip the e2e suite",
      "so far only chrome is supported",
    ],
    "too-long": ["x".repeat(LIMITS.entryChars + 1)],
    empty: ["", "   "],
  }
  for (const [rule, samples] of Object.entries(rejected)) {
    for (const s of samples) {
      test(`${rule}: ${JSON.stringify(s.slice(0, 44))}`, () => {
        const r = lintEntry(s)
        expect(r.ok).toBe(false)
        expect(r.rule).toBe(rule)
        expect(r.message.length).toBeGreaterThan(10)
      })
    }
  }
})

describe("lintEntry — accepts", () => {
  const accepted = [
    "Uses pnpm, not npm, for all JS projects.",
    "Test with `bun vitest run`; lint with `bun run lint`.",
    "The API key is stored in .env, never commit it.",
    "Prefers surgical diffs and dislikes unrequested refactors.",
    "Memoizing the belt solver gave no gain — the bottleneck is allocation.",
    "Worktrees live on /mnt/d, not in .worktrees/.",
    "The defaced banner asset was replaced by the design team.",
    "Dev server runs on localhost:3000.",
    "The staging API is at api.example.com:8443.",
    "Prefer `rg` over grep when searching.",
    // Regressions: the /i flag once folded [0-9A-Z] to [0-9A-Za-z] and matched prose.
    "The auth token is rotated by ops every quarter.",
    "The API key is set in 1password under the shared vault.",
    "Credentials are managed by the deploy pipeline.",
  ]
  for (const s of accepted) {
    test(JSON.stringify(s.slice(0, 48)), () => {
      const r = lintEntry(s)
      expect(r).toEqual({ ok: true })
    })
  }
  test("boundary: exactly at the length limit passes", () => {
    expect(lintEntry("y".repeat(LIMITS.entryChars)).ok).toBe(true)
  })
})

describe("similarity", () => {
  test("catches a direct contradiction", () => {
    expect(similarity("Uses pnpm, not npm, for all JS projects.", "Uses npm for JS projects.").score).toBeGreaterThan(0.4)
  })
  test("ignores unrelated entries", () => {
    expect(similarity("Test with bun vitest run.", "Prefers dark mode in the editor.").score).toBe(0)
  })
  test("empty input scores zero rather than dividing by zero", () => {
    expect(similarity("", "anything at all").score).toBe(0)
    expect(similarity("the a of", "an it is").score).toBe(0)
  })
  test("tokenize drops stopwords and punctuation", () => {
    expect(tokenize("Uses the pnpm, not npm!")).toEqual(["pnpm", "npm"])
  })
})

describe("similarEntries", () => {
  const entries = [
    { text: "Uses npm for JS projects." },
    { text: "Test with bun vitest run." },
    { text: "Prefers dark mode." },
  ]
  test("surfaces the conflicting entry only", () => {
    const hits = similarEntries("Uses pnpm, not npm, for all JS projects.", entries)
    expect(hits).toHaveLength(1)
    expect(hits[0].text).toBe("Uses npm for JS projects.")
  })
  test("returns nothing when there is no overlap", () => {
    expect(similarEntries("Deploys via fly.io on merge.", entries)).toHaveLength(0)
  })
  test("respects the limit", () => {
    const many = Array.from({ length: 10 }, () => ({ text: "Uses npm for JS projects." }))
    expect(similarEntries("Uses npm for JS projects.", many, { limit: 3 })).toHaveLength(3)
  })
  test("a single shared token is not enough", () => {
    expect(similarEntries("npm", [{ text: "npm" }])).toHaveLength(0)
  })
})

describe("entry round-trip", () => {
  test("parses full provenance", () => {
    expect(parseEntry("- Uses pnpm. <!-- 2026-07-27 · ses_5b0a31 · build -->")).toEqual({
      text: "Uses pnpm.",
      negative: false,
      date: "2026-07-27",
      session: "ses_5b0a31",
      agent: "build",
    })
  })
  test("parses a negative entry", () => {
    const e = parseEntry("- ✗ Memoizing gave no gain. <!-- 2026-07-01 · ses_9f -->")
    expect(e.negative).toBe(true)
    expect(e.text).toBe("Memoizing gave no gain.")
    expect(e.agent).toBe(null)
  })
  test("parses a hand-written entry with no provenance", () => {
    expect(parseEntry("- Just a plain fact")).toMatchObject({ text: "Just a plain fact", date: null, session: null })
  })
  test("ignores non-entry lines", () => {
    expect(parseEntry("## Heading")).toBe(null)
    expect(parseEntry("")).toBe(null)
    expect(parseEntry("plain prose")).toBe(null)
  })
  test("an entry left with only its provenance is not listed, and can be dropped", () => {
    const file = "# M\n- Real fact. <!-- 2026-07-01 -->\n-  <!-- 2026-11-05 · ses_x · build -->\n"
    expect(entriesOf(parseMemoryFile(file)).map((e) => e.text)).toEqual(["Real fact."])
    expect(dropEmptyEntries(file)).toBe("# M\n- Real fact. <!-- 2026-07-01 -->\n")
  })
  test("drops the comment left when an entry's dash and text were deleted without it", () => {
    const file = "# M\n- Real fact.\n <!-- 2026-11-14 · ses_x · build -->\n<!-- a note for humans -->\n"
    expect(dropEmptyEntries(file)).toBe("# M\n- Real fact.\n<!-- a note for humans -->\n")
  })
  test("format(parse(x)) === x", () => {
    const line = "- ✗ Memoizing gave no gain. <!-- 2026-07-01 · ses_9f2c11 · build -->"
    expect(formatEntry(parseEntry(line))).toBe(line)
  })
  test("preserves headings, prose and blank lines through a file round-trip", () => {
    const src = ["# Memory", "", "Some prose.", "- A fact <!-- 2026-01-01 · ses_a · build -->", "", "## Section", "- ✗ A failure"].join("\n")
    expect(serializeMemoryFile(parseMemoryFile(src))).toBe(src)
    expect(entriesOf(parseMemoryFile(src))).toHaveLength(2)
  })
})

describe("frontmatter", () => {
  test("parses inline arrays and strings", () => {
    const { data, body } = parseFrontmatter('---\ndescription: Belt notes\npaths: ["src/solver/**", "lib/*.ts"]\n---\nBody here\n')
    expect(data.description).toBe("Belt notes")
    expect(data.paths).toEqual(["src/solver/**", "lib/*.ts"])
    expect(body).toBe("Body here\n")
  })
  test("parses dash lists", () => {
    const { data } = parseFrontmatter("---\npaths:\n  - src/**\n  - test/**\n---\nx")
    expect(data.paths).toEqual(["src/**", "test/**"])
  })
  test("returns the whole document when there is no frontmatter", () => {
    expect(parseFrontmatter("no frontmatter here")).toEqual({ data: {}, body: "no frontmatter here" })
  })
  test("round-trips", () => {
    const out = serializeFrontmatter({ description: "d", paths: ["a/**"] }, "body")
    expect(parseFrontmatter(out)).toEqual({ data: { description: "d", paths: ["a/**"] }, body: "body" })
  })
  test("omits empty values entirely", () => {
    expect(serializeFrontmatter({ description: null, paths: [] }, "body")).toBe("body")
  })
})

describe("glob matching", () => {
  const cases = [
    ["src/solver/**", "src/solver/belt.ts", true],
    ["src/solver/**", "src/solver/deep/nested/belt.ts", true],
    ["src/solver/**", "src/solverX/belt.ts", false],
    ["src/solver/**", "app/src/solver/belt.ts", false],
    ["**/*.ts", "src/a/b.ts", true],
    ["**/*.ts", "b.ts", true],
    ["**/*.ts", "src/a/b.tsx", false],
    ["src/**/*.{ts,tsx}", "src/a/b.tsx", true],
    ["src/**/*.{ts,tsx}", "src/b.ts", true],
    ["src/**/*.{ts,tsx}", "src/b.js", false],
    ["*.md", "README.md", true],
    ["*.md", "docs/README.md", false],
    ["src/?.ts", "src/a.ts", true],
    ["src/?.ts", "src/ab.ts", false],
    ["a+b/*.ts", "a+b/c.ts", true],
  ]
  for (const [glob, path, want] of cases) {
    test(`${glob} vs ${path} → ${want}`, () => expect(globToRegExp(glob).test(path)).toBe(want))
  }
  test("matchesPaths normalises separators and ./ prefixes", () => {
    expect(matchesPaths("./src/solver/belt.ts", ["src/solver/**"])).toBe(true)
    expect(matchesPaths("src\\solver\\belt.ts", ["src/solver/**"])).toBe(true)
  })
  test("matchesPaths tries every spelling of a path", () => {
    expect(matchesPaths(["src/core.js", "/home/u/projects/m/src/core.js"], ["**/projects/m/src/**"])).toBe(true)
    expect(matchesPaths(["src/core.js", "/home/u/projects/m/src/core.js"], ["src/**"])).toBe(true)
    expect(matchesPaths(["/home/u/.config/opencode/plugins/x.js"], ["~/.config/opencode/**"], { home: "/home/u" })).toBe(true)
    expect(matchesPaths(["/home/u/.config/opencode/plugins/x.js"], ["~/.config/opencode/**"])).toBe(false)
  })
  test("matchesPaths is false for empty or missing globs", () => {
    expect(matchesPaths("a.ts", [])).toBe(false)
    expect(matchesPaths("a.ts", undefined)).toBe(false)
  })
})

describe("index limits", () => {
  test("flags a file over the line limit", () => {
    const r = checkIndexLimits("- x\n".repeat(LIMITS.indexLines + 10))
    expect(r.over).toBe(true)
    expect(r.message).toContain("limit for an index")
    expect(r.message).toContain("topic files")
  })
  test("counts lines as wc -l does, with or without the final newline", () => {
    expect(checkIndexLimits("# Memory\n- a\n- b\n").lines).toBe(3)
    expect(checkIndexLimits("# Memory\n- a\n- b").lines).toBe(3)
    expect(checkIndexLimits("").lines).toBe(0)
    expect(checkIndexLimits("- x\n".repeat(LIMITS.indexLines)).over).toBe(false)
  })
  test("warns when approaching the limit", () => {
    const r = checkIndexLimits("- x\n".repeat(Math.floor(LIMITS.indexLines * 0.9)))
    expect(r.over).toBe(false)
    expect(r.near).toBe(true)
  })
  test("is silent for a small file", () => {
    const r = checkIndexLimits("- one fact\n")
    expect(r.over).toBe(false)
    expect(r.near).toBe(false)
    expect(r.message).toBe(null)
  })
  test("flags byte overflow even with few lines", () => {
    expect(checkIndexLimits("x".repeat(LIMITS.indexBytes + 1)).over).toBe(true)
  })
})

describe("staleness", () => {
  const now = new Date("2026-07-27T00:00:00Z")
  test("counts whole days", () => expect(daysBetween("2026-07-20", now)).toBe(7))
  test("old entries are stale", () => expect(isStale({ date: "2026-01-01" }, now)).toBe(true))
  test("recent entries are not", () => expect(isStale({ date: "2026-07-01" }, now)).toBe(false))
  test("undated entries are never stale", () => expect(isStale({ date: null }, now)).toBe(false))
  test("the boundary is exclusive", () => {
    expect(isStale({ date: "2026-04-28" }, now)).toBe(false) // exactly 90 days
    expect(isStale({ date: "2026-04-27" }, now)).toBe(true) // 91 days
  })
})

describe("renderBlock", () => {
  const now = new Date("2026-07-27T00:00:00Z")
  const base = {
    userEntries: [{ text: "Prefers surgical diffs over refactors.", date: "2026-07-01", negative: false }],
    globalEntries: [{ text: "Uses pnpm, not npm.", date: "2026-07-01", negative: false }],
    projectEntries: [
      { text: "Test: `bun vitest run`.", date: "2026-07-02", negative: false },
      { text: "Memoizing the solver gave no gain.", date: "2026-07-03", negative: true },
      { text: "Worktrees live on /mnt/d.", date: "2026-01-20", negative: false },
    ],
    projectName: "endfield-calc",
    topics: [{ scope: "project", file: "solver-perf.md", bytes: 3400, description: "Belt profiling", paths: ["src/solver/**"] }],
    now,
  }

  test("contains every section and the protocol", () => {
    const { text } = renderBlock(base)
    expect(text).toContain("## About you")
    expect(text).toContain("## Across projects")
    expect(text).toContain("## endfield-calc")
    expect(text).toContain("## Topic files")
    expect(text).toContain("## Protocol")
    expect(text).toEndWith("</memory>")
  })

  test("keeps the three scopes in separate sections", () => {
    const { text } = renderBlock(base)
    const section = (heading) => text.slice(text.indexOf(`## ${heading}`)).split("\n\n")[0]
    expect(section("About you")).toContain("Prefers surgical diffs")
    expect(section("About you")).not.toContain("Uses pnpm")
    expect(section("Across projects")).toContain("Uses pnpm")
    expect(section("Across projects")).not.toContain("bun vitest run")
  })

  test("omits a section entirely rather than heading an empty one", () => {
    expect(renderBlock({ ...base, userEntries: [] }).text).not.toContain("## About you")
    expect(renderBlock({ ...base, globalEntries: [] }).text).not.toContain("## Across projects")
    expect(renderBlock({ ...base, projectEntries: [] }).text).not.toContain("## endfield-calc")
  })

  // The whole point of the profile: a preference does not rot on a clock.
  test("never marks a user entry unverified, however old", () => {
    const { text } = renderBlock({
      ...base,
      userEntries: [{ text: "Prefers surgical diffs.", date: "2020-01-01", negative: false }],
      projectEntries: [{ text: "Worktrees live on /mnt/d.", date: "2020-01-01", negative: false }],
    })
    expect(text).toContain("Prefers surgical diffs. [2020-01-01]\n")
    expect(text).toContain("Worktrees live on /mnt/d. [2020-01-01] [unverified since 2020-01]")
  })

  // The regression this scope split exists to prevent: knowledge accumulates
  // fast, the profile does not, and the profile is what changes behaviour.
  test("a huge knowledge index cannot squeeze out the profile", () => {
    const many = Array.from({ length: 800 }, (_, i) => ({ text: `Fact number ${i} about some API.`, date: "2026-07-01" }))
    const { text, bytes } = renderBlock({ ...base, globalEntries: many, projectEntries: many })
    expect(bytes).toBeLessThanOrEqual(LIMITS.blockBytes)
    expect(text).toContain("## About you")
    expect(text).toContain("Prefers surgical diffs over refactors.")
  })

  // The other half of the same rule: a reserved share is a floor, not a
  // ceiling. Capping each section at its share threw entries away while most of
  // the budget sat unspent.
  test("a section spends what the others do not want", () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ text: `Preference number ${i} about how to work.`, date: "2026-07-01" }))
    for (const scope of ["userEntries", "globalEntries", "projectEntries"]) {
      const r = renderBlock({ projectName: "endfield-calc", now, [scope]: many })
      expect(r.bytes).toBeLessThanOrEqual(LIMITS.blockBytes)
      // Nothing else is competing, so the section should fill the block rather
      // than stop at its share.
      expect(r.bytes).toBeGreaterThan(LIMITS.blockBytes * 0.9)
    }
  })

  // Until someone records a profile the user share is unspent, and it should
  // fall to the project rather than inflate the knowledge index.
  test("an empty profile hands its share to the project, not to knowledge", () => {
    const many = (w) => Array.from({ length: 300 }, (_, i) => ({ text: `Fact number ${i} ${w}.`, date: "2026-07-01" }))
    const { text } = renderBlock({ projectName: "endfield-calc", now, globalEntries: many("about an API"), projectEntries: many("about the repo") })
    const kept = (w) => text.split("\n").filter((l) => l.includes(w)).length
    expect(kept("about the repo")).toBeGreaterThan(kept("about an API"))
  })

  test("stays under the byte cap whatever the project is called", () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ text: `Fact number ${i} about the project.`, date: "2026-07-01" }))
    // ASCII and multi-byte alike: chrome is measured in bytes, not characters.
    for (const ch of ["p", "日"]) {
      for (let n = 1; n <= 80; n++) {
        const r = renderBlock({ projectName: ch.repeat(n), userEntries: many, globalEntries: many, projectEntries: many, now })
        expect(r.bytes).toBeLessThanOrEqual(LIMITS.blockBytes)
      }
    }
  })

  test("reports truncation as soon as it drops a single entry, and counts it correctly", () => {
    const grow = (n) => Array.from({ length: n }, (_, i) => ({ text: `Fact number ${i} about the project.`, date: "2026-07-01" }))
    // Walk up past the point entries start being dropped. The flag and the
    // marker used to disagree by exactly one entry, and the marker's own count
    // has to survive the lines it displaces to make room for itself.
    for (let n = 1; n <= 200; n++) {
      const entries = grow(n)
      const r = renderBlock({ projectName: "endfield-calc", projectEntries: entries, now })
      expect(r.truncated).toBe(r.text.includes("more not shown"))
      const claimed = /\((\d+) more not shown/.exec(r.text)
      if (claimed) {
        const shown = r.text.split("\n").filter((l) => l.startsWith("- Fact number")).length
        expect(Number(claimed[1])).toBe(entries.length - shown)
      }
    }
  })
  test("marks negative entries and stale entries", () => {
    const { text } = renderBlock(base)
    expect(text).toContain("✗ Memoizing the solver gave no gain.")
    expect(text).toContain("[unverified since 2026-01]")
    expect(text).not.toContain("Test: `bun vitest run`. [2026-07-02] [unverified")
  })
  test("advertises path auto-loading", () => {
    expect(renderBlock(base).text).toContain("(auto-loads for src/solver/**)")
  })
  test("hides session ids from the rendered block", () => {
    const { text } = renderBlock({
      ...base,
      globalEntries: [{ text: "A fact.", date: "2026-07-01", session: "ses_secret123", negative: false }],
    })
    expect(text).not.toContain("ses_secret123")
    expect(text).toContain("[2026-07-01]")
  })
  test("reports its own token cost", () => {
    const { text, approxTokens } = renderBlock(base)
    expect(text).toContain("<memory tokens≈")
    expect(approxTokens).toBeGreaterThan(0)
  })
  test("stays under the hard byte cap and says what it dropped", () => {
    const many = Array.from({ length: 800 }, (_, i) => ({ text: `Fact number ${i} about the project.`, date: "2026-07-01" }))
    const r = renderBlock({ ...base, projectEntries: many, globalEntries: many })
    expect(r.bytes).toBeLessThanOrEqual(LIMITS.blockBytes)
    expect(r.truncated).toBe(true)
    expect(r.text).toContain("more not shown")
    expect(r.text).toContain("## Protocol")
  })
  test("degrades gracefully when empty", () => {
    const r = renderBlock({ projectName: "empty", now })
    expect(r.text).toContain("(no memory recorded yet)")
    expect(r.text).toContain("## Protocol")
    expect(r.truncated).toBe(false)
  })

  const topic = (file, extra = {}) => ({
    scope: "global",
    file,
    bytes: 2048,
    description: `Everything learned about ${file}, with the traps that cost an afternoon each time.`,
    paths: [],
    ...extra,
  })

  // The regression that emptied every block for six weeks: the topic listing
  // was not budgeted, so once it outgrew the cap there was nothing left for a
  // single entry, and the block then said no memory had been recorded.
  test("a growing topic listing cannot squeeze out the entries", () => {
    const topics = Array.from({ length: 600 }, (_, i) => topic(`topic-number-${i}.md`))
    const r = renderBlock({ ...base, topics })
    expect(r.bytes).toBeLessThanOrEqual(LIMITS.blockBytes)
    expect(r.text).toContain("Prefers surgical diffs over refactors.")
    expect(r.text).toContain("Uses pnpm, not npm.")
    expect(r.text).toContain("Test: `bun vitest run`.")
    expect(r.text).not.toContain("no memory recorded yet")
    expect(r.truncated).toBe(true)
  })

  test("never claims memory is empty when everything was squeezed out", () => {
    const r = renderBlock({ ...base, limits: { ...LIMITS, blockBytes: 512 } })
    expect(r.text).not.toContain("no memory recorded yet")
    expect(r.truncated).toBe(true)
  })

  test("lists relevant topics in full and the rest by name once they stop fitting", () => {
    const topics = [
      ...Array.from({ length: 1200 }, (_, i) => topic(`other-${i}.md`, { mtime: i })),
      topic("wrangler-traps.md", { paths: ["**/wrangler.jsonc"] }),
    ]
    const r = renderBlock({ ...base, topics, relevant: new Set(["global/wrangler-traps.md"]) })
    const section = r.text.slice(r.text.indexOf("## Topic files"), r.text.indexOf("## Protocol"))
    expect(section).toContain("global/wrangler-traps.md  2.0KB  Everything learned about wrangler-traps.md")
    expect(section).toContain("(auto-loads for **/wrangler.jsonc)")
    expect(section).toContain("Also: global/other-1199.md, global/other-1198.md") // most recent first
    expect(section).not.toContain("global/other-1199.md  2.0KB")
    expect(section).toMatch(/\((\d+) more topic files not listed; memory_search finds them\)/)
    const { topics: t } = r.sections
    expect(t.listed).toBe(1)
    expect(t.listed + t.named + Number(/\((\d+) more topic/.exec(section)[1])).toBe(topics.length)
  })

  test("lists every topic in full while they fit", () => {
    const topics = [topic("a.md"), topic("b.md")]
    const r = renderBlock({ ...base, topics })
    expect(r.text).toContain("global/a.md  2.0KB")
    expect(r.text).toContain("global/b.md  2.0KB")
    expect(r.text).not.toContain("Also:")
    expect(r.sections.topics).toEqual({ lines: expect.any(Array), listed: 2, named: 0, total: 2 })
  })

  test("clips a long description and a long glob list to one readable line", () => {
    const long = topic("long.md", { description: "x".repeat(300), paths: ["a/**", "b/**", "c/**"] })
    const line = renderBlock({ ...base, topics: [long] }).text.split("\n").find((l) => l.startsWith("global/long.md"))
    expect(line).toContain("…")
    expect(line).toContain("(auto-loads for a/**, +2 more)")
    expect(line.length).toBeLessThan(200)
  })

  test("reports how much of each section it shows", () => {
    const many = Array.from({ length: 800 }, (_, i) => ({ text: `Fact number ${i} about some API.`, date: "2026-07-01" }))
    const { sections } = renderBlock({ ...base, globalEntries: many })
    expect(sections.user).toMatchObject({ shown: 1, total: 1 })
    expect(sections.global.total).toBe(800)
    expect(sections.global.shown).toBeGreaterThan(0)
    expect(sections.global.shown).toBeLessThan(800)
  })

  // Shaped like the store this was measured on: a 49-entry profile, a 103-entry
  // knowledge index and 80 topic files. Under the old budget it showed none of
  // the profile; the whole of it has to fit.
  test("a store shaped like a real one keeps the whole profile", () => {
    const sentence = (n, i) => `${"Prefers a specific way of working that takes some words to describe ".slice(0, n)} ${i}`
    const userEntries = Array.from({ length: 49 }, (_, i) => ({ text: sentence(150, i), date: "2026-10-01" }))
    const globalEntries = Array.from({ length: 103 }, (_, i) => ({ text: sentence(170, i), date: "2026-10-01" }))
    const topics = Array.from({ length: 80 }, (_, i) => topic(`some-tool-${i}.md`, { paths: [`**/tool-${i}/**`] }))
    const r = renderBlock({ userEntries, globalEntries, topics, projectName: "marginalia", now })
    expect(r.bytes).toBeLessThanOrEqual(LIMITS.blockBytes)
    expect(r.sections.user.shown).toBe(49)
    expect(r.sections.global.shown).toBeGreaterThan(0)
    expect(r.sections.topics.listed + r.sections.topics.named).toBeGreaterThan(0)
  })
})

describe("searchMemory", () => {
  const docs = [
    { scope: "global", file: "MEMORY.md", description: "", body: "# Memory\n- Forgejo has no API for resolving review threads. <!-- 2026-07-01 · ses_x · build -->\n- Uses pnpm." },
    { scope: "global", file: "forgejo-api-traps.md", description: "Forgejo API traps", body: "Review comments need a position.\nMerging returns 405 on a race." },
    { scope: "project", file: "deploy.md", description: "Deploys", body: "Needs DOCKER_BUILDKIT=1." },
  ]

  test("ranks files by how many of the words they contain", () => {
    const r = searchMemory(docs, "forgejo review")
    expect(r.map((x) => x.file)).toEqual(["forgejo-api-traps.md", "MEMORY.md"])
    expect(r[0].matched).toBe(2)
  })
  test("matches words as prefixes", () => {
    expect(searchMemory(docs, "merg")[0].lines).toEqual(["Merging returns 405 on a race."])
  })
  test("but a short word only matches whole", () => {
    const short = [{ scope: "user", file: "MEMORY.md", description: "", body: "- Never use em dashes.\n- Works for an employer." }]
    expect(searchMemory(short, "em")[0].lines).toEqual(["Never use em dashes."])
  })
  test("shows index entries without their provenance comment", () => {
    const [hit] = searchMemory(docs, "resolving")
    expect(hit.lines).toEqual(["Forgejo has no API for resolving review threads. [2026-07-01]"])
  })
  test("matches a file by its name or description alone", () => {
    expect(searchMemory(docs, "deploys").map((x) => x.file)).toEqual(["deploy.md"])
  })
  test("returns nothing for a query with no usable words", () => {
    expect(searchMemory(docs, "the a")).toEqual([])
  })
  test("caps the lines shown per file and the files returned", () => {
    const big = { scope: "global", file: "big.md", description: "", body: Array.from({ length: 50 }, (_, i) => `trap ${i}`).join("\n") }
    const r = searchMemory([big], "trap", { perFile: 3 })
    expect(r[0].lines).toHaveLength(3)
    expect(r[0].hits).toBe(50)
    expect(searchMemory(Array.from({ length: 20 }, (_, i) => ({ ...big, file: `b${i}.md` })), "trap", { limit: 5 })).toHaveLength(5)
  })
  test("formats results with a pointer to memory_read, and says when nothing matched", () => {
    const out = formatSearch(searchMemory(docs, "forgejo review"), "forgejo review")
    expect(out).toContain("global/forgejo-api-traps.md  Forgejo API traps  (1 matching line)")
    expect(out).toContain("global/MEMORY.md  (1 matching line)")
    expect(out).toContain("memory_read")
    expect(formatSearch([], "nothing")).toContain('No memory matches "nothing"')
  })
})

describe("orderTopics", () => {
  const t = (scope, file, mtime = 0) => ({ scope, file, mtime })
  test("puts the project's own topics first, then relevant ones, then the most recent", () => {
    const order = orderTopics(
      [t("global", "old.md", 1), t("global", "new.md", 9), t("global", "match.md", 0), t("project", "own.md", 0)],
      new Set(["global/match.md"]),
    ).map((x) => x.file)
    expect(order).toEqual(["own.md", "match.md", "new.md", "old.md"])
  })
  test("keeps the given order when nothing distinguishes them", () => {
    expect(orderTopics([t("global", "b.md"), t("global", "a.md")]).map((x) => x.file)).toEqual(["b.md", "a.md"])
  })
})

describe("relevantTopics", () => {
  const files = ["site/wrangler.jsonc", "src/core.js", "README.md"]
  const root = "/home/u/projects/marginalia"
  const t = (file, paths) => ({ scope: "global", file, paths })
  test("matches repo-relative globs", () => {
    expect(relevantTopics([t("w.md", ["**/wrangler.jsonc"]), t("x.md", ["nothing/**"])], files, { root })).toEqual(new Set(["global/w.md"]))
  })
  test("matches globs written against the absolute path", () => {
    expect(relevantTopics([t("p.md", ["**/projects/marginalia/src/**"])], files, { root })).toEqual(new Set(["global/p.md"]))
  })
  test("expands ~/ to the home directory", () => {
    expect(relevantTopics([t("h.md", ["~/projects/marginalia/README.md"])], files, { root, home: "/home/u" })).toEqual(new Set(["global/h.md"]))
  })
  test("ignores topics without globs", () => {
    expect(relevantTopics([t("n.md", [])], files, { root }).size).toBe(0)
  })
})

describe("visibilityNote", () => {
  test("stays silent while everything is shown", () => {
    expect(visibilityNote({ shown: 3, total: 3 }, "profile")).toBeNull()
    expect(visibilityNote(undefined, "profile")).toBeNull()
  })
  test("stays silent when the entries written are shown", () => {
    expect(visibilityNote({ shown: 20, total: 103 }, "cross-project", [4, 20])).toBeNull()
    expect(visibilityNote({ shown: 20, total: 103 }, "cross-project")).toBeNull()
  })
  test("says where an entry below the cut is", () => {
    const note = visibilityNote({ shown: 20, total: 103 }, "cross-project", [3, 103])
    expect(note).toBe(
      "Session start shows the first 20 of 103 cross-project entries; this one is #103, found only by memory_search. " +
        "If every session needs it, move it up with memory_edit.",
    )
    expect(visibilityNote({ shown: 20, total: 103 }, "profile", [21, 22])).toContain("these are #21, #22, found only by memory_search")
  })
})

describe("renderPathScoped", () => {
  test("wraps content in a system-reminder", () => {
    const out = renderPathScoped({ scope: "project", file: "solver-perf.md", paths: ["src/solver/**"], body: "details" })
    expect(out).toStartWith("<system-reminder>")
    expect(out).toEndWith("</system-reminder>")
    expect(out).toContain("project/solver-perf.md")
    expect(out).toContain("details")
  })
  test("truncates oversized bodies", () => {
    const out = renderPathScoped({ scope: "project", file: "f.md", paths: ["**"], body: "z".repeat(5000) })
    expect(Buffer.byteLength(out, "utf8")).toBeLessThan(LIMITS.pathScopedBytes + 300)
    expect(out).toContain("truncated")
  })
})

describe("browseRows (what both memory browsers list)", () => {
  const now = new Date("2026-07-27T00:00:00Z")
  const shape = {
    userEntries: [{ text: "Prefers surgical diffs.", date: "2020-01-01", negative: false }],
    globalEntries: [{ text: "Forgejo cannot resolve review threads.", date: "2020-01-01", negative: false }],
    projectEntries: [
      { text: "Same fact.", date: "2026-07-02", negative: false },
      { text: "Same fact.", date: "2026-07-02", negative: false },
    ],
    topics: [{ scope: "global", file: "forge.md", bytes: 10, description: "", paths: [] }],
    projectName: "endfield-calc",
    now,
  }

  test("orders the scopes, then topics, then the utility rows, each under its group", () => {
    expect(browseRows(shape).map((r) => [r.kind, r.group])).toEqual([
      ["entry", "About you"],
      ["entry", "Across projects"],
      ["entry", "endfield-calc"],
      ["entry", "endfield-calc"],
      ["topic", "Topic files"],
      ["help", "Marginalia"],
      ["cost", "Marginalia"],
      ["history", "Marginalia"],
      ["version", "Marginalia"],
      ["path", "Marginalia"],
    ])
  })

  test("gives every row its own key, duplicates included", () => {
    const keys = browseRows(shape).map((r) => r.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys.slice(0, 5)).toEqual(["user/0", "global/0", "project/0", "project/1", "topic/global/forge.md"])
  })

  test("decides staleness by scope, never for the profile", () => {
    const rows = browseRows(shape)
    expect(rows.find((r) => r.scope === "user").stale).toBe(false)
    expect(rows.find((r) => r.scope === "global").stale).toBe(true)
  })

  test("leads an empty store with the getting-started row", () => {
    const rows = browseRows({ now })
    expect(rows[0]).toMatchObject({ key: "start", kind: "help", title: "No memory recorded yet" })
    expect(rows).toHaveLength(6)
  })
})

describe("menuParts", () => {
  test("is what menuTitle joins", () => {
    const shape = { globalEntries: [{}], topics: [{}, {}], approxTokens: 7 }
    expect(menuParts(shape)).toEqual(["1 entry", "2 topics", "≈7 tokens of context"])
    expect(menuTitle(shape)).toBe(`Memory   ${menuParts(shape).join("  ·  ")}`)
  })
})

describe("wrap", () => {
  test("breaks at the last space that fits", () => {
    expect(wrap("aaa bbb ccc", 7)).toBe("aaa bbb\nccc")
  })
  test("keeps indented lines and short lines as they are", () => {
    expect(wrap("    an indented example longer than the width\nshort", 10)).toBe("    an indented example longer than the width\nshort")
  })
  test("leaves a word longer than the width on a line of its own", () => {
    expect(wrap("a abcdefghij b", 5)).toBe("a\nabcdefghij\nb")
  })
})

describe("costRows", () => {
  const now = new Date("2026-07-27T00:00:00Z")
  test("lists each part, the total last, with the same notes formatCost prints", () => {
    const breakdown = costBreakdown({ now })
    const rows = costRows(breakdown, "endfield-calc", { project: 1 })
    expect(rows.map((r) => r.label)).toEqual(["protocol", "about you", "across projects", "endfield-calc", "topic index", "wrapper", "total"])
    expect(rows.at(-1).tokens).toBe(breakdown.total)
    expect(rows[3].note).toBe("1 entry")
    const printed = formatCost(breakdown, "endfield-calc", { project: 1 }).replace(/\s+/g, " ")
    for (const r of rows) expect(printed).toContain(r.note)
  })
})

describe("provenanceNote", () => {
  test("explains a missing or lost session, and is silent when there is one", () => {
    expect(provenanceNote({ session: null }, null)).toContain("No source session recorded")
    expect(provenanceNote({ session: "ses_x" }, null)).toBe("Session ses_x is no longer in the database.")
    expect(provenanceNote({ session: "ses_x" }, { title: "t" })).toBe(null)
  })
})

describe("buildOptions (the /memory modal)", () => {
  const now = new Date("2026-07-27T00:00:00Z")
  const base = {
    userEntries: [{ text: "Prefers surgical diffs.", date: "2026-07-01", negative: false, agent: "build" }],
    globalEntries: [{ text: "Forgejo cannot resolve review threads.", date: "2026-07-01", negative: false }],
    projectEntries: [
      { text: "Test: `bun vitest run`.", date: "2026-07-02", negative: false },
      { text: "Memoizing gave no gain.", date: "2026-07-03", negative: true },
      { text: "Worktrees live on /mnt/d.", date: "2026-01-20", negative: false },
    ],
    topics: [{ scope: "project", file: "solver-perf.md", bytes: 3400, description: "Belt profiling", paths: ["src/solver/**"] }],
    projectName: "endfield-calc",
    now,
  }
  const find = (opts, needle) => opts.find((o) => o.title.includes(needle))

  test("groups entries under About you, Across projects, the project, and Topic files", () => {
    const o = buildOptions(base)
    expect(find(o, "surgical diffs").category).toBe("About you")
    expect(find(o, "Forgejo").category).toBe("Across projects")
    expect(find(o, "bun vitest run").category).toBe("endfield-calc")
    expect(find(o, "solver-perf.md").category).toBe("Topic files")
  })

  test("carries the scope through so the detail view can read it", () => {
    const o = buildOptions(base)
    expect(find(o, "surgical diffs").value.scope).toBe("user")
    expect(find(o, "Forgejo").value.scope).toBe("global")
  })

  test("never flags a user entry as unverified", () => {
    const old = { text: "Prefers surgical diffs.", date: "2020-01-01", negative: false }
    const o = buildOptions({ ...base, userEntries: [old], globalEntries: [old] })
    expect(o.filter((x) => x.value.scope === "user")[0].description).toBeUndefined()
    expect(o.filter((x) => x.value.scope === "global")[0].description).toBe("unverified since 2020-01")
  })

  test("marks negative entries and carries the entry through in value", () => {
    const o = find(buildOptions(base), "Memoizing")
    expect(o.title).toStartWith("✗ ")
    expect(o.value).toMatchObject({ kind: "entry", scope: "project" })
    expect(o.value.entry.negative).toBe(true)
  })

  test("puts the date in the footer, not inline", () => {
    const o = find(buildOptions(base), "bun vitest run")
    expect(o.footer).toBe("2026-07-02")
    expect(o.description).toBeUndefined()
    expect(o.title).not.toContain("2026-07-02")
  })

  test("uses the description solely to flag staleness", () => {
    expect(find(buildOptions(base), "Worktrees").description).toBe("unverified since 2026-01")
    expect(find(buildOptions(base), "Worktrees").footer).toBe("2026-01-20")
  })

  test("advertises path auto-loading and size on topic files", () => {
    const o = find(buildOptions(base), "solver-perf.md")
    expect(o.description).toBe("auto-loads for src/solver/**")
    expect(o.footer).toBe("3.3KB")
  })

  test("truncates long titles to the given width", () => {
    const long = { text: "x".repeat(300), date: "2026-07-01", negative: false }
    const o = find(buildOptions({ ...base, projectEntries: [long], width: 40 }), "xxx")
    expect(o.title.length).toBeLessThanOrEqual(40)
    expect(o.title).toEndWith("…")
  })

  test("leaves a title that exactly fits untouched", () => {
    const exact = { text: "y".repeat(38), date: "2026-07-01", negative: false } // "· " + 38 = 40
    const o = find(buildOptions({ ...base, projectEntries: [exact], width: 40 }), "yyy")
    expect(o.title).not.toContain("…")
    expect(o.title).toHaveLength(40)
  })

  test("aligns descriptions without letting long entries drag the column out", () => {
    const o = buildOptions(base)
    const described = o.filter((x) => x.description)
    const widths = new Set(described.map((x) => x.title.length))
    expect(widths.size).toBe(1) // one common column
    expect([...widths][0]).toBeLessThanOrEqual(30) // capped at 28 + a 2-space gutter
    // rows with no description are never padded
    expect(find(o, "bun vitest run").title).not.toEndWith(" ")
  })

  test("always appends the utility rows", () => {
    const kinds = buildOptions(base).map((o) => o.value.kind)
    expect(kinds).toContain("history")
    expect(kinds).toContain("version")
    expect(kinds).toContain("path")
  })

  test("shows a short, actionable row when memory is empty", () => {
    const o = buildOptions({ projectName: "empty", now })
    expect(o[0].title.trim()).toBe("No memory recorded yet")
    expect(o[0].category).toBe("Getting started")
    // the defect: its title was exactly the longest, so it collided with its own description
    expect(o[0].title).toEndWith("  ")
  })

  test("the empty-state row explains itself without unmarked placeholders", () => {
    const { description } = buildOptions({ projectName: "empty", now })[0]
    expect(description).toBe("Fills automatically, or type # to add one yourself")
    expect(description).not.toContain("#your") // read as a literal token and meant nothing
    expect(description.length).toBeLessThan(60) // renders inline, must not truncate mid-word
  })

  test("the empty-state row is not a dead click", () => {
    const o = buildOptions({ projectName: "empty", now })
    expect(o[0].value.kind).toBe("help")
    expect(o.map((x) => x.value.kind)).not.toContain("noop")
  })

  // DialogSelect highlighted every row sharing a structurally identical value,
  // so the empty row and the How memory works row lit up together.
  test("no two options share a value, on an empty store", () => {
    const values = buildOptions({ projectName: "empty", now }).map((o) => JSON.stringify(o.value))
    expect(new Set(values).size).toBe(values.length)
  })

  test("no two options share a value, on a populated store", () => {
    const values = buildOptions(base).map((o) => JSON.stringify(o.value))
    expect(new Set(values).size).toBe(values.length)
  })

  test("duplicate entries still produce distinct values", () => {
    const dupe = { text: "Exactly the same fact.", date: "2026-07-01", negative: false }
    const o = buildOptions({ ...base, projectEntries: [dupe, { ...dupe }], topics: [] })
    const values = o.map((x) => JSON.stringify(x.value))
    expect(new Set(values).size).toBe(values.length)
    // and both are still reachable as their own entries
    expect(o.filter((x) => x.value.kind === "entry")).toHaveLength(4)
  })

  test("both help rows still route to help", () => {
    const kinds = buildOptions({ projectName: "empty", now })
      .filter((o) => o.value.kind === "help")
      .map((o) => o.title.trim())
    expect(kinds).toEqual(["No memory recorded yet", "How memory works"])
  })

  test("help stays reachable once memory is no longer empty", () => {
    expect(buildOptions(base).map((o) => o.value.kind)).toContain("help")
    expect(find(buildOptions(base), "How memory works")).toBeDefined()
  })

  test("every option has the shape DialogSelect requires and nothing more", () => {
    const allowed = new Set(["title", "value", "description", "footer", "category", "disabled", "onSelect"])
    for (const o of buildOptions(base)) {
      expect(typeof o.title).toBe("string")
      expect(o.title.trim().length).toBeGreaterThan(0)
      expect(typeof o.category).toBe("string")
      expect(o.value).toBeDefined()
      for (const k of Object.keys(o)) expect(allowed).toContain(k)
    }
  })

  test("tolerates being called with no arguments", () => {
    expect(buildOptions().length).toBeGreaterThan(0)
  })
})

describe("HELP", () => {
  test("documents all three capture scopes with a concrete example of each", () => {
    expect(HELP).toContain("start a message with #")
    expect(HELP).toContain("#the deploy pipeline needs DOCKER_BUILDKIT=1")
    expect(HELP).toContain("#global Forgejo has no API for resolving a review thread")
    expect(HELP).toContain("#me I prefer surgical diffs over refactors")
    expect(HELP).toContain("#me saves a fact about")
  })
  test("says memory is automatic before it says anything else", () => {
    expect(HELP.split("\n")[0]).toContain("Memory fills itself")
  })
  test("covers path-scoped topic files and staleness", () => {
    expect(HELP).toContain("cost nothing until they are relevant")
    expect(HELP).toContain("marked unverified")
  })
  test("every line fits the dialog without reflowing", () => {
    for (const line of HELP.split("\n")) expect(line.length).toBeLessThanOrEqual(76)
  })
})

describe("menuTitle", () => {
  test("counts entries across all three scopes", () => {
    expect(menuTitle({ userEntries: [{}], globalEntries: [{}], projectEntries: [{}, {}], approxTokens: 424 })).toBe(
      "Memory   4 entries  ·  ≈424 tokens of context",
    )
  })
  test("says 0 entries rather than implying stored bytes", () => {
    const t = menuTitle({ approxTokens: 321 })
    expect(t).toBe("Memory   0 entries  ·  ≈321 tokens of context")
    expect(t).not.toContain("KB") // the bug: "1.3KB" read as "you have 1.3KB of memories"
  })
  test("uses singular forms", () => {
    expect(menuTitle({ globalEntries: [{}], topics: [{}], approxTokens: 5 })).toContain("1 entry  ·  1 topic")
  })
  test("hides the topic count when there are none", () => {
    expect(menuTitle({ approxTokens: 1 })).not.toContain("topic")
  })
  test("tolerates no arguments", () => {
    expect(menuTitle()).toStartWith("Memory")
  })
})

describe("costBreakdown", () => {
  const now = new Date("2026-07-27T00:00:00Z")
  const populated = {
    userEntries: [{ text: "Prefers surgical diffs.", date: "2026-07-01" }],
    globalEntries: [{ text: "Forgejo cannot resolve review threads.", date: "2026-07-01" }],
    projectEntries: [
      { text: "Test with `bun vitest run`.", date: "2026-07-02" },
      { text: "Memoizing gave no gain.", date: "2026-07-03", negative: true },
    ],
    topics: [{ scope: "project", file: "solver-perf.md", bytes: 3400, description: "Belt profiling", paths: ["src/solver/**"] }],
    projectName: "endfield-calc",
    now,
  }

  test("the parts add up to the real injected total", () => {
    for (const shape of [{ projectName: "empty", now }, populated]) {
      const b = costBreakdown(shape)
      expect(b.protocol + b.user + b.global + b.project + b.topics + b.overhead).toBe(b.total)
    }
  })

  test("total matches what renderBlock actually injects", () => {
    expect(costBreakdown(populated).total).toBe(renderBlock(populated).approxTokens)
  })

  test("an empty store is almost entirely protocol", () => {
    const b = costBreakdown({ projectName: "empty", now })
    expect(b.user).toBe(0)
    expect(b.global).toBe(0)
    expect(b.project).toBe(0)
    expect(b.topics).toBe(0)
    expect(b.protocol / b.total).toBeGreaterThan(0.9) // this is the answer to "what are those 1.3KB?"
  })

  test("entries are cheap relative to the fixed floor", () => {
    const floor = costBreakdown({ projectName: "endfield-calc", now }).total
    expect(costBreakdown(populated).total - floor).toBeLessThan(floor / 2)
  })

  test("never reports a negative part", () => {
    const b = costBreakdown(populated)
    for (const v of Object.values(b)) expect(v).toBeGreaterThanOrEqual(0)
  })
})

describe("formatCost", () => {
  const now = new Date("2026-07-27T00:00:00Z")
  test("names every part and totals them", () => {
    const shape = { projectName: "endfield-calc", now }
    const out = formatCost(costBreakdown(shape), "endfield-calc", { user: 0, global: 0, project: 0, topics: 0 })
    expect(out).toContain("protocol")
    expect(out).toContain("always injected")
    expect(out).toContain("about you")
    expect(out).toContain("across projects")
    expect(out).toContain("endfield-calc")
    expect(out).toContain("total")
    expect(out).toContain("0 entries")
    expect(out).toContain("cost nothing until you read")
  })
  test("uses singular counts", () => {
    const out = formatCost(costBreakdown({ now }), "p", { user: 1, global: 1, project: 0, topics: 1 })
    expect(out).toContain("1 entry")
    expect(out).toContain("1 file")
  })
  test("truncates an overlong project name rather than breaking the column", () => {
    const out = formatCost(costBreakdown({ now }), "a".repeat(40), {})
    expect(out.split("\n").every((l) => l.length < 90)).toBe(true)
  })
})

describe("formatProvenance", () => {
  const now = new Date("2026-07-27T00:00:00Z")
  const entry = { text: "Test: `bun vitest run`.", negative: false, date: "2026-07-02", session: "ses_abc", agent: "build" }
  // Normalised shape. Callers map to it from the SDK (Session.time.created) or
  // from SQLite (session.time_created); the formatter knows about neither.
  const session = { title: "Set up CI", created: 1785189721601, directory: "/home/luigi/projects/x" }

  test("renders the full trail when the session resolves", () => {
    const out = formatProvenance(entry, session, now)
    expect(out).toContain("Test: `bun vitest run`.")
    expect(out).toContain("learned    2026-07-02")
    expect(out).toContain("by         build")
    expect(out).toContain("Set up CI")
    expect(out).toContain("on         2026-07-27") // the gap: nothing asserted the date rendered
    expect(out).toContain("/home/luigi/projects/x")
    expect(out).toContain("opencode --session ses_abc")
  })

  test("omits the date rather than printing Invalid Date if it is missing", () => {
    const out = formatProvenance(entry, { title: "Set up CI" }, now)
    expect(out).toContain("Set up CI")
    expect(out).not.toContain("Invalid Date")
    expect(out).not.toContain("on         ")
  })

  test("explains a session that no longer exists", () => {
    expect(formatProvenance(entry, null, now)).toContain("no longer in the database")
  })

  test("explains a hand-written entry with no session", () => {
    const out = formatProvenance({ ...entry, session: null }, null, now)
    expect(out).toContain("No source session recorded")
    expect(out).not.toContain("opencode --session")
  })

  test("notes staleness", () => {
    expect(formatProvenance({ ...entry, date: "2026-01-01" }, session, now)).toContain("unverified since then")
  })

  test("but never for a user entry", () => {
    const out = formatProvenance({ ...entry, date: "2020-01-01" }, session, now, "user")
    expect(out).toContain("learned    2020-01-01")
    expect(out).not.toContain("unverified")
  })

  test("marks negative entries", () => {
    expect(formatProvenance({ ...entry, negative: true }, session, now)).toStartWith("✗ ")
  })
})

test("estimateTokens is proportional to bytes", () => {
  expect(estimateTokens("abcd")).toBe(1)
  expect(estimateTokens("")).toBe(0)
})

describe("activity", () => {
  // Git's log in ACTIVITY_FORMAT: a commit's hash, author date and subject, then its lines.
  const commit = (hash, iso, subject, lines) => `\x1e${hash}\x1f${iso}\x1f${subject}\n${lines.join("\n")}\n`
  const entry = (text, extra = {}) => formatEntry({ text, date: "2026-12-01", session: "ses_a", agent: "build", ...extra })
  const diff = (file, removed, added) => [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -2 +2 @@",
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ]

  test("reads a reworded fact as one change, and a moved or re-stamped one as no news", () => {
    const log = commit("c1", "2026-12-21T10:00:00Z", "memory: global/MEMORY.md, user/MEMORY.md", [
      ...diff(
        "global/MEMORY.md",
        [entry("The forge runs Forgejo 15 on the hub host."), entry("Prefers tabs over spaces."), entry("Uses bun for tests.")],
        [entry("The forge runs Forgejo 16 on the hub host."), entry("Uses bun for tests.", { date: "2026-12-21" }), entry("A new rule about releases.")],
      ),
      ...diff("user/MEMORY.md", [], [entry("Prefers tabs over spaces.")]),
    ])
    const items = parseActivity(log, "")
    expect(items.map((i) => [i.kind, i.scope, i.text])).toEqual([
      ["changed", "global", "The forge runs Forgejo 16 on the hub host."],
      ["learned", "global", "A new rule about releases."],
    ])
    expect(items[0]).toMatchObject({ previous: "The forge runs Forgejo 15 on the hub host.", agent: "build", session: "ses_a", commit: "c1", dream: null })
  })

  test("keeps a dream's title, and counts topic files by the file", () => {
    const entries = commit("d1", "2026-12-21T10:00:00Z", "dream: tidy the forge notes", diff("global/MEMORY.md", [entry("Old forge fact.")], []))
    const topics = commit("d1", "2026-12-21T10:00:00Z", "dream: tidy the forge notes", [
      "M\tglobal/MEMORY.md",
      "A\tglobal/forge.md",
      "M\tprojects/app-1/solver.md",
      "D\tuser/old.md",
    ])
    const items = parseActivity(entries, topics)
    expect(items.every((i) => i.dream === "tidy the forge notes")).toBe(true)
    expect(items.filter((i) => i.topic).map((i) => [i.kind, i.scope, i.topic])).toEqual([
      ["learned", "global", "forge.md"],
      ["changed", "project", "solver.md"],
      ["removed", "user", "old.md"],
    ])
    expect(items.find((i) => !i.topic)).toMatchObject({ kind: "removed", text: "Old forge fact.", agent: null, session: null })
  })

  test("sums a day up as it ended", () => {
    const at = (h) => new Date(2026, 11, 21, h).getTime()
    const fact = (h, kind, text, extra = {}) => ({ at: at(h), commit: `c${h}`, kind, scope: "global", text, negative: false, agent: "build", session: "ses_a", dream: null, ...extra })
    const topic = (h, kind, file) => ({ at: at(h), commit: `c${h}`, kind, scope: "global", topic: file, dream: null })
    const [day] = dailyActivity([
      fact(9, "learned", "Draft wording."),
      fact(10, "changed", "Final wording.", { previous: "Draft wording." }),
      fact(9, "learned", "Said and taken back."),
      fact(11, "removed", "Said and taken back."),
      fact(9, "changed", "Second wording.", { previous: "First wording." }),
      fact(12, "removed", "Second wording."),
      fact(9, "removed", "Moved to another index."),
      fact(13, "learned", "Moved to another index."),
      topic(9, "changed", "a.md"),
      topic(10, "changed", "a.md"),
      topic(9, "learned", "b.md"),
      topic(11, "changed", "b.md"),
      topic(9, "learned", "c.md"),
      topic(12, "removed", "c.md"),
    ])
    expect(day.day).toBe("2026-12-21")
    expect(day.items.map((i) => [i.kind, i.text ?? i.topic])).toEqual([
      ["removed", "First wording."],
      ["learned", "b.md"],
      ["learned", "Final wording."],
      ["changed", "a.md"],
    ])
    const reworded = day.items.find((i) => i.text === "Final wording.")
    expect(reworded.commit).toBe("c10")
    expect(reworded.previous).toBeUndefined()
    expect(day).toMatchObject({ learned: 2, changed: 1, removed: 1 })
  })

  test("lists days newest first, leaving out a day that came to nothing", () => {
    const fact = (at, kind, text) => ({ at, commit: String(at), kind, scope: "user", text, negative: false, dream: null })
    const days = dailyActivity([
      fact(new Date(2026, 11, 19, 9).getTime(), "learned", "A."),
      fact(new Date(2026, 11, 20, 9).getTime(), "learned", "B."),
      fact(new Date(2026, 11, 20, 10).getTime(), "removed", "B."),
      fact(new Date(2026, 11, 21, 9).getTime(), "learned", "C."),
    ])
    expect(days.map((d) => d.day)).toEqual(["2026-12-21", "2026-12-19"])
  })

  test("starts the grid on the Monday that makes the current week its last", () => {
    expect(activitySince(new Date(2026, 11, 23), 26)).toBe("2026-06-29")
    expect(activitySince(new Date(2026, 11, 27), 26)).toBe("2026-06-29")
    expect(activitySince(new Date(2026, 11, 21), 1)).toBe("2026-12-21")
  })
})

describe("usage", () => {
  test("the store's .gitignore gains only what it lacks", () => {
    expect(withStoreIgnores(null)).toBe("*.tmp-*\n.dream/\n.usage/\n")
    expect(withStoreIgnores("*.tmp-*\n.dream/")).toBe("*.tmp-*\n.dream/\n.usage/\n")
    expect(withStoreIgnores("node_modules/\n*.tmp-*\n.dream/\n.usage/\n")).toBeNull()
  })

  test("a window of days reads the month files it spans", () => {
    expect(usageFiles(new Date(2026, 10, 21).getTime(), new Date(2026, 11, 21).getTime())).toEqual(["2026-11.jsonl", "2026-12.jsonl"])
    expect(usageFiles(new Date(2026, 11, 1).getTime(), new Date(2026, 11, 21).getTime())).toEqual(["2026-12.jsonl"])
  })

  test("reads the log's lines, skipping any it cannot", () => {
    const text = '{"at":1,"how":"loaded","path":"global/a.md"}\nnot json\n{"at":2,"how":"other","path":"x"}\n\n{"at":3,"how":"read","path":"user/b.md"}\n'
    expect(parseUsage(text)).toEqual([
      { at: 1, how: "loaded", path: "global/a.md" },
      { at: 3, how: "read", path: "user/b.md" },
    ])
  })

  test("counts each topic's uses in the window, most used first, leaving out the unused", () => {
    const topics = [
      { scope: "global", file: "a.md", path: "global/a.md" },
      { scope: "project", file: "b.md", path: "projects/app-1/b.md" },
      { scope: "user", file: "c.md", path: "user/c.md" },
    ]
    const uses = [
      { at: 5, how: "loaded", path: "global/a.md" },
      { at: 6, how: "loaded", path: "projects/app-1/b.md" },
      { at: 7, how: "read", path: "projects/app-1/b.md" },
      { at: 1, how: "read", path: "user/c.md" },
      { at: 8, how: "read", path: "projects/app-2/b.md" },
    ]
    expect(usageCounts(uses, topics, 5, 10)).toEqual([
      { scope: "project", file: "b.md", loaded: 1, read: 1 },
      { scope: "global", file: "a.md", loaded: 1, read: 0 },
    ])
  })

  test("finds the topics a read carried, and not code that writes a reminder", () => {
    const two = [
      renderPathScoped({ scope: "global", file: "a.md", paths: ["src/**"], body: "A" }),
      renderPathScoped({ scope: "project", file: "b.md", paths: ["**/*.ts", "docs/x (draft).md"], body: "B" }),
    ].join("\n")
    expect(injectedTopics(`1: file contents\n${two}`)).toEqual([
      { scope: "global", file: "a.md" },
      { scope: "project", file: "b.md" },
    ])
    expect(injectedTopics("return `<system-reminder>\\nMemory for ${paths} (${scope}/${file}):\\n`")).toEqual([])
  })
})
