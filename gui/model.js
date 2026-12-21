// The memory window's pure logic: the list as drawn, search, selection and what
// to ask the server for. No host services, so bun can test it (test/gui.test.js).
// The rows themselves come from the server: core.browseRows, through the
// marginalia RPC in src/plugin.js.

const model = {}

function haystack(row) {
  if (row.kind === "entry") return row.entry.text
  if (row.kind === "topic") return `${row.topic.scope}/${row.topic.file} ${row.topic.description} ${row.topic.paths.join(" ")}`
  return `${row.title} ${row.description}`
}

// A letter in any script, or a digit.
function wordChar(c) {
  return (c >= "0" && c <= "9") || c.toLowerCase() !== c.toUpperCase()
}

// `text` has a word that starts with `word`: "trap" finds "traps" and
// "api" finds "/api/v1", but "edge" does not find "knowledge".
function startsWord(text, word) {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
    if (at === 0 || !wordChar(text[at - 1])) return true
  }
  return false
}

// The overview's row, first in the list until a search or filter narrows it.
model.HOME = { key: "home", kind: "home", title: "Overview" }

model.words = function (query) {
  return String(query || "").toLowerCase().split(/\s+/).filter(Boolean)
}

// The list as drawn: each group's heading before its first row. A row is
// listed when every word of the query starts one of its words, in any order
// and case. Any length counts, so the list narrows as a word is typed.
// `only`, a set of row keys, narrows it to those. `found` is what the server
// found inside topic files for the query: those not listed already go last,
// under a heading of their own, so that rows arriving late move nothing.
model.items = function (rows, query, { found = [], only = null } = {}) {
  const words = model.words(query)
  const items = []
  if (!words.length && !only) items.push({ type: "row", key: model.HOME.key, row: model.HOME })
  let group = null
  for (const row of rows) {
    if (only && !only.has(row.key)) continue
    const text = haystack(row).toLowerCase()
    if (!words.every((w) => startsWord(text, w))) continue
    if (row.group !== group) {
      group = row.group
      items.push({ type: "heading", key: `group/${group}`, title: group })
    }
    items.push({ type: "row", key: row.key, row })
  }
  if (!words.length) return items
  const listed = new Set(items.map((item) => item.key))
  const inside = []
  for (const hit of found) {
    const topic = rows.find((row) => row.key === `topic/${hit.scope}/${hit.file}`)
    if (!topic || listed.has(topic.key) || (only && !only.has(topic.key))) continue
    const key = `found/${hit.scope}/${hit.file}`
    inside.push({ type: "row", key, row: { key, kind: "found", topic: topic.topic, line: hit.line } })
  }
  if (inside.length) items.push({ type: "heading", key: "group/found", title: "Inside topic files" }, ...inside)
  return items
}

model.indexOf = function (items, key) {
  return items.findIndex((item) => item.type === "row" && item.key === key)
}

// The selection kept when the list changes: the same row while it is listed,
// else the first row, else none.
model.keep = function (items, key) {
  if (key != null && model.indexOf(items, key) >= 0) return key
  const first = items.find((item) => item.type === "row")
  return first ? first.key : null
}

// The row `step` rows away from the selected one, stopping at either end.
model.move = function (items, key, step) {
  const rows = items.filter((item) => item.type === "row")
  if (!rows.length) return null
  const at = rows.findIndex((item) => item.key === key)
  if (at < 0) return rows[0].key
  return rows[Math.max(0, Math.min(rows.length - 1, at + step))].key
}

// What the server's detail call needs to answer for a row, or null when the
// row holds all there is: an entry with no conversation recorded, or the
// overview, which has a call of its own.
model.detailInput = function (row) {
  if (row.kind === "home") return null
  if (row.kind === "entry") return row.entry.session ? { kind: "entry", session: row.entry.session } : null
  if (row.kind === "topic" || row.kind === "found") return { kind: "topic", scope: row.topic.scope, file: row.topic.file }
  return { kind: row.kind }
}

// The keys of the topic rows no agent used in the usage window.
model.unused = function (rows, usage) {
  const used = new Set(usage.topics.map((t) => `topic/${t.scope}/${t.file}`))
  return new Set(rows.filter((row) => row.kind === "topic" && !used.has(row.key)).map((row) => row.key))
}

// ------------------------------------------------------------------ activity

const DAY = 86_400_000

// Noon UTC on a YYYY-MM-DD day: the same calendar day in any time zone the
// window may draw it in.
model.dayMs = function (day) {
  const [y, m, d] = day.split("-").map(Number)
  return Date.UTC(y, m - 1, d, 12)
}

// How many days `day` is from `today`, negative before it.
model.dayOffset = function (day, today) {
  return Math.round((model.dayMs(day) - model.dayMs(today)) / DAY)
}

const total = (d) => d.learned + d.changed + d.removed

