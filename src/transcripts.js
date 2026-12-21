// Read-only access to opencode's session database, shared by `marginalia why`,
// `marginalia dream` and the plugin's usage log. Nothing here writes to it.
//
// opencode 2 keeps sessions in `session_v2` and `session_message` (one JSON row
// per message: user, assistant, synthetic, compaction, ...). Since 2.4 it writes
// each part of an assistant message (text, tool call, reasoning) as a row of
// its own in `session_part` and leaves the message row an empty envelope; rows
// written before that hold their parts inline, and a message can have both. It
// reads as its part rows in order, then what it holds inline, which is how
// opencode reads it (SessionHistory.withParts, read at 2.5.1). Sessions recorded
// by opencode 1 are in the legacy `session` / `message` / `part` tables, and
// not all of them were converted, so a lookup by id tries v2 first and falls
// back to v1. Listing sessions and rendering transcripts, which is all a dream
// does, read opencode 2's tables only.
//
// Runs under either Bun or Node: bun:sqlite and node:sqlite are mutually
// exclusive built-ins, so the driver is selected at runtime.
import os from "node:os"
import path from "node:path"
import { DREAM_AGENT, injectedTopics } from "./core.js"

// Where opencode keeps it: OPENCODE_DB, relative to opencode's data folder
// unless absolute. Read when used: the plugin's tests set it after other test
// files have loaded this module.
export const dbPath = () =>
  path.resolve(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local/share"), "opencode", process.env.OPENCODE_DB || "opencode.db")

// Both drivers expose prepare() -> { get(...p), all(...p) }; only construction
// and the readonly option name differ.
export async function openDb(file = dbPath()) {
  try {
    if (typeof Bun !== "undefined") {
      const { Database } = await import("bun:sqlite")
      return new Database(file, { readonly: true })
    }
    const { DatabaseSync } = await import("node:sqlite")
    return new DatabaseSync(file, { readOnly: true })
  } catch {
    return null
  }
}

const hasTable = (db, name) => {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
  } catch {
    return false
  }
}

