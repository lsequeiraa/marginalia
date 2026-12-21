// The memory window's UI: the list of rows and the selected row's detail. Pure
// builders over the state init.js keeps; every action is a callback from it.

const ui = require("@opencode/ui")
const model = require("./model.js")

const view = {}

const TEXT = { size: 13, lineHeight: 20 }
const SMALL = { size: 12, lineHeight: 16 }
const LARGE = { size: 15, lineHeight: 22 }
const LIST_WIDTH = 360
const ROW_HEIGHT = 34
// An entry runs to two lines in the list: one line showed a sixth of a
// typical one (180 characters).
const ENTRY_LINES = 2

function heading(item) {
  return ui.text(item.title, {
    key: item.key,
    ...SMALL,
    weight: "medium",
    color: "text-weak",
    px: 10,
    pt: 12,
    pb: 4,
    truncate: true,
  })
}

function trailing(text) {
  return ui.text(text, { ...SMALL, color: "text-weaker", tabular: true, noWrap: true, shrink: false })
}

function rowContent(row) {
  if (row.kind === "entry") {
    // The text gets the room; the date is in the detail.
    return [
      ui.text(row.entry.negative ? "✗" : "·", { ...TEXT, color: row.entry.negative ? "status-danger" : "text-weaker", w: 10, shrink: false }),
      ui.text(row.entry.text, { ...TEXT, color: "text-base", wrap: true, maxLines: ENTRY_LINES, grow: 1, shrink: true, minW: 0 }),
      row.stale ? ui.row({ shrink: false, pt: 2 }, [ui.badge({ text: "unverified", variant: "warning" })]) : null,
    ]
  }
  if (row.kind === "topic") {
    return [
      ui.icon("file-document", { size: 14, color: "icon-weak" }),
      ui.text(`${row.topic.scope}/${row.topic.file}`, { ...TEXT, color: "text-base", truncate: true, grow: 1, shrink: true, minW: 0 }),
      trailing(model.size(row.topic.bytes)),
    ]
  }
  return [
    ui.text(row.title, { ...TEXT, color: "text-base", noWrap: true, shrink: false }),
    ui.text(row.description, { ...SMALL, color: "text-weaker", truncate: true, grow: 1, shrink: true, minW: 0 }),
  ]
}

function rowLabel(row) {
  if (row.kind === "entry") return row.entry.text
  if (row.kind === "topic") return `${row.topic.scope}/${row.topic.file}`
  return row.title
}

view.list = function (s, a) {
  const items = s.items
  const list = items.length
    ? ui.virtualList({
        key: `memory-list-${s.generation}-${s.query}`,
        w: "full",
        grow: 1,
        minH: 0,
        // Room for a row's focus ring, which the list would clip.
        px: 3,
        gap: 1,
        count: items.length,
        estimatedRowHeight: ROW_HEIGHT,
        version: `${s.generation}:${s.query}:${s.selected}`,
        rowKey: (i) => items[i].key,
        scrollToIndex: s.scrollTo,
        renderRow: (i) => {
          const item = items[i]
          if (item.type === "heading") return heading(item)
          const selected = item.key === s.selected
          const entry = item.row.kind === "entry"
          return ui.row(
            {
              key: item.key,
              role: "button",
              label: rowLabel(item.row),
              selected,
              w: "full",
              ...(entry ? { minH: ROW_HEIGHT, py: 7 } : { h: ROW_HEIGHT }),
              px: 10,
              gap: 8,
              radius: 6,
              align: entry ? "start" : "center",
              fill: selected ? "surface-selected" : undefined,
              hover: selected ? "surface-selected" : "surface-hover",
              press: "surface-press",
              hoverTransition: 0,
              onPress: () => a.select(item.key),
            },
            rowContent(item.row),
          )
        },
      })
    : ui.text("Nothing matches.", { ...TEXT, color: "text-weak", px: 10, pt: 12 })

  return ui.col({ key: "memory-list", w: s.narrow ? "full" : LIST_WIDTH, h: "full", minH: 0, gap: 8, shrink: false }, [
    ui.field({
      key: "memory-search",
      editor: a.search,
      icon: "magnifying-glass",
      placeholder: "Search memory",
      label: "Search memory",
      // With text in it, Escape clears it; once empty, Escape closes the window.
      keys: s.query ? ["ArrowUp", "ArrowDown", "Escape"] : ["ArrowUp", "ArrowDown"],
      clearable: s.query !== "",
      w: "full",
    }),
    list,
  ])
}

// ------------------------------------------------------------------- detail

