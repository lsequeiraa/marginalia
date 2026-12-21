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

// The list as drawn: each group's heading before its first row. A row is
// listed when every word of the query starts one of its words, in any order
// and case. Any length counts, so the list narrows as a word is typed.
model.items = function (rows, query) {
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean)
  const items = []
  let group = null
  for (const row of rows) {
    const text = haystack(row).toLowerCase()
    if (!words.every((w) => startsWord(text, w))) continue
    if (row.group !== group) {
      group = row.group
      items.push({ type: "heading", key: `group/${group}`, title: group })
    }
    items.push({ type: "row", key: row.key, row })
  }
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
// row holds all there is: an entry with no conversation recorded.
model.detailInput = function (row) {
  if (row.kind === "entry") return row.entry.session ? { kind: "entry", session: row.entry.session } : null
  if (row.kind === "topic") return { kind: "topic", scope: row.topic.scope, file: row.topic.file }
  return { kind: row.kind }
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
