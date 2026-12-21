// The memory window: /memory in the app, on desktop and on the web. The app
// cannot read the memory files itself, so every row and detail comes from the
// server half through the marginalia RPC (src/plugin.js); this half only draws
// them (view.js) and keeps the window's state.

const plugin = require("@opencode/plugin")
const model = require("./model.js")
const view = require("./view.js")

const RPC = "marginalia"
// How long typing pauses before the server searches inside topic files.
const SEARCH_PAUSE_MS = 250

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
  const Composer = ctx.GetService("Composer")
  const Layout = ctx.GetService("Layout")
  const Tabs = ctx.GetService("Tabs")
  const I18n = ctx.GetService("I18n")

  const changed = ctx.CreateSignal()
  const search = ctx.CreateEditor("")

  // What each folder last showed, so reopening the window draws at once while
  // the fresh read runs.
  const shown = {}
  const insightsShown = {}

  function blank(directory) {
    return {
      directory,
      attempt: 0,
      generation: 0,
      overview: shown[directory] || null,
      /** @type {{ status: string, data?: any, error?: string } | null} */
      insights: insightsShown[directory] ? { status: "ready", data: insightsShown[directory] } : null,
      error: "",
      rows: {},
      items: [],
      query: "",
      selected: null,
      scrollTo: undefined,
      page: "list",
      // Narrow, the row last opened, marked on the list again after Back.
      opened: null,
      details: {},
      // The overview, once it has opened the row shown: the way back to it.
      from: null,
      // The day the activity grid put in the feed, and the days fetched.
      day: null,
      days: {},
      // The dreams the feed shows the changes of.
      dreams: new Set(),
      // A filter the overview set: { title, keys }.
      only: null,
      // What the server found inside topic files: { query, results }.
      found: null,
    }
  }

  let s = blank("")
  let searchTimer = null

  async function call(method, input) {
    const res = await Server.RpcAsync(RPC, method, input, { directory: s.directory || undefined, timeout: 30 })
    if (res.ok) return { ok: true, output: (res.json && res.json.output) || {} }
    // The server half has not loaded for this folder, or failed to.
    if (res.json && res.json.type === "rpc.unavailable") return { ok: false, error: "Marginalia is not running on this server." }
    return { ok: false, error: (res.json && res.json.message) || res.error || `The server answered ${res.status}.` }
  }

  function relist() {
    const rows = s.overview ? s.overview.rows : []
    const links = s.overview ? s.overview.links : []
    const query = s.query.trim()
    const found = s.found && s.found.query === query ? s.found.results : []
    s.items = model.items(rows, s.query, { found, only: s.only ? s.only.keys : null })
    s.rows = {}
    for (const row of rows) s.rows[row.key] = row
    for (const link of links) s.rows[link.key] = link
    for (const item of s.items) if (item.type === "row") s.rows[item.key] = item.row
    // A page the overview links to stays open until the list narrows.
    const link = links.some((l) => l.key === s.selected) && !query && !s.only
    if (!link) s.selected = model.keep(s.items, s.selected)
  }

  function loadDetail(row) {
    const state = s
    const details = state.details
    const input = model.detailInput(row)
    if (!input || (details[row.key] && details[row.key].status !== "error")) return
    details[row.key] = { status: "loading" }
    task.spawn(async () => {
      const res = await call("detail", input)
      if (s !== state || state.details !== details) return
      details[row.key] = res.ok ? { status: "ready", data: res.output } : { status: "error", error: res.error }
      changed.Fire()
    })
  }

  // Wide, the selected row's detail is always on screen.
  function showSelected() {
    const row = s.selected != null ? s.rows[s.selected] : null
    if (row && !Layout.Narrow()) loadDetail(row)
  }

  // What was last shown stays up while it is read again; only a first read
  // that fails says so in its place.
  function loadInsights() {
    const state = s
    if (!state.insights || state.insights.status === "error") state.insights = { status: "loading" }
    task.spawn(async () => {
      const res = await call("insights", {})
      if (s !== state) return
      if (res.ok) {
        state.insights = { status: "ready", data: res.output }
        insightsShown[state.directory] = res.output
      } else if (state.insights.status !== "ready") state.insights = { status: "error", error: res.error }
      changed.Fire()
    })
  }

  function reload() {
    const state = s
    const attempt = ++state.attempt
    state.error = ""
    changed.Fire()
    task.spawn(async () => {
      const res = await call("overview", {})
      if (s !== state || state.attempt !== attempt) return
      if (res.ok) {
        state.overview = res.output
        shown[state.directory] = res.output
        state.generation++
        state.details = {}
        relist()
        showSelected()
      } else state.error = res.error
      changed.Fire()
    })
    loadInsights()
  }

  // After a pause in typing, the topic files' text: the list's own search
  // only sees their names and descriptions.
  function searchInside() {
    if (searchTimer != null) clearTimeout(searchTimer)
    searchTimer = null
    const state = s
    const query = s.query.trim()
    if (!model.words(query).length) return
    searchTimer = setTimeout(() => {
      searchTimer = null
      task.spawn(async () => {
        const res = await call("search", { query })
        if (s !== state || s.query.trim() !== query) return
        s.found = { query, results: res.ok ? res.output.results : [] }
        relist()
        changed.Fire()
      })
    }, SEARCH_PAUSE_MS)
  }

  function open() {
    s = blank(Composer.Directory())
    search.SetText("")
    relist()
    Dialog.Open("main")
    reload()
    // A phone would raise its keyboard over the list.
    if (!Layout.Narrow()) task.defer(() => search.Focus())
  }

  // Wide, the keys stay with the search: arrows and typing go on working.
  function keepKeys() {
    if (!Layout.Narrow() && !search.Focused()) task.defer(() => search.Focus())
  }

  function show(key, from) {
    s.selected = key
    s.from = from
    if (Layout.Narrow()) {
      s.page = "detail"
      s.opened = key
    } else keepKeys()
    loadDetail(s.rows[key])
    changed.Fire()
  }

  const actions = {
    search,
    reload,
    select(key) {
      s.scrollTo = undefined
      show(key, null)
    },
    // From the overview: the row, with the way back to it.
    open(key) {
      if (!s.rows[key]) return
      const at = model.indexOf(s.items, key)
      s.scrollTo = at >= 0 ? at : undefined
      show(key, model.HOME.key)
    },
    home() {
      s.scrollTo = 0
      show(model.HOME.key, null)
    },
    back() {
      if (s.from === model.HOME.key) return actions.home()
      s.page = "list"
      // The list is drawn afresh: back to the row that was open, not the top.
      s.scrollTo = model.indexOf(s.items, s.selected)
      changed.Fire()
    },
    retryDetail(row) {
      delete s.details[row.key]
      loadDetail(row)
      changed.Fire()
    },
    retryInsights: () => loadInsights(),
    openSession(sessionId) {
      Tabs.Open({ sessionId, focus: true })
      Dialog.Close()
    },
    // A day of the activity grid in the feed, or with none the latest days.
    showDay(day) {
      s.day = day
      const state = s
      const known = state.insights && state.insights.status === "ready" ? state.insights.data.lately.find((d) => d.day === day) : null
      if (known) state.days[day] = { status: "ready", data: known }
      else if (day && (!state.days[day] || state.days[day].status === "error")) {
        state.days[day] = { status: "loading" }
        task.spawn(async () => {
          const res = await call("activity", { day })
          if (s !== state) return
          state.days[day] = res.ok ? { status: "ready", data: res.output.day } : { status: "error", error: res.error }
          changed.Fire()
        })
      }
      changed.Fire()
    },
    toggleDream(commit, opened) {
      if (opened) s.dreams.add(commit)
      else s.dreams.delete(commit)
      changed.Fire()
    },
    // The topic files nothing used, in the list, to go through one by one.
    showUnused(title) {
      if (!s.insights || s.insights.status !== "ready") return
      s.only = { title, keys: model.unused(s.overview.rows, s.insights.data.usage) }
      s.from = null
      s.page = "list"
      s.opened = null
      relist()
      s.scrollTo = 0
      showSelected()
      keepKeys()
      changed.Fire()
    },
    clearFilter() {
      s.only = null
      relist()
      const at = model.indexOf(s.items, s.selected)
      s.scrollTo = at >= 0 ? at : undefined
      showSelected()
      keepKeys()
      changed.Fire()
    },
    // "Today", "Yesterday", else the month and day, in the app's language.
    dayName(day, offset) {
      const text = I18n.RelativeDay(offset) || I18n.Date(model.dayMs(day), "monthDay")
      return text.charAt(0).toUpperCase() + text.slice(1)
    },
  }

  search.Changed.Connect(() => {
    const query = search.Text()
    if (query === s.query) return
    // The field's Clear button takes the focus away with it as it goes.
    if (query === "" && !search.Focused()) task.defer(() => search.Focus())
    s.query = query
    s.opened = null
    s.from = null
    relist()
    // Each query draws the list afresh: keep the selected row in sight, as
    // after clearing a search that found it.
    const at = model.indexOf(s.items, s.selected)
    s.scrollTo = at >= 0 ? at : undefined
    showSelected()
    searchInside()
    changed.Fire()
  })

  search.KeyPressed.Connect((key) => {
    if (key === "Escape") {
      if (s.query) search.SetText("")
      else if (s.only) actions.clearFilter()
      return
    }
    const next = model.move(s.items, s.selected, key === "ArrowUp" ? -1 : 1)
    if (next == null || next === s.selected) return
    s.selected = next
    s.from = null
    s.scrollTo = model.indexOf(s.items, next)
    showSelected()
    changed.Fire()
  })

  search.Submitted.Connect(() => {
    if (s.selected == null || !Layout.Narrow()) return
    actions.select(s.selected)
  })

  ctx.AddCommand({
    id: "memory",
    title: "Memory",
    description: "Browse persistent agent memory",
    keywords: "marginalia notes remember",
    group: "Memory",
    slash: { name: "memory" },
    run: () => open(),
  })

  ctx.AddDialog({
    id: "main",
    title: "Memory",
    size: "x-large",
    render: (v) => {
      const narrow = Layout.Narrow()
      // Narrow, the list marks a row only while the field has the keys, which
      // move the mark and open it with Enter, or once it has been open; a tap
      // opens the row it lands on.
      const marked = !narrow || s.page === "detail" || search.Focused() || s.opened === s.selected
      // The search's version moves with its focus and caret as well as its
      // text: left out, a click on the field would not focus it.
      return v.Memo("memory-window", `${changed.Version()}:${search.Version()}:${narrow}:${v.dark}`, () =>
        view.window({ ...s, narrow, selected: marked ? s.selected : null }, actions),
      )
    },
  })
})