// Text as stored, which may hold a path or URL too long for a line: plain text
// would run past the pane there, the app's markdown breaks it.
function stored(text, font, layout) {
  return ui.markdown({ source: model.literal(text), ...font, selectable: true, ...layout })
}

function field(label, value, extra) {
  const content = extra
    ? ui.row({ grow: 1, minW: 0, gap: 8, align: "center" }, [
        ui.text(value, { ...TEXT, color: "text-base", noWrap: true, shrink: false, selectable: true }),
        extra,
      ])
    : stored(value, TEXT, { grow: 1, minW: 0 })
  return ui.row({ w: "full", gap: 12, align: "start" }, [fieldLabel(label), content])
}

function fieldLabel(label) {
  return ui.text(label, { ...SMALL, color: "text-weak", w: 84, shrink: false, pt: 2 })
}

// A field with nothing to show: why, in a weaker colour than a value.
function absent(label, text) {
  return ui.row({ w: "full", gap: 12, align: "start" }, [fieldLabel(label), ui.text(text, { ...TEXT, color: "text-weak", grow: 1, minW: 0 })])
}

// A column stretches what it holds; a row keeps a badge or button its own size.
function own(node) {
  return ui.row({}, [node])
}

function note(text) {
  return ui.text(text, { ...TEXT, color: "text-weak", wrap: true, w: "full" })
}

function title(text) {
  return ui.text(text, { ...LARGE, weight: "medium", color: "text-strong", wrap: true, selectable: true, w: "full" })
}

// The app draws a code block with its own copy button.
function code(text) {
  return ui.markdown({ source: model.codeBlock(text), w: "full" })
}

// Waiting on, or failed to get, the part only the server has.
function pending(d, a, row) {
  if (!d || d.status === "loading") return ui.loader({ size: 14 })
  return ui.col({ gap: 8 }, [
    ui.text(d.error, { ...TEXT, color: "status-danger", wrap: true, w: "full" }),
    own(ui.button({ text: "Try again", variant: "outline", size: "small", onPress: () => a.retryDetail(row) })),
  ])
}

function entryDetail(a, row, d) {
  const e = row.entry
  const parts = [stored(e.text, LARGE, { w: "full" })]
  if (e.negative) parts.unshift(own(ui.badge({ text: "Dead end", variant: "danger" })))
  const fields = []
  if (e.date) fields.push(field("Learned", e.date, row.stale ? ui.badge({ text: "unverified since then", variant: "warning" }) : null))
  if (e.agent) fields.push(field("Agent", e.agent))
  // Added by hand, or before conversations were recorded.
  if (!e.session) fields.push(absent("Conversation", "Not recorded"))
  const session = d && d.status === "ready" ? d.data.session : null
  if (d && d.status === "ready" && !session) fields.push(absent("Conversation", "Not on this server"))
  if (session) {
    fields.push(field("Conversation", session.title || "Untitled"))
    if (session.directory) fields.push(field("Folder", session.directory))
  }
  if (fields.length) parts.push(ui.col({ w: "full", gap: 10 }, fields))
  if (e.session && (!d || d.status !== "ready")) parts.push(pending(d, a, row))
  if (session)
    parts.push(
      own(
        ui.button({
          text: "Open conversation",
          icon: "square-arrow-top-right",
          variant: "outline",
          size: "small",
          onPress: () => a.openSession(e.session),
        }),
      ),
    )
  return parts
}

function topicDetail(a, row, d) {
  const t = row.topic
  const meta = [model.size(t.bytes)]
  if (t.paths.length) meta.push(`loads for ${t.paths.join(", ")}`)
  const parts = [title(`${t.scope}/${t.file}`)]
  if (t.description) parts.push(note(t.description))
  parts.push(ui.text(meta.join(" · "), { ...SMALL, color: "text-weaker", wrap: true, w: "full" }), ui.divider())
  if (d && d.status === "ready")
    parts.push(
      d.data.body == null
        ? note("This file is gone.")
        : ui.markdown({ source: d.data.body, selectable: true, w: "full" }),
    )
  else parts.push(pending(d, a, row))
  return parts
}

