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
  if (row.kind === "home")
    return [ui.icon("outline-brain", { size: 14, color: "icon-weak" }), ui.text(row.title, { ...TEXT, color: "text-base", grow: 1 })]
  if (row.kind === "found") {
    return [
      ui.icon("file-document", { size: 14, color: "icon-weak", shrink: false }),
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
        ui.text(`${row.topic.scope}/${row.topic.file}`, { ...TEXT, color: "text-base", truncate: true, w: "full" }),
        ui.text(row.line || row.topic.description, { ...SMALL, color: "text-weak", truncate: true, w: "full" }),
      ]),
    ]
  }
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
  if (row.kind === "topic" || row.kind === "found") return `${row.topic.scope}/${row.topic.file}`
  return row.title
}

// Rows that take more than one line: they start at the top.
const tall = (row) => row.kind === "entry" || row.kind === "found"

view.list = function (s, a) {
  const items = s.items
  const list = items.length
    ? ui.virtualList({
        key: `memory-list-${s.generation}-${s.query}${s.only ? "-only" : ""}`,
        w: "full",
        grow: 1,
        minH: 0,
        // Room for a row's focus ring, which the list would clip.
        px: 3,
        gap: 1,
        count: items.length,
        estimatedRowHeight: ROW_HEIGHT,
        version: `${s.generation}:${s.query}:${s.selected}:${items.length}`,
        rowKey: (i) => items[i].key,
        scrollToIndex: s.scrollTo,
        renderRow: (i) => {
          const item = items[i]
          if (item.type === "heading") return heading(item)
          const selected = item.key === s.selected
          const multiline = tall(item.row)
          return ui.row(
            {
              key: item.key,
              role: "button",
              label: rowLabel(item.row),
              selected,
              w: "full",
              ...(multiline ? { minH: ROW_HEIGHT, py: 7 } : { h: ROW_HEIGHT }),
              px: 10,
              gap: 8,
              radius: 6,
              align: multiline ? "start" : "center",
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

  // A filter the overview set, until it is cleared here or by Escape.
  const filter = s.only
    ? ui.row({ key: "memory-filter", w: "full", gap: 6, align: "center", pl: 10, shrink: false }, [
        ui.text(s.only.title, { ...SMALL, color: "text-weak", truncate: true, grow: 1, minW: 0 }),
        ui.button({ text: "Show all", variant: "ghost", size: "small", onPress: () => a.clearFilter() }),
      ])
    : null

  return ui.col({ key: "memory-list", w: s.narrow ? "full" : LIST_WIDTH, h: "full", minH: 0, gap: 8, shrink: false }, [
    ui.field({
      key: "memory-search",
      editor: a.search,
      icon: "magnifying-glass",
      placeholder: "Search memory",
      label: "Search memory",
      // With text in it or a filter set, Escape clears that; with neither, it
      // closes the window.
      keys: s.query || s.only ? ["ArrowUp", "ArrowDown", "Escape"] : ["ArrowUp", "ArrowDown"],
      clearable: s.query !== "",
      w: "full",
    }),
    filter,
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
function pending(d, retry) {
  if (!d || d.status === "loading") return ui.loader({ size: 14 })
  return ui.col({ w: "full", gap: 8 }, [
    ui.text(d.error, { ...TEXT, color: "status-danger", wrap: true, w: "full" }),
    own(ui.button({ text: "Try again", variant: "outline", size: "small", onPress: retry })),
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
  if (e.session && (!d || d.status !== "ready")) parts.push(pending(d, () => a.retryDetail(row)))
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

function topicDetail(s, a, row, d) {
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
        : ui.markdown({
            source: d.data.body,
            selectable: true,
            w: "full",
            // Opened from a search, its words marked where they are.
            highlights: row.kind === "found" ? model.words(s.query) : undefined,
          }),
    )
  else parts.push(pending(d, () => a.retryDetail(row)))
  return parts
}

// ----------------------------------------------------------------- overview

const SCOPE_TITLES = { user: "About you", global: "Across projects" }

// The cost bar's colours, in costRows' order: protocol, about you, across
// projects, this project, topic index, wrapper.
/** @type {Color[]} */
const COST_COLORS = ["avatar-cyan", "avatar-blue", "avatar-purple", "avatar-green", "avatar-orange", "border-strong"]
const GRID_CELL = 15
const USED_SHOWN = 8

function section(name, aside, children) {
  return ui.col({ w: "full", gap: 10 }, [
    ui.row({ w: "full", gap: 12, align: "center" }, [
      ui.text(name, { ...TEXT, weight: "medium", color: "text-strong", grow: 1, minW: 0, truncate: true }),
      typeof aside === "string" ? ui.text(aside, { ...SMALL, color: "text-weak", noWrap: true, shrink: false }) : aside,
    ]),
    ...children,
  ])
}

// The parts a turn's memory is made of, each with what it holds on hover.
function costSection(cost) {
  const rows = cost.rows.slice(0, -1)
  const total = cost.rows[cost.rows.length - 1]
  const bar = ui.row(
    { key: "cost-bar", w: "full", h: 10, radius: 5, clip: true, gap: 2 },
    rows
      .map((r, i) => (r.tokens > 0 ? ui.box({ key: r.label, grow: r.tokens, w: 0, h: "full", fill: COST_COLORS[i], help: `${r.label} ≈${r.tokens}: ${r.note}` }) : null))
      .filter(Boolean),
  )
  // The gap is the lines' when it wraps as well, so the items keep apart by
  // their own padding.
  const legend = ui.row(
    { w: "full", gap: 4, wrap: true },
    rows.map((r, i) =>
      ui.row({ key: r.label, gap: 6, align: "center", pr: 10, help: r.note }, [
        ui.box({ w: 8, h: 8, radius: 4, fill: COST_COLORS[i], shrink: false }),
        ui.text(r.label, { ...SMALL, color: "text-base", noWrap: true }),
        ui.text(`≈${r.tokens}`, { ...SMALL, color: "text-weak", tabular: true, noWrap: true }),
      ]),
    ),
  )
  return section("In every turn", ui.text(`≈${total.tokens} tokens`, { ...SMALL, color: "text-weak", noWrap: true, shrink: false, help: cost.footnote }), [bar, legend])
}

function dayName(a, day, today) {
  return a.dayName(day, model.dayOffset(day, today))
}

function activitySection(s, a, data) {
  const { weeks, cells } = model.grid(data.activity)
  // A label only over a month two columns or more wide: one is too narrow.
  const months = ui.row(
    { key: "activity-months", w: "full", maxW: weeks * GRID_CELL, gap: 3 },
    model.months(data.activity, weeks).map((m, i) =>
      ui.box({ key: `${i}`, grow: m.weeks, w: 0, minW: 0, clip: true }, [
        m.weeks > 1 ? ui.text(m.label, { ...SMALL, color: "text-weak", noWrap: true }) : null,
      ]),
    ),
  )
  const grid = ui.box(
    { key: "activity-grid", cols: weeks, gap: 3, w: "full", maxW: weeks * GRID_CELL },
    cells.map((c) => {
      if (c.later) return ui.box({ key: c.day, aspect: 1 })
      const tally = model.tally(c)
      const help = `${dayName(a, c.day, data.activity.today)}: ${tally || "no changes"}`
      return ui.box({
        key: c.day,
        aspect: 1,
        radius: 2,
        fill: c.level ? "accent" : "surface-3",
        opacity: [0.7, 0.3, 0.5, 0.75, 1][c.level],
        outline: c.day === s.day ? "text-strong" : undefined,
        outlineWidth: c.day === s.day ? 1.5 : undefined,
        help,
        label: help,
        role: c.level ? "button" : undefined,
        onPress: c.level ? () => a.showDay(c.day) : undefined,
      })
    }),
  )
  const { count, conversations } = data.facts
  const aside = count ? `${count} ${count === 1 ? "fact" : "facts"} from ${conversations} ${conversations === 1 ? "conversation" : "conversations"}` : ""
  return section("Activity", aside, [ui.col({ w: "full", gap: 4 }, [months, grid])])
}

function mark(kind) {
  if (kind === "learned") return ui.icon("plus-small", { size: 14, color: "status-success", shrink: false })
  if (kind === "changed") return ui.icon("edit-small-2", { size: 14, color: "icon-weak", shrink: false })
  return ui.icon("minus", { size: 14, color: "status-danger", shrink: false })
}

function pressable(key, a, props, children) {
  if (!key) return ui.row(props, children)
  return ui.row({ ...props, role: "button", hover: "surface-hover", press: "surface-press", hoverTransition: 0, onPress: () => a.open(key) }, children)
}

function factItem(s, a, it) {
  const where = [SCOPE_TITLES[it.scope] || (s.overview && s.overview.project), it.agent].filter(Boolean).join(" · ")
  const text = `${it.negative ? "✗ " : ""}${it.text}`
  const lines = [
    it.kind === "removed"
      ? ui.rich([{ text, strike: true }], { ...TEXT, color: "text-weak", wrap: true, maxLines: 2, w: "full" })
      : ui.text(text, { ...TEXT, color: "text-base", wrap: true, maxLines: 2, w: "full" }),
  ]
  const wording = it.previous ? model.wording(it.previous, it.text) : ""
  if (wording) lines.push(ui.text(wording, { ...SMALL, color: "text-weaker", truncate: true, w: "full" }))
  lines.push(ui.text(where, { ...SMALL, color: "text-weak", truncate: true, w: "full" }))
  return pressable(it.key, a, { key: `${it.commit}/${it.kind}/${it.text}`, w: "full", gap: 8, align: "start", px: 6, py: 5, radius: 6, label: text }, [
    ui.box({ pt: 3, shrink: false }, [mark(it.kind)]),
    ui.col({ grow: 1, minW: 0, gap: 2 }, lines),
  ])
}

const TOPIC_KINDS = { learned: "new", changed: "updated", removed: "removed" }

function topicItem(a, it) {
  const name = `${it.scope}/${it.topic}`
  return pressable(it.key, a, { key: `${it.commit}/${name}`, w: "full", gap: 8, align: "center", px: 6, h: 28, radius: 6, label: name }, [
    ui.icon("file-document", { size: 14, color: it.kind === "removed" ? "icon-weaker" : "icon-weak", shrink: false }),
    ui.text(name, { ...TEXT, color: it.kind === "removed" ? "text-weak" : "text-base", truncate: true, grow: 1, minW: 0 }),
    ui.text(TOPIC_KINDS[it.kind], { ...SMALL, color: "text-weaker", noWrap: true, shrink: false }),
  ])
}

function items(s, a, list) {
  return list.map((it) => (it.topic ? topicItem(a, it) : factItem(s, a, it)))
}

// A day of the feed, under its name unless the section has it already.
function feedDay(s, a, day, today, named) {
  const feed = model.feed(day, s.overview ? s.overview.rows : [])
  const parts = named ? [] : [ui.text(dayName(a, day.day, today), { ...SMALL, weight: "medium", color: "text-weak", px: 6 })]
  parts.push(...items(s, a, feed.facts), ...items(s, a, feed.topics))
  // A dream's changes, folded under one line until it is opened.
  for (const dream of feed.dreams) {
    const open = s.dreams.has(dream.commit)
    parts.push(
      ui.row(
        {
          key: `dream/${dream.commit}`,
          role: "button",
          label: `Dream: ${dream.title}`,
          w: "full",
          h: 28,
          gap: 8,
          align: "center",
          px: 6,
          radius: 6,
          hover: "surface-hover",
          press: "surface-press",
          hoverTransition: 0,
          onPress: () => a.toggleDream(dream.commit, !open),
        },
        [
          ui.icon("outline-brain", { size: 14, color: "icon-weak", shrink: false }),
          ui.text(`Dream: ${dream.title}`, { ...TEXT, color: "text-base", truncate: true, grow: 1, minW: 0 }),
          ui.text(model.tally(dream), { ...SMALL, color: "text-weak", noWrap: true, shrink: false }),
          ui.icon(open ? "chevron-down" : "chevron-right", { size: 14, color: "icon-weak", shrink: false }),
        ],
      ),
    )
    if (open) parts.push(ui.col({ key: `dream/${dream.commit}/items`, w: "full", gap: 0, pl: 14 }, items(s, a, dream.items)))
  }
  return ui.col({ key: `day/${day.day}`, w: "full", gap: 2 }, parts)
}

function feedSection(s, a, data) {
  const today = data.activity.today
  if (s.day) {
    const d = s.days[s.day]
    const back = ui.button({ text: "Latest", icon: "arrow-left", variant: "ghost", size: "small", onPress: () => a.showDay(null) })
    const body = d && d.status === "ready" ? [feedDay(s, a, d.data, today, true)] : [pending(d, () => a.showDay(s.day))]
    return section(dayName(a, s.day, today), back, body)
  }
  if (!data.lately.length) return section("Lately", null, [note("Nothing learned yet.")])
  return section("Lately", null, data.lately.map((day) => feedDay(s, a, day, today)))
}

function usageSection(s, a, data) {
  const topics = s.overview ? s.overview.rows.filter((row) => row.kind === "topic") : []
  if (!topics.length) return null
  const { days } = data.usage
  const used = data.usage.topics
  const most = used.length ? used[0].loaded + used[0].read : 0
  const rows = used.slice(0, USED_SHOWN).map((t) => {
    const n = t.loaded + t.read
    const name = `${t.scope}/${t.file}`
    const how = [t.loaded ? `loaded with a file ${t.loaded}×` : "", t.read ? `read ${t.read}×` : ""].filter(Boolean).join(", ")
    return pressable(`topic/${t.scope}/${t.file}`, a, { key: name, w: "full", px: 6, py: 5, radius: 6, label: name, help: how }, [
      ui.col({ w: "full", gap: 4 }, [
        ui.row({ w: "full", gap: 10, align: "center" }, [
          ui.text(name, { ...TEXT, color: "text-base", truncate: true, grow: 1, minW: 0 }),
          ui.text(String(n), { ...SMALL, color: "text-weak", tabular: true, noWrap: true, shrink: false }),
        ]),
        ui.row({ w: "full", h: 4, radius: 2, fill: "surface-3" }, [ui.box({ w: `${Math.max(1, Math.round((n / most) * 100))}%`, h: "full", radius: 2, fill: "accent" })]),
      ]),
    ])
  })
  const unused = model.unused(s.overview.rows, data.usage).size
  const period = days >= 1 ? `in ${days} ${days === 1 ? "day" : "days"}` : "yet"
  const rest = unused
    ? own(ui.button({ text: `${unused} of ${topics.length} topic files not used ${period}`, variant: "outline", size: "small", onPress: () => a.showUnused(`Not used ${period}`) }))
    : note(`Every topic file was used ${period}.`)
  return section("Most used topic files", days >= 1 ? `last ${days} ${days === 1 ? "day" : "days"}` : null, [
    used.length ? ui.col({ w: "full", gap: 0 }, rows) : note("No topic file has reached an agent yet."),
    rest,
  ])
}

function overview(s, a) {
  const i = s.insights
  if (!i || i.status !== "ready") {
    if (i && i.status === "error")
      return [
        ui.text(i.error, { ...TEXT, color: "status-danger", wrap: true, w: "full" }),
        own(ui.button({ text: "Try again", variant: "outline", size: "small", onPress: () => a.retryInsights() })),
      ]
    return [ui.loader({ size: 14 })]
  }
  const links = (s.overview ? s.overview.links : []).map((l) =>
    ui.button({ key: l.key, text: l.title, variant: "ghost", size: "small", onPress: () => a.open(l.key) }),
  )
  // The feed, which can run long, goes last but for the links.
  return [
    ui.col({ w: "full", gap: 28 }, [
      costSection(i.data.cost),
      activitySection(s, a, i.data),
      usageSection(s, a, i.data),
      feedSection(s, a, i.data),
      ui.row({ w: "full", gap: 4, wrap: true }, links),
    ]),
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
  if (row.kind === "home") return overview(s, a)
  if (row.kind === "entry") return entryDetail(a, row, d)
  if (row.kind === "topic" || row.kind === "found") return topicDetail(s, a, row, d)
  if (!d || d.status !== "ready") return [title(row.title), pending(d, () => a.retryDetail(row))]
  if (row.kind === "help") return [title("How memory works"), ui.markdown({ source: d.data.text, selectable: true, w: "full" })]
  if (row.kind === "version") return versionDetail(d)
  return pathDetail(d)
}

view.detail = function (s, a, row) {
  const back = s.narrow
    ? ui.row({ w: "full", shrink: false }, [
        ui.button({ text: "Back", icon: "arrow-left", variant: "ghost", size: "small", onPress: () => a.back() }),
      ])
    : null
  // Wide, what the overview opened leads back to it from inside the pane, so
  // the pane keeps its place.
  const parts = row ? detailParts(s, a, row) : []
  if (!s.narrow && row && row.kind !== "home" && s.from === model.HOME.key)
    parts.unshift(own(ui.button({ text: "Overview", icon: "arrow-left", variant: "ghost", size: "small", onPress: () => a.home() })))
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
      parts,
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
