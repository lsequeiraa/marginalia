// The memory window: /memory in the app, on desktop and on the web. The app
// cannot read the memory files itself, so every row and detail comes from the
// server half through the marginalia RPC (src/plugin.js); this half only draws
// them (view.js) and keeps the window's state.

const plugin = require("@opencode/plugin")
const model = require("./model.js")
const view = require("./view.js")

const RPC = "marginalia"

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
  const Composer = ctx.GetService("Composer")
  const Layout = ctx.GetService("Layout")
  const Tabs = ctx.GetService("Tabs")

  const changed = ctx.CreateSignal()
  const search = ctx.CreateEditor("")

  // What each folder last showed, so reopening the window draws at once while
  // the fresh read runs.
  const shown = {}

  function blank(directory) {
    return {
      directory,
      attempt: 0,
      generation: 0,
      overview: shown[directory] || null,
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
    }
  }

  let s = blank("")

  async function call(method, input) {
    const res = await Server.RpcAsync(RPC, method, input, { directory: s.directory || undefined, timeout: 30 })
    if (res.ok) return { ok: true, output: (res.json && res.json.output) || {} }
    // The server half has not loaded for this folder, or failed to.
    if (res.json && res.json.type === "rpc.unavailable") return { ok: false, error: "Marginalia is not running on this server." }
    return { ok: false, error: (res.json && res.json.message) || res.error || `The server answered ${res.status}.` }
  }

  function relist() {
    const rows = s.overview ? s.overview.rows : []
    s.rows = {}
    for (const row of rows) s.rows[row.key] = row
    s.items = model.items(rows, s.query)
    s.selected = model.keep(s.items, s.selected)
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

  const actions = {
    search,
    reload,
    select(key) {
      s.selected = key
      s.scrollTo = undefined
      if (Layout.Narrow()) {
        s.page = "detail"
        s.opened = key
      }
      // Wide, the keys stay with the search: arrows and typing go on working.
      else if (!search.Focused()) task.defer(() => search.Focus())
      loadDetail(s.rows[key])
      changed.Fire()
    },
    back() {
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
    openSession(sessionId) {
      Tabs.Open({ sessionId, focus: true })
      Dialog.Close()
    },
  }

  search.Changed.Connect(() => {
    const query = search.Text()
    if (query === s.query) return
    // The field's Clear button takes the focus away with it as it goes.
    if (query === "" && !search.Focused()) task.defer(() => search.Focus())
    s.query = query
    s.opened = null
    relist()
    // Each query draws the list afresh: keep the selected row in sight, as
    // after clearing a search that found it.
    const at = model.indexOf(s.items, s.selected)
    s.scrollTo = at >= 0 ? at : undefined
    showSelected()
    changed.Fire()
  })

  search.KeyPressed.Connect((key) => {
    if (key === "Escape") {
      search.SetText("")
      return
    }
    const next = model.move(s.items, s.selected, key === "ArrowUp" ? -1 : 1)
    if (next == null || next === s.selected) return
    s.selected = next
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