const json = (s) => {
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

/**
 * @param {any} db
 * @param {string} id
 * @returns {{ id: string, title: string, directory: string, created: number, agent?: string, parent?: string } | null}
 */
export function sessionInfo(db, id) {
  if (hasTable(db, "session_v2")) {
    const s = db.prepare("SELECT id, title, directory, time_created, agent, parent_id FROM session_v2 WHERE id = ?").get(id)
    if (s) return { id: s.id, title: s.title, directory: s.directory, created: s.time_created, agent: s.agent, parent: s.parent_id }
  }
  if (hasTable(db, "session")) {
    const s = db.prepare("SELECT id, title, directory, time_created, parent_id FROM session WHERE id = ?").get(id)
    if (s) return { id: s.id, title: s.title, directory: s.directory, created: s.time_created, parent: s.parent_id }
  }
  return null
}

// What the user typed, not the expanded prompt: v2 keeps both, and the expanded
// form carries pasted attachments.
const userText = (data) => data?.metadata?.displayText ?? data?.text ?? ""

export function firstUserText(db, id) {
  if (hasTable(db, "session_message")) {
    const row = db
      .prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq LIMIT 1")
      .get(id)
    if (row) return userText(json(row.data))
  }
  if (hasTable(db, "message")) {
    const msg = db
      .prepare("SELECT id FROM message WHERE session_id = ? AND json_extract(data,'$.role') = 'user' ORDER BY time_created LIMIT 1")
      .get(id)
    if (msg) {
      const parts = db.prepare("SELECT data FROM part WHERE message_id = ? LIMIT 8").all(msg.id)
      return parts.map((r) => json(r.data)).find((d) => d?.type === "text" && d.text)?.text ?? ""
    }
  }
  return ""
}

// ------------------------------------------------------------------ sessions

// Whether this database has the tables opencode 2 records sessions in.
export const hasSessions = (db) => hasTable(db, "session_v2") && hasTable(db, "session_message")

// When the oldest session opencode 2 knows of was created (ms), or null.
export function oldestSession(db) {
  if (!hasTable(db, "session_v2")) return null
  return db.prepare("SELECT min(time_created) AS t FROM session_v2").get()?.t ?? null
}

// Which of these sessions have messages a transcript can be made from. One
// that opencode 1 recorded and nothing converted has none, like one deleted.
export function readableSessions(db, ids) {
  if (!hasTable(db, "session_message")) return new Set()
  const has = db.prepare("SELECT 1 FROM session_message WHERE session_id = ? LIMIT 1")
  return new Set(ids.filter((id) => has.get(id)))
}

/**
 * Every session touched since `since` (ms), newest first, with what a dream
 * needs to decide which to read: how much the user said and what memory was
 * written.
 * @param {any} db
 * @param {number} since
 * @param {{ exclude?: (s: any) => boolean }} [options]
 */
export function recentSessions(db, since, { exclude = () => false } = {}) {
  if (!hasTable(db, "session_v2")) return []
  const rows = db
    .prepare(
      `SELECT s.id, s.title, s.directory, s.agent, s.parent_id, s.time_created, s.time_updated,
              (SELECT count(*) FROM session_message m WHERE m.session_id = s.id AND m.type = 'user') AS users
         FROM session_v2 s
        WHERE s.time_updated >= ?
        ORDER BY s.time_updated DESC`,
    )
    .all(since)
  return rows
    .map((s) => ({
      id: s.id,
      title: s.title ?? "",
      directory: s.directory,
      agent: s.agent ?? null,
      parent: s.parent_id ?? null,
      created: s.time_created,
      updated: s.time_updated,
      users: s.users,
    }))
    .filter((s) => !exclude(s))
}

// Every memory tool call since `since` (ms), across all sessions, oldest first.
// One scan of the message table, narrowed by its time index, and one of the
// part rows; on a large database this is the slow part of a dream, and a first
// dream, whose window is everything, waits most of a minute for it on ten
// gigabytes.
export function memoryCalls(db, since) {
  if (!hasTable(db, "session_message")) return []
  const rows = db
    .prepare(
      `SELECT m.session_id AS session, m.time_created AS at, s.directory AS directory, j.value AS part
         FROM session_message m JOIN session_v2 s ON s.id = m.session_id, json_each(json_extract(m.data, '$.content')) j
        WHERE m.time_created >= ? AND m.type = 'assistant'
          AND m.data LIKE '%"name":"memory\\_%' ESCAPE '\\'
          AND json_extract(j.value, '$.type') = 'tool'
          AND json_extract(j.value, '$.name') LIKE 'memory\\_%' ESCAPE '\\'`,
    )
    .all(since)
  if (hasTable(db, "session_part"))
    rows.push(
      ...db
        .prepare(
          `SELECT p.session_id AS session, p.time_created AS at, s.directory AS directory, p.data AS part
             FROM session_part p JOIN session_v2 s ON s.id = p.session_id
            WHERE p.time_created >= ? AND p.type = 'tool'
              AND p.data LIKE '%"name":"memory\\_%' ESCAPE '\\'
              AND json_extract(p.data, '$.name') LIKE 'memory\\_%' ESCAPE '\\'`,
        )
        .all(since),
    )
  rows.sort((a, b) => a.at - b.at)
  return rows.map((r) => {
    const part = json(r.part) ?? {}
    return {
      session: r.session,
      at: r.at,
      directory: r.directory,
      name: part.name,
      input: part.state?.input ?? {},
      output: contentText(part.state?.content),
      ok: part.state?.status === "completed",
    }
  })
}

// Every directory a session has run in, old and new.
export function knownDirectories(db) {
  const dirs = new Set()
  for (const table of ["session_v2", "session"])
    if (hasTable(db, table)) for (const r of db.prepare(`SELECT DISTINCT directory FROM ${table}`).all()) dirs.add(r.directory)
  return [...dirs].filter(Boolean)
}

// Reads that had a path-scoped topic attached, since `since` (ms), as
// "<scope>/<file>" -> count.
export function topicInjections(db, since) {
  if (!hasTable(db, "session_message")) return new Map()
  const rows = db
    .prepare(
      `SELECT m.data AS data FROM session_message m
        WHERE m.time_created >= ? AND m.type = 'assistant' AND m.data LIKE '%Memory for %'`,
    )
    .all(since)
  if (hasTable(db, "session_part"))
    rows.push(...db.prepare(`SELECT data FROM session_part WHERE time_created >= ? AND type = 'tool' AND data LIKE '%Memory for %'`).all(since))
  const counts = new Map()
  const re = /Memory for [^\n]*? \(((?:user|global|project)\/[^)\s]+\.md)\):/g
  for (const r of rows) for (const m of String(r.data).matchAll(re)) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1)
  return counts
}