function costDetail(d, narrow) {
  const rows = d.data.rows
  const line = (r, strong) => {
    const label = ui.text(r.label, {
      ...TEXT,
      color: strong ? "text-strong" : "text-base",
      weight: strong ? "medium" : "regular",
      truncate: true,
      ...(narrow ? { grow: 1, minW: 0 } : { w: 132, shrink: false }),
    })
    const tokens = ui.text(`≈${r.tokens}`, { ...TEXT, color: "text-base", tabular: true, w: 64, shrink: false, textAlign: "end" })
    const why = ui.text(r.note, { ...TEXT, color: "text-weak", wrap: true, grow: 1, minW: 0 })
    // A phone has no room for three columns: the note goes under its figure.
    if (narrow) return ui.col({ w: "full", gap: 2 }, [ui.row({ w: "full", gap: 12 }, [label, tokens]), why])
    return ui.row({ w: "full", gap: 12, align: "start" }, [label, tokens, why])
  }
  const parts = rows.slice(0, -1).map((r) => line(r, false))
  parts.push(ui.divider(), line(rows[rows.length - 1], true), note(d.data.footnote))
  return [title("Context cost"), ui.col({ w: "full", gap: 10 }, parts)]
}

function historyDetail(d) {
  const commits = d.data.commits
  if (!commits.length) return [title("History"), note("Nothing has been written yet.")]
  return [
    title("History"),
    ui.col(
      { w: "full", gap: 8 },
      commits.map((c) =>
        ui.row({ w: "full", gap: 12, align: "start" }, [
          ui.text(c.date, { ...TEXT, color: "text-weak", tabular: true, w: 84, shrink: false }),
          ui.text(c.subject, { ...TEXT, color: "text-base", wrap: true, selectable: true, grow: 1, minW: 0 }),
        ]),
      ),
    ),
  ]
}

function versionDetail(d) {
  const { name, version, latest } = d.data
  const parts = [title(`${name} ${version}`)]
  if (latest == null) parts.push(note("Could not determine the latest version (offline, or not yet published)."))
  else if (latest === version) parts.push(note("Up to date."))
  else parts.push(note(`Update available: ${latest}`), code(model.updateCommand(name, latest)), note("Then restart opencode."))
  return parts
}

function pathDetail(d) {
  return [title("Storage folder"), code(d.data.path), note(d.data.note)]
}

function detailParts(s, a, row) {
  const d = s.details[row.key]
  if (row.kind === "entry") return entryDetail(a, row, d)
  if (row.kind === "topic") return topicDetail(a, row, d)
  if (!d || d.status !== "ready") return [title(row.title), pending(d, a, row)]
  if (row.kind === "help") return [title("How memory works"), ui.markdown({ source: d.data.text, selectable: true, w: "full" })]
  if (row.kind === "cost") return costDetail(d, s.narrow)
  if (row.kind === "history") return historyDetail(d)
  if (row.kind === "version") return versionDetail(d)
  return pathDetail(d)
}

view.detail = function (s, a, row) {
  const back = s.narrow
    ? ui.row({ w: "full", shrink: false }, [
        ui.button({ text: "Back", icon: "arrow-left", variant: "ghost", size: "small", onPress: () => a.back() }),
      ])
    : null
  return ui.col({ key: "memory-detail", grow: 1, minW: 0, h: "full", minH: 0, gap: 8 }, [
    back,
    ui.col(
      {
        key: `memory-detail-${row ? row.key : ""}`,
        w: "full",
        grow: 1,
        minH: 0,
        scrollY: true,
        radius: 8,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 0.5,
        pad: 20,
        gap: 14,
      },
      row ? detailParts(s, a, row) : [],
    ),
  ])
}

// ------------------------------------------------------------------- window

view.body = function (s, a) {
  if (!s.overview) {
    if (s.error)
      return ui.col({ w: "full", h: "full", center: true, gap: 12 }, [
        ui.text(s.error, { ...TEXT, color: "status-danger", wrap: true, textAlign: "center", maxW: 420 }),
        ui.button({ text: "Try again", variant: "outline", size: "small", onPress: () => a.reload() }),
      ])
    return ui.col({ w: "full", h: "full", center: true }, [ui.loader({})])
  }
  const row = s.selected != null ? s.rows[s.selected] : null
  if (s.narrow) return s.page === "detail" && row ? view.detail(s, a, row) : view.list(s, a)
  // The pane stays, empty, while nothing matches: the window keeps its shape.
  return ui.row({ w: "full", h: "full", minH: 0, gap: 16 }, [view.list(s, a), view.detail(s, a, row)])
}

view.window = function (s, a) {
  return ui.col({ key: "memory-window", w: "full", h: "full" }, [
    // A failed refresh says so where the summary goes, over the rows it last read.
    ui.dialogHeader({
      title: "Memory",
      description: s.overview ? s.error || s.overview.summary.join(" · ") : undefined,
      wrapTitle: false,
    }),
    ui.col({ w: "full", grow: 1, minH: 0, px: s.narrow ? 16 : 24, pt: 2, pb: s.narrow ? 16 : 22 }, [view.body(s, a)]),
  ])
}

module.exports = view