// The activity grid, a column a week from `since`, Monday at the top, row by
// row as a grid lays its cells out. A day's shade goes from 0 for nothing to
// 4, by which quarter of the busy days it falls in: a day a dream rewrote
// much would otherwise wash every other day out.
model.grid = function (activity) {
  const byDay = new Map(activity.days.map((d) => [d.day, d]))
  const busy = activity.days.map(total).filter(Boolean).sort((a, b) => a - b)
  const quarter = (q) => busy[Math.floor(q * (busy.length - 1))]
  const cuts = [quarter(0.25), quarter(0.5), quarter(0.75)]
  const start = model.dayMs(activity.since)
  const end = model.dayMs(activity.today)
  const weeks = Math.floor((end - start) / DAY / 7) + 1
  const cells = []
  for (let weekday = 0; weekday < 7; weekday++)
    for (let week = 0; week < weeks; week++) {
      const at = start + (week * 7 + weekday) * DAY
      const day = new Date(at).toISOString().slice(0, 10)
      if (at > end) {
        cells.push({ day, later: true })
        continue
      }
      const d = byDay.get(day) || { learned: 0, changed: 0, removed: 0 }
      const n = total(d)
      cells.push({ day, learned: d.learned, changed: d.changed, removed: d.removed, level: n ? 1 + cuts.filter((c) => n > c).length : 0 })
    }
  return { weeks, cells }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

// The grid's month labels: a month to a run of the columns whose Monday falls
// in it.
model.months = function (activity, weeks) {
  const start = model.dayMs(activity.since)
  const runs = []
  for (let week = 0; week < weeks; week++) {
    const month = new Date(start + week * 7 * DAY).getUTCMonth()
    const last = runs[runs.length - 1]
    if (last && last.month === month) last.weeks++
    else runs.push({ month, weeks: 1 })
  }
  return runs.map((r) => ({ label: MONTHS[r.month], weeks: r.weeks }))
}

// What a change did to a fact's wording: the words it replaced, between the
// ones it kept, or with none replaced, the words it added.
model.wording = function (previous, text) {
  const was = String(previous).split(/\s+/).filter(Boolean)
  const now = String(text).split(/\s+/).filter(Boolean)
  let head = 0
  while (head < was.length && head < now.length && was[head] === now[head]) head++
  if (head === was.length && head === now.length) return ""
  let tail = 0
  while (tail < was.length - head && tail < now.length - head && was[was.length - 1 - tail] === now[now.length - 1 - tail]) tail++
  const clip = (words, from, to) => `${from ? "…" : ""}${words.slice(from, to).join(" ")}${to < words.length ? "…" : ""}`
  if (head + tail < was.length) return `Was: ${clip(was, head, was.length - tail)}`
  return `Added: ${clip(now, head, now.length - tail)}`
}

// "5 new · 2 changed", leaving out what is none.
model.tally = function (d) {
  const parts = []
  if (d.learned) parts.push(`${d.learned} new`)
  if (d.changed) parts.push(`${d.changed} changed`)
  if (d.removed) parts.push(`${d.removed} removed`)
  return parts.join(" · ")
}

const factId = (scope, negative, text) => `${scope}\n${negative ? "✗" : ""}${text}`

// A day of the feed: its own facts and topic files, and what each dream did
// as one group. A change to something still in memory carries the key of its
// row, which a removal never does.
model.feed = function (day, rows) {
  const keys = new Map()
  for (const row of rows) {
    if (row.kind === "entry") keys.set(factId(row.scope, row.entry.negative, row.entry.text), row.key)
    if (row.kind === "topic") keys.set(`${row.topic.scope}\n${row.topic.file}`, row.key)
  }
  const own = []
  const dreams = new Map()
  for (const it of day.items) {
    const id = it.topic ? `${it.scope}\n${it.topic}` : factId(it.scope, it.negative, it.text)
    const item = { ...it, key: it.kind === "removed" ? null : keys.get(id) || null }
    if (!it.dream) own.push(item)
    else {
      if (!dreams.has(it.commit)) dreams.set(it.commit, { commit: it.commit, title: it.dream, items: [] })
      dreams.get(it.commit).items.push(item)
    }
  }
  const count = (items) => ({
    learned: items.filter((i) => i.kind === "learned").length,
    changed: items.filter((i) => i.kind === "changed").length,
    removed: items.filter((i) => i.kind === "removed").length,
  })
  return {
    facts: own.filter((i) => !i.topic),
    topics: own.filter((i) => i.topic),
    dreams: [...dreams.values()].map((d) => ({ ...d, ...count(d.items) })),
  }
}

model.size = function (bytes) {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`
}

// Markdown that shows `text` exactly as written: every ASCII punctuation mark
// as a numeric character reference, which markdown never reads as syntax. Not
// backslash escapes: the app's markdown reads \( and \[ as the start of math.
model.literal = function (text) {
  return String(text).replace(/[!-/:-@[-`{-~]/g, (mark) => `&#${mark.charCodeAt(0)};`)
}

// A fenced code block holding `text`, its fence longer than any backtick run
// inside.
model.codeBlock = function (text) {
  const longest = Math.max(0, ...(String(text).match(/`+/g) || []).map((run) => run.length))
  const fence = "`".repeat(Math.max(3, longest + 1))
  return `${fence}\n${text}\n${fence}`
}

model.updateCommand = function (name, version) {
  return `opencode plugin add ${name}@${version}`
}

module.exports = model