// What topicUses needs of a tool call, picked out in SQL: handing a read's
// whole result to JavaScript would parse every file an agent ever read. A
// result is a list of parts, or a string in calls opencode recorded before 2.0.
const USE_COLUMNS = (part) => `json_extract(${part}, '$.name') AS name,
       json_extract(${part}, '$.state.input.scope') AS scope,
       json_extract(${part}, '$.state.input.file') AS file,
       CASE json_type(${part}, '$.state.content')
         WHEN 'array' THEN (SELECT group_concat(json_extract(c.value, '$.text'), char(10)) FROM json_each(${part}, '$.state.content') c
                             WHERE c.type = 'object' AND instr(ifnull(json_extract(c.value, '$.text'), ''), '<system-reminder>') > 0)
         WHEN 'text' THEN json_extract(${part}, '$.state.content')
       END AS text`
const IS_USE = (part) =>
  `json_extract(${part}, '$.name') IN ('read', 'memory_read') AND json_extract(${part}, '$.state.status') = 'completed'`

/**
 * Each time a topic file reached an agent from `since` to before `until` (ms),
 * oldest first: loaded with a file a read named, or read by memory_read. A
 * dream reading files to tidy them is not use, so its sessions are left out. Both
 * the part rows and what older messages hold inline, a slice at a time,
 * awaiting `pause` between slices so that a server reading this goes on
 * answering meanwhile: messages by the day, through their time index, and part
 * rows, which have none, by `slice` rows.
 * @param {any} db
 * @param {number} since
 * @param {number} until
 * @returns {Promise<{ at: number, session: string, how: "loaded" | "read", scope: string, file: string }[]>}
 */
export async function topicUses(db, since, until, { slice = 2000, pause = () => new Promise((r) => setTimeout(r, 0)) } = {}) {
  const rows = []
  if (hasTable(db, "session_message")) {
    const query = db.prepare(
      `SELECT m.session_id AS session, m.time_created AS at, ${USE_COLUMNS("j.value")}
         FROM session_message m, json_each(m.data, '$.content') j
        WHERE m.time_created >= ? AND m.time_created < ? AND m.type = 'assistant'
          AND j.type = 'object' AND ${IS_USE("j.value")}`,
    )
    for (let from = since; from < until; from += 86_400_000) {
      rows.push(...query.all(from, Math.min(from + 86_400_000, until)))
      await pause()
    }
  }
  if (hasTable(db, "session_part")) {
    const query = db.prepare(
      `SELECT session_id AS session, time_created AS at, ${USE_COLUMNS("data")} FROM session_part
        WHERE rowid > ? AND rowid <= ? AND time_created >= ? AND time_created < ? AND type = 'tool' AND ${IS_USE("data")}`,
    )
    const last = db.prepare("SELECT max(rowid) AS n FROM session_part").get()?.n ?? 0
    for (let from = 0; from < last; from += slice) {
      rows.push(...query.all(from, from + slice, since, until))
      await pause()
    }
  }
  const dreams = new Set(hasTable(db, "session_v2") ? db.prepare("SELECT id FROM session_v2 WHERE agent = ?").all(DREAM_AGENT).map((s) => s.id) : [])
  const uses = []
  for (const r of rows) {
    if (dreams.has(r.session)) continue
    const use = (how, scope, file) => uses.push({ at: r.at, session: r.session, how, scope, file })
    if (r.name === "memory_read") {
      if (typeof r.file === "string" && r.file.endsWith(".md") && r.file !== "MEMORY.md") use("read", r.scope, r.file)
    } else for (const t of injectedTopics(r.text)) use("loaded", t.scope, t.file)
  }
  return uses.sort((a, b) => a.at - b.at)
}

// ---------------------------------------------------------------- transcripts

function contentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((p) => (p?.type === "text" ? p.text : p?.type === "file" ? `[file ${p.name ?? p.mime ?? ""}]` : ""))
    .filter(Boolean)
    .join("\n")
}

// Control characters, which tool output carries when a command printed binary
// (the start of a downloaded spreadsheet, say): each run of them becomes one
// U+FFFD. opencode's read tool refuses a whole file with a NUL byte in it as
// binary (read-filesystem.ts, 2.5.1), so one such transcript was never read.
const plain = (s) => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, "\uFFFD")

const clip = (s, n) => {
  const t = String(s ?? "")
  return t.length > n ? `${t.slice(0, n)}… [${t.length - n} more chars]` : t
}

// A session's messages in order, each assistant one with its parts in
// `data.content`: its part rows first, then what it holds inline.
/** @returns {{ id: string, type: string, data: any }[]} */
function messagesOf(db, id) {
  const rows = db.prepare("SELECT id, type, data FROM session_message WHERE session_id = ? ORDER BY seq").all(id)
  const parts = new Map()
  if (hasTable(db, "session_part"))
    for (const p of db.prepare("SELECT message_id, type, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal").all(id)) {
      const part = { ...json(p.data), type: p.type }
      const list = parts.get(p.message_id)
      if (list) list.push(part)
      else parts.set(p.message_id, [part])
    }
  return rows.map((row) => {
    const data = json(row.data) ?? {}
    const own = parts.get(row.id)
    if (row.type !== "assistant" || !own) return { id: row.id, type: row.type, data }
    return { id: row.id, type: row.type, data: { ...data, content: [...own, ...(Array.isArray(data.content) ? data.content : [])] } }
  })
}

/**
 * Every tool call a session made, in order: what a dream's own run did, read
 * back to check it.
 * @returns {{ name: string, input: any, output: string, ok: boolean }[]}
 */
export function toolCalls(db, id) {
  if (!hasTable(db, "session_message")) return []
  return messagesOf(db, id)
    .filter((m) => m.type === "assistant")
    .flatMap((m) => (m.data.content ?? []).filter((p) => p?.type === "tool"))
    .map((p) => ({ name: String(p.name), input: p.state?.input ?? {}, output: contentText(p.state?.content), ok: p.state?.status === "completed" }))
}

// Whether opencode compacted a session: summarised what came before and
// dropped it from what the model sees from then on.
export function compacted(db, id) {
  if (!hasTable(db, "session_message")) return false
  return Boolean(db.prepare("SELECT 1 FROM session_message WHERE session_id = ? AND type = 'compaction' LIMIT 1").get(id))
}

/**
 * One session as plain labelled text: what the user said, what the agent said,
 * and each tool call with its result. Reasoning is left out. Memory tool calls
 * are kept whole, because they are what a dream checks; other tool output is
 * clipped. Over `maxBytes`, other tool results are cut further and then the
 * middle of the session goes, so the beginning and the end survive.
 * @param {any} db
 * @param {string} id
 * @param {{ maxBytes?: number }} [options]
 */
export function renderTranscript(db, id, { maxBytes = 60_000 } = {}) {
  const info = sessionInfo(db, id)
  if (!info || !hasTable(db, "session_message")) return null
  const rows = messagesOf(db, id)

  const render = (toolChars, userChars = 6000) => {
    const blocks = []
    for (const row of rows) {
      const data = row.data
      if (row.type === "user") blocks.push({ keep: true, user: true, text: `USER:\n${clip(userText(data), userChars)}` })
      else if (row.type === "compaction" && data.summary)
        blocks.push({ keep: true, text: `COMPACTION SUMMARY:\n${clip(data.summary, 4000)}` })
      else if (row.type === "synthetic" && !data.metadata?.instruction)
        blocks.push({ keep: false, text: `SYNTHETIC (${data.description ?? data.metadata?.source ?? "note"}):\n${clip(data.text, 1500)}` })
      else if (row.type === "assistant") {
        for (const part of data.content ?? []) {
          if (part.type === "text" && part.text?.trim()) blocks.push({ keep: false, text: `AGENT:\n${clip(part.text, 3000)}` })
          if (part.type !== "tool") continue
          const memory = String(part.name).startsWith("memory_")
          const input = JSON.stringify(part.state?.input ?? {})
          const output = part.state?.status === "completed" ? contentText(part.state?.content) : `ERROR: ${part.state?.error?.message ?? part.state?.status}`
          blocks.push({
            keep: memory,
            text: memory
              ? `TOOL ${part.name} ${input}\n→ ${output}`
              : `TOOL ${part.name} ${clip(input, 400)}\n→ ${toolChars ? clip(output, toolChars) : clip(output.split("\n")[0], 160)}`,
          })
        }
      }
    }
    return blocks.map((b) => ({ ...b, text: plain(b.text) }))
  }

  const head = plain(`SESSION ${info.id}  "${info.title}"\ndirectory: ${info.directory}\nstarted: ${new Date(info.created).toISOString()}${info.agent ? `\nagent: ${info.agent}` : ""}\n`)
  const join = (blocks) => [head, ...blocks.map((b) => b.text)].join("\n\n")
  let blocks = render(1200)
  let text = join(blocks)
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    blocks = render(0)
    text = join(blocks)
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    // Keep the start and the end, and every memory call and user message in
    // between, dropping other blocks from the middle outwards. The first and
    // last few blocks are what the session set out to do and what it ended on.
    const size = (b) => Buffer.byteLength(b.text, "utf8") + 2
    let total = blocks.reduce((n, b) => n + size(b), Buffer.byteLength(head, "utf8"))
    const drop = new Set()
    const mid = Math.floor(blocks.length / 2)
    const ends = 4
    for (let d = 0; d <= mid && total > maxBytes; d++) {
      for (const i of [mid - d, mid + d]) {
        if (i < ends || i >= blocks.length - ends || drop.has(i) || blocks[i].keep || total <= maxBytes) continue
        drop.add(i)
        total -= size(blocks[i])
      }
    }
    const kept = []
    let gap = 0
    blocks.forEach((b, i) => {
      if (drop.has(i)) return void gap++
      if (gap) kept.push({ keep: false, text: `[… ${gap} blocks left out to fit]` })
      gap = 0
      kept.push(b)
    })
    text = join(kept)
  }
  // What is left is user messages and memory calls. Past the budget even so,
  // the session is cut at it: its first part says what it was about.
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    const buf = Buffer.from(text, "utf8").subarray(0, maxBytes - 80)
    text = `${buf.toString("utf8").replace(/\uFFFD$/, "")}\n\n[… the rest of this session is left out to fit]`
  }
  return { info, text, bytes: Buffer.byteLength(text, "utf8") }
}
