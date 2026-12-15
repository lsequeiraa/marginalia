// `marginalia dream`: an offline pass over memory, with hindsight.
//
// Agents write memory in the moment, judging what will matter before they know.
// A dream reads recent session transcripts beside the store and fixes what the
// sessions got wrong, saves what they missed, and keeps the top of each index
// for what every session should see. It is a separate, explicit run that costs
// model calls; nothing in a session's own path does.
//
// A dream reads the sessions since the last dream, each one that wrote memory
// or had something from the user, and with no dream before it, every such
// session there is. Before any model is called it says what it is about to
// read and asks.
//
// What fits one model run is read and the store edited in that run. What does
// not is cut into batches, oldest first, and no batch edits the store: each
// adds what its sessions show to the findings kept beside the store, one file
// a finding, with the evidence for or against what earlier batches found. A
// batch is given an index of every finding and reads in full the ones its
// sessions bear on. How far the batches got is saved after each, so no session
// is passed over and a dream that stops goes on from there. Once the last batch
// is read, one more run, with every finding whole in front of it, edits the
// store. So what sessions months back showed is weighed against the sessions
// since before any of it is memory. A run that opencode compacted, because the
// model's context filled up, counts for nothing; its batch is read again in
// smaller ones.
//
// The model works on a copy: a git worktree of the memory repository on a
// branch of its own, beside the transcripts, findings and usage figures this
// file writes for it, run as the locked-down `marginalia-dream` agent
// (core.DREAM_PERMISSIONS). What it did is checked here rather than trusted. A
// run that edited the store is given its own provenance and merged back as one
// commit, which `git revert` undoes. A merge that conflicts with what live
// sessions wrote meanwhile is left on its branch, unmerged.
import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import dns from "node:dns/promises"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import * as core from "./core.js"
import * as store from "./store.js"
import {
  compacted,
  hasSessions,
  knownDirectories,
  memoryCalls,
  oldestSession,
  openDb,
  readableSessions,
  recentSessions,
  renderTranscript,
  toolCalls,
  topicInjections,
} from "./transcripts.js"

const DAY = 86_400_000
// maxKB is the size of a batch when the model's context window is not known,
// as on a dry run, which looks no model up. It is what batchBytes gives a
// model that holds a million tokens.
export const DEFAULTS = { usageDays: 30, maxKB: 1000, transcriptKB: 60, fixRounds: 2 }

// How much of a model's context window a transcript takes, and how much of the
// window a batch is given. Measured on a real batch (62 sessions, Claude Opus
// 5.5): 1.5 MB of transcripts opened with the read tool, which numbers every
// line, came to about 800k tokens, so two bytes to a token. Prose alone runs
// nearer four, which is what core.estimateTokens assumes for the memory block.
// That batch was 2 MB and its session ended at 83% of a 1M-token window;
// opencode keeps 15% of the window in reserve (read in its source at 2.3.0, not
// seen to trigger), and a session past that is compacted, which would leave the
// model a summary in place of the transcripts it is checking notes against.
// So a batch takes about half the window. The rest is for the store, what the
// model reads twice, and its own notes and reply.
const BYTES_PER_TOKEN = 2
const WINDOW_SHARE = 0.5
// Past this share of the window a batch leaves too little room to work on it.
const WINDOW_FULL = 0.8

// The transcript text one batch may hold, in bytes: what --max-kb says, or
// else what suits the model's context window (in tokens).
/** @param {{ maxKB?: number, context?: number }} [options] */
export function batchBytes({ maxKB, context } = {}) {
  if (maxKB) return maxKB * 1024
  return context ? Math.floor(context * WINDOW_SHARE * BYTES_PER_TOKEN) : DEFAULTS.maxKB * 1024
}

const kb = (n) => (n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`)
const size = (n) => (n >= 1 << 20 ? `${Number((n / (1 << 20)).toFixed(1))} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)
const count = (n) => (n >= 1e6 ? `${Number((n / 1e6).toFixed(1))}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)))
// Rough on purpose, and said to be: to two figures.
const tokens = (bytes) => `about ${count(Number((bytes / BYTES_PER_TOKEN).toPrecision(2)))} tokens`
const day = (ms) => new Date(ms).toISOString().slice(0, 10)
const quote = (s, n = 160) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim()
  return `"${t.length > n ? `${t.slice(0, n - 1)}…` : t}"`
}

// ------------------------------------------------------------------ selection

const WRITES = new Set(["memory_append", "memory_write", "memory_edit"])

// Which sessions are worth a transcript, oldest first. One that wrote memory,
// since those notes are what a dream checks; or one where the user said
// something, since corrections and preferences live there. A subagent's
// session is included only when it wrote memory: its prompt comes from another
// agent, and what the user said is in its parent. A session is in or out on
// that alone: there is no limit on how many, because what is over a limit is
// passed over for good once the dream is marked done.
export function selectSessions(sessions, calls) {
  const writes = new Map()
  for (const c of calls) if (WRITES.has(c.name)) writes.set(c.session, (writes.get(c.session) ?? 0) + 1)
  return sessions
    .map((s) => ({ ...s, writes: writes.get(s.id) ?? 0 }))
    .filter((s) => s.writes > 0 || (!s.parent && s.users > 0))
    .sort((a, b) => a.updated - b.updated || (a.id < b.id ? -1 : 1))
}

// Cuts sessions, oldest first and each with the size of its transcript in
// `bytes`, into batches of at most `maxBytes` of transcript. A batch is one
// model run. No transcript is split or left out: one bigger than the budget is
// a batch by itself.
export function planBatches(sessions, maxBytes) {
  const batches = []
  for (const s of sessions) {
    let last = batches.at(-1)
    if (!last || last.bytes + s.bytes > maxBytes) batches.push((last = { sessions: [], bytes: 0 }))
    last.sessions.push(s)
    last.bytes += s.bytes
  }
  return batches
}

// Index entries dated `since` (a day) or later whose session has no transcript
// to check them against: opencode 1 recorded it and nothing converted it, or it
// was deleted. `indexes` maps a store-relative path to that index's entries.
/** @param {Map<string, any[]>} indexes @param {Set<string>} readable */
export function unreadableNotes(indexes, readable, since = "") {
  const out = []
  for (const [file, entries] of indexes)
    for (const e of entries)
      if (e.session && (e.date ?? "") >= since && !readable.has(e.session)) out.push({ file, text: e.text, session: e.session })
  return out
}

// ------------------------------------------------------------------- heads-up

/**
 * What a dream is about to do, said before any model is called. Counts and
 * sizes are exact; the token figures are rough.
 * `collecting` when batches keep what they find apart from the store, with
 * `findings` the number kept so far.
 * @param {{ first?: boolean, since: string, sessions: number, writers: number, bytes: number, batches: number, largest: number,
 *           maxBytes: number, maxBatches?: number, collecting?: boolean, findings?: number, model?: string, context?: number,
 *           unreadable?: number }} h
 */
export function formatHeadsUp(h) {
  const out = []
  if (h.first) out.push("No dream has run on this store, so this one starts from the beginning.", "")
  const row = (label, text) => out.push(`  ${label.padEnd(11)}  ${text}`)
  const stops = Boolean(h.maxBatches && h.maxBatches < h.batches)
  if (h.batches) {
    row("sessions", `${h.sessions} since ${h.since} (${h.writers} wrote memory)`)
    row("transcripts", `${size(h.bytes)}, ${tokens(h.bytes)}`)
    row(
      "batches",
      h.batches === 1 ? "1 model run" : `${h.batches} model runs, up to ${size(h.maxBytes)} (${tokens(h.maxBytes)}) each${stops ? `; this run stops after ${h.maxBatches}` : ""}`,
    )
  }
  if (h.collecting) {
    const sofar = h.findings ? `${h.findings} so far, ` : ""
    row(
      "findings",
      !h.batches
        ? `${h.findings} from a dream that did not finish; one model run applies them to memory`
        : stops
          ? `${sofar}kept apart from memory, which this run does not change`
          : `${sofar}kept apart from memory until one more model run applies them`,
    )
  }
  if (h.model) row("model", `${h.model}${h.context ? `, context ${count(h.context)} tokens` : ""}`)
  if (h.unreadable) row("not checked", `${h.unreadable} ${h.unreadable === 1 ? "note" : "notes"} from sessions a dream can't read`)
  if (h.context && h.largest / BYTES_PER_TOKEN > h.context * WINDOW_FULL)
    out.push(
      "",
      `The largest batch is ${tokens(h.largest)}, and this model holds ${count(h.context)} at a time: that leaves it little or`,
      "no room to work on a whole batch. --max-kb makes batches smaller.",
    )
  if (h.model) out.push("", `Your transcripts and memory will be sent to ${h.model}.`)
  return out.join("\n")
}

// ------------------------------------------------------------------- manifests

function describeCall(c) {
  const i = c.input ?? {}
  const where = `${i.scope ?? "?"}/${i.file ?? "MEMORY.md"}`
  const result = c.ok ? c.output.split("\n")[0] : "(failed)"
  if (c.name === "memory_append") return `memory_append ${i.scope ?? "?"}${i.negative ? " ✗" : ""} ${quote(i.entry, 220)} → ${result}`
  if (c.name === "memory_write")
    return `memory_write ${where}${i.paths?.length ? ` paths ${JSON.stringify(i.paths)}` : ""}${i.description ? ` ${quote(i.description, 120)}` : ""} → ${result}`
  if (c.name === "memory_edit") return `memory_edit ${where} ${quote(i.old, 120)} → ${quote(i.new, 160)} → ${result}`
  return `${c.name} ${JSON.stringify(i)}`
}

// The store files a session's memory calls named, as the store names them.
// The user and global indexes are left out: nearly every session touches them,
// and so many findings are about them that naming them would point at all.
function touched(s, calls) {
  const out = new Set()
  for (const c of calls) {
    if (c.name === "memory_search") continue
    const file = c.name === "memory_append" ? "MEMORY.md" : (c.input?.file ?? "MEMORY.md")
    const scope = c.input?.scope
    const where = scope === "user" || scope === "global" ? `${scope}/${file}` : scope === "project" && s.projectKey ? `projects/${s.projectKey}/${file}` : null
    if (where && where !== "user/MEMORY.md" && where !== "global/MEMORY.md") out.add(where)
  }
  return [...out].sort()
}

/**
 * @param {any[]} chosen sessions from selectSessions, with transcript sizes
 * @param {any[]} calls memoryCalls over the same window
 * @param {{ since?: string, until?: string, skipped?: number, about?: Map<string, number[]> }} [options]
 *   `until` when later sessions are left to another batch; `about`, the findings so far about each store file
 */
export function formatSessions(chosen, calls, { since = "", until = "", skipped = 0, about = new Map() } = {}) {
  const bySession = new Map()
  for (const c of calls) (bySession.get(c.session) ?? bySession.set(c.session, []).get(c.session)).push(c)
  const out = [until ? `# Sessions from ${since} to ${until}` : `# Sessions since ${since}`, ""]
  out.push(
    `${chosen.length} sessions, oldest first. Later sessions can supersede earlier ones.` +
      (skipped ? ` ${skipped} more were left out (no memory written, and a subagent's or with nothing from the user).` : ""),
    "",
  )
  for (const s of chosen.slice().sort((a, b) => a.created - b.created)) {
    out.push(`## ${day(s.created)} ${s.id} ${quote(s.title, 100)}`)
    out.push(`${s.agent ?? "?"} agent · ${s.users} user ${s.users === 1 ? "message" : "messages"}${s.parent ? ` · subagent of ${s.parent}` : ""} · ${s.directory}`)
    if (s.projectMemory) out.push(`project memory: ${s.projectMemory}${s.projectExists ? "" : " (none yet)"}`)
    out.push(s.transcript ? `transcript: ${s.transcript} (${kb(s.bytes)})` : "transcript: not available")
    const mine = bySession.get(s.id) ?? []
    const wrote = mine.filter((c) => WRITES.has(c.name))
    if (wrote.length) {
      out.push("wrote:")
      for (const c of wrote) out.push(`  ${describeCall(c)}`)
    }
    const reads = new Map()
    for (const c of mine) {
      if (c.name !== "memory_read" && c.name !== "memory_search") continue
      const key = c.name === "memory_search" ? `search ${quote(c.input?.query, 60)}` : `${c.input?.scope ?? "?"}/${c.input?.file ?? "MEMORY.md"}`
      reads.set(key, (reads.get(key) ?? 0) + 1)
    }
    if (reads.size) out.push(`read: ${[...reads].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(", ")}`)
    const linked = touched(s, mine).filter((f) => about.get(f)?.length)
    if (linked.length) out.push(`findings about files it read or wrote: ${linked.map((f) => `${f} ${about.get(f).map((n) => `F${n}`).join(", ")}`).join("; ")}`)
    out.push("")
  }
  return out.join("\n").trimEnd() + "\n"
}

/**
 * @param {{ since: string, today: string, sections: string[], topics: any[], reads: Map<string, {calls: number, sessions: Set<string>}>,
 *           loaded: Map<string, number>, dead: { file: string, globs: string[] }[], repos: string[], sessionsReading: number }} u
 */
export function formatUsage(u) {
  const out = [`# Memory usage, ${u.since} to ${u.today}`, ""]
  out.push("## What the session-start block shows", "")
  out.push(...u.sections, "")
  out.push(
    "Each index is shown from the top until its share of the block runs out, so",
    "the entries past the cut are seen only by a session that searches for them.",
    "The user and global lines are for a session outside any repository. Inside",
    "one, its own index and topics take room from those two, as its line says.",
    "",
  )
  out.push(`## Topic files (${u.sessionsReading} sessions read memory in this window)`, "")
  out.push(
    "read = memory_read calls (distinct sessions); loaded = times reading a matching",
    "file loaded it.",
    "",
  )
  if (![...u.loaded.values()].some(Boolean))
    out.push("No topic loaded by glob at all in this window, so a loaded 0 says nothing about a topic.", "")
  const rows = u.topics
    .map((t) => {
      const id = `${t.scope}/${t.file}`
      const r = u.reads.get(id)
      return { id, t, calls: r?.calls ?? 0, sessions: r?.sessions.size ?? 0, loaded: u.loaded.get(id) ?? 0 }
    })
    .sort((a, b) => b.sessions - a.sessions || b.calls - a.calls || a.id.localeCompare(b.id))
  for (const r of rows.filter((r) => r.calls || r.loaded))
    out.push(`${r.id}  ${kb(r.t.bytes)}  read ${r.calls} (${r.sessions})  loaded ${r.loaded}${r.t.changed ? `  changed ${r.t.changed}` : ""}`)
  const never = rows.filter((r) => !r.calls && !r.loaded)
  if (never.length) out.push("", `Not read at all: ${never.map((r) => r.id).join(", ")}`)
  const indexes = [...u.reads].filter(([id]) => id.endsWith("/MEMORY.md"))
  if (indexes.length)
    out.push("", `Indexes opened with memory_read: ${indexes.map(([id, r]) => `${id} ${r.calls} (${r.sessions.size})`).join(", ")}`)
  out.push("", "## Globs that match nothing", "")
  if (!u.repos.length) out.push("No repository from these sessions could be checked.")
  else {
    out.push(`Checked against the tracked files of the ${u.repos.length} repositories sessions have worked in,`)
    out.push("relative to each and as absolute paths. A glob for files outside any repository")
    out.push("(under ~/.config, say) cannot be checked this way and may be fine.", "")
    if (!u.dead.length) out.push("None.")
    for (const d of u.dead) out.push(`${d.file}: ${d.globs.join(", ")}`)
  }
  return out.join("\n") + "\n"
}

// The report's first line as a commit title: no heading marks, lower-case
// first letter after "dream: ", and cut at a word under 72 characters.
export function commitTitle(line) {
  let t = String(line ?? "").replace(/^#+\s*/, "").replace(/\s+/g, " ").trim().replace(/\.$/, "")
  if (/^[A-Z][a-z]/.test(t)) t = t[0].toLowerCase() + t.slice(1)
  const max = 72 - "dream: ".length
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  return `${cut.slice(0, cut.lastIndexOf(" ") > 20 ? cut.lastIndexOf(" ") : cut.length).replace(/[,;:]$/, "")}…`
}

// --------------------------------------------------------------------- models

// A dream sends transcripts and the whole store to a model, so which model is
// never left to a default, and by default never a free one: free tiers are
// where a provider is most likely to keep and train on what it is sent, and a
// free model is also what opencode falls back to when nothing better resolves.
// The catalog's own prices decide it as well as names: opencode's "big-pickle"
// is free and says nothing of it in its id. Someone who accepts that trade can
// pass --allow-free-model; the model must still be named, be in the catalog,
// and be the one that answers.

export function parseModelRef(ref) {
  const m = /^([^/\s#]+)\/([^#\s]+)(?:#(\S+))?$/.exec(String(ref ?? "").trim())
  return m ? { providerID: m[1], id: m[2], variant: m[3] ?? null } : null
}

// --effort is the readable spelling of opencode's variant, the part after "#"
// in provider/model#variant. Giving both is fine when they agree.
/** @returns {{ ref: string, error?: undefined } | { ref?: undefined, error: string }} */
export function withEffort(ref, effort) {
  if (!effort) return { ref }
  const want = parseModelRef(ref)
  if (!want) return { ref }
  if (want.variant && want.variant !== effort)
    return { error: `--model ${ref} already asks for effort "${want.variant}", and --effort asks for "${effort}". Give one.` }
  return { ref: effort === "default" ? `${want.providerID}/${want.id}` : `${want.providerID}/${want.id}#${effort}` }
}

const variantOf = (ref) => {
  const v = parseModelRef(ref)?.variant
  return v && v !== "default" ? v : null
}

const isFreeCost = (cost) => {
  const tiers = (Array.isArray(cost) ? cost : [cost]).filter(Boolean)
  return !tiers.length || tiers.every((t) => !Number(t.input) && !Number(t.output))
}

const FREE_NAME = /(?:-|:)free$/i
const OPT_IN = "Pass --allow-free-model if you accept that."

const findModel = (want, catalog) =>
  (Array.isArray(catalog) ? catalog : []).find((m) => m.providerID === want.providerID && (m.id === want.id || m.modelID === want.id))

// Whether `ref` is a free model: its id says so, or the catalog lists it at no
// cost (or at no price at all).
export function isFreeModel(ref, catalog) {
  const want = parseModelRef(ref)
  if (!want) return false
  if (FREE_NAME.test(want.id)) return true
  const entry = findModel(want, catalog)
  return Boolean(entry) && isFreeCost(entry.cost)
}

// Why `ref` may not dream, or null when it may. `catalog` is the server's model
// list (`opencode api get /api/model`). `allowFree` lifts only the free-model
// refusal: an unknown or disabled model is refused either way, because then
// opencode would decide where the data goes. `selfHosted` (see selfHosting)
// lifts it too: a model on your own machine or network costs nothing because
// you run it, not because it is someone's free tier.
/**
 * @param {string} ref
 * @param {any[]} catalog
 * @param {{ allowFree?: boolean, selfHosted?: boolean }} [options]
 */
export function modelRefusal(ref, catalog, { allowFree = false, selfHosted = false } = {}) {
  const want = parseModelRef(ref)
  if (!want) return `"${ref}" is not a model reference; use provider/model, e.g. anthropic/claude-opus-5-5.`
  const free = !allowFree && !selfHosted
  if (free && FREE_NAME.test(want.id))
    return `${want.providerID}/${want.id} is a free model. A dream sends your transcripts and memory to the model, and free tiers often keep and train on what they get, so they are refused by default. ${OPT_IN}`
  const entry = findModel(want, catalog)
  if (!entry)
    return `${want.providerID}/${want.id} is not in the opencode server's model catalog, so where it would run cannot be checked. Refusing rather than let opencode fall back to another model.`
  if (entry.enabled === false || (entry.status && entry.status !== "active"))
    return `${want.providerID}/${want.id} is not enabled on the opencode server.`
  // Checked here rather than left to opencode, which would fail the run after
  // the transcripts were already gathered.
  const variant = variantOf(ref)
  const levels = (Array.isArray(entry.variants) ? entry.variants : []).map((v) => v?.id).filter(Boolean)
  if (variant && !levels.includes(variant))
    return levels.length
      ? `${want.providerID}/${want.id} has no effort level "${variant}". It has: ${levels.join(", ")}.`
      : `${want.providerID}/${want.id} has no effort levels, so leave out --effort and the #${variant}.`
  if (free && isFreeCost(entry.cost))
    return `${want.providerID}/${want.id} costs nothing in the catalog: it is a free model. A dream sends your transcripts and memory to the model, and free tiers often keep and train on what they get, so they are refused by default. ${OPT_IN}`
  return null
}

// --------------------------------------------------------------- self-hosting

// Where packets to an address go: "loopback" (this machine), "private" (a home,
// office or VPN network: RFC 1918, link-local, CGNAT/Tailscale, IPv6 unique-
// local and link-local) or "public".
export function addressScope(address) {
  let a = String(address ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "")
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a)
  if (mapped) a = mapped[1]
  if (net.isIPv4(a)) {
    const [x, y] = a.split(".").map(Number)
    if (x === 127 || a === "0.0.0.0") return "loopback"
    if (x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168)) return "private"
    if ((x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127)) return "private"
    return "public"
  }
  if (net.isIPv6(a)) {
    if (a === "::1" || a === "::") return "loopback"
    if (/^f[cd]/.test(a) || /^fe[89ab]/.test(a)) return "private"
  }
  return "public"
}

const systemLookup = async (host) => (await dns.lookup(host, { all: true })).map((r) => r.address)

// Where a host name actually points, resolved the way opencode will resolve it,
// so a public-looking name with split DNS (a home domain served by the router)
// counts by the address it gives here. Every address has to be non-public.
export async function hostScope(hostname, lookup = systemLookup) {
  const host = String(hostname ?? "").replace(/^\[|\]$/g, "")
  let addresses
  if (net.isIP(host)) addresses = [host]
  else
    try {
      addresses = await lookup(host)
    } catch {
      return null
    }
  if (!addresses?.length) return null
  const scopes = addresses.map(addressScope)
  if (scopes.includes("public")) return null
  return { where: scopes.every((x) => x === "loopback") ? "this machine" : "your network", addresses }
}

const CLOUD_NAME = /[-:]cloud$/i

const fetchJson = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(3000) })
  return res.ok ? res.json() : null
}

// Ollama can serve "cloud" models: listed by the local server, answered by
// Ollama's own servers. Its tag list marks them with remote_host, and their
// names end in "cloud". Anything that is not an Ollama answers nothing useful
// to /api/tags, and that is not held against it.
export async function ollamaForwarding(baseURL, modelID, get = fetchJson) {
  if (CLOUD_NAME.test(modelID)) return "Ollama's cloud"
  try {
    const url = new URL(baseURL)
    const root = `${url.origin}${url.pathname.replace(/\/+$/, "").replace(/\/(?:v1|api)$/, "")}`
    const body = /** @type {any} */ (await get(`${root}/api/tags`))
    const model = (Array.isArray(body?.models) ? body.models : []).find((m) => m?.model === modelID || m?.name === modelID)
    if (model?.remote_host || model?.remote_model) return model.remote_host || "a remote host"
  } catch {}
  return null
}

/**
 * Whether a model is served from this machine or your own network, judged by
 * where its provider sends requests (`settings.baseURL`). This sees the first
 * hop only: a local proxy that forwards to a hosted model looks local.
 * @param {{ baseURL?: unknown, modelID: string }} model
 * @param {{ lookup?: (host: string) => Promise<string[]>, get?: (url: string) => Promise<unknown> }} [io]
 * @returns {Promise<{ local: boolean, host?: string, where?: string, forwards?: string }>}
 */
export async function selfHosting({ baseURL, modelID }, { lookup = systemLookup, get = fetchJson } = {}) {
  if (typeof baseURL !== "string" || !URL.canParse(baseURL)) return { local: false }
  const url = new URL(baseURL)
  if (url.protocol !== "http:" && url.protocol !== "https:") return { local: false }
  const scope = await hostScope(url.hostname, lookup)
  if (!scope) return { local: false, host: url.host }
  const forwards = await ollamaForwarding(baseURL, modelID, get)
  if (forwards) return { local: false, host: url.host, where: scope.where, forwards }
  return { local: true, host: url.host, where: scope.where }
}

// The models that actually answered in a session, from its assistant messages,
// that are not `ref`. Empty when every step ran on the model asked for.
export function strayModels(messages, ref) {
  const want = parseModelRef(ref)
  const seen = new Set()
  for (const m of messages) {
    const model = m?.model
    if (!model) continue
    if (want && model.providerID === want.providerID && model.id === want.id) continue
    seen.add(`${model.providerID ?? "?"}/${model.id ?? "?"}`)
  }
  return [...seen]
}

// The effort levels the session's steps actually ran at, when any differ from
// the one asked for. No level asked for, and none recorded, agree.
export function strayEfforts(messages, ref) {
  const want = variantOf(ref)
  const seen = new Set()
  for (const m of messages) {
    if (!m?.model) continue
    const got = m.model.variant && m.model.variant !== "default" ? m.model.variant : null
    if (got !== want) seen.add(got ?? "the model's default")
  }
  return [...seen]
}

// ----------------------------------------------------------------------- shell

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts })
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() || r.error?.message || "" }
}

const gitIn = (cwd) => (...args) => sh("git", args, { cwd })

async function exists(p) {
  return fs.stat(p).then(() => true, () => false)
}

// The repository a session ran in, found from the nearest directory that still
// exists: a removed linked worktree resolves through its parent, which is
// inside the repository it belonged to.
async function repoOf(dir) {
  let d = dir
  while (d && !(await exists(d))) {
    const up = path.dirname(d)
    if (up === d) return { repoRoot: dir, toplevel: null }
    d = up
  }
  if (!store.git(["rev-parse", "--git-dir"], d)) return { repoRoot: dir, toplevel: null }
  return { repoRoot: store.repoRootFor(d), toplevel: d === dir ? store.toplevelFor(d) : store.repoRootFor(d) }
}

// When each file in the store last changed, from its history: a fresh checkout
// sets every mtime to now.
function lastChanged(cwd) {
  const out = store.git(["log", "--format=%x00%cs", "--name-only"], cwd) ?? ""
  const when = new Map()
  let date = ""
  for (const line of out.split("\n")) {
    if (line.startsWith("\0")) date = line.slice(1)
    else if (line && !when.has(line)) when.set(line, date)
  }
  return when
}

// Every file in the store but git's own, as store-relative path -> content.
async function snapshot(root) {
  const out = new Map()
  async function walk(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.name === ".git") continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else out.set(path.relative(root, full).split(path.sep).join("/"), await fs.readFile(full, "utf8"))
    }
  }
  await walk(root)
  return out
}

// The findings in a directory, as file name -> content, or null when there is
// no such directory.
/** @returns {Promise<Map<string, string> | null>} */
async function readFindings(dir) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return null
  }
  const out = new Map()
  for (const e of entries) if (e.isFile()) out.set(e.name, await fs.readFile(path.join(dir, e.name), "utf8"))
  return out
}

/** @param {string} dir @param {Map<string, string>} files */
async function writeFindings(dir, files) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  for (const [name, text] of files) await fs.writeFile(path.join(dir, name), text, { mode: 0o600 })
}

// The findings, kept where the next batch or dream finds them: written beside
// the old set, then swapped in, so a dream stopped halfway leaves one whole set.
/** @param {string} dir @param {Map<string, string>} files */
async function keepFindings(dir, files) {
  const next = `${dir}.next`
  const old = `${dir}.old`
  await fs.rm(next, { recursive: true, force: true })
  await writeFindings(next, files)
  await fs.rm(old, { recursive: true, force: true })
  await fs.rename(dir, old).catch(() => {})
  await fs.rename(next, dir)
  await fs.rm(old, { recursive: true, force: true })
}

// The findings a run read whole, from its read calls: every line each file had
// when the run began, by the line numbers opencode's read tool puts on what it
// shows ("12: text", as at 2.5.1). A file read in pieces counts once the pieces
// cover it.
/**
 * @param {{ name: string, input: any, output: string, ok: boolean }[]} calls
 * @param {string} runDir
 * @param {Map<string, string>} before
 */
export function readWhole(calls, runDir, before) {
  const seen = new Map()
  const dir = path.join(runDir, core.FINDINGS_DIR)
  for (const c of calls) {
    if (c.name !== "read" || !c.ok || typeof c.input?.path !== "string") continue
    const name = path.relative(dir, path.resolve(runDir, c.input.path))
    if (!core.FINDING_FILE.test(name)) continue
    const lines = seen.get(name) ?? new Set()
    for (const m of c.output.matchAll(/^(\d+):/gm)) lines.add(Number(m[1]))
    seen.set(name, lines)
  }
  const out = new Set()
  for (const [name, text] of before) {
    const lines = seen.get(name)
    const count = text.trimEnd().split("\n").length
    if (lines && Array.from({ length: count }, (_, i) => i + 1).every((i) => lines.has(i))) out.add(name)
  }
  return out
}

// ------------------------------------------------------------------- opencode

// Runs one turn of the dream agent and reports what it did as it goes. Resolves
// with the session id and what the run cost. Without `session` it starts one.
/**
 * @param {{ opencode: string, cwd: string, prompt: string, model?: string, server?: Server | null, allowFree?: boolean,
 *           session?: string, title?: string, log: (line: string) => void }} input
 * @returns {Promise<{ sessionID: string | null, cost: number, text: string, errors: string[], code: number | null }>}
 */
function runAgent({ opencode, cwd, prompt, model, server = null, allowFree, session, title, log }) {
  const args = ["run", "--agent", core.DREAM_AGENT, "--auto", "--format", "json"]
  if (session) args.push("--session", session)
  else args.push("--archived", "--title", title)
  if (model) args.push("--model", model)
  args.push(...reach(server))
  return new Promise((resolve) => {
    const child = spawn(opencode, args, { cwd, env: opencodeEnv(cwd, allowFree, server), stdio: ["pipe", "pipe", "pipe"] })
    let sessionID = session ?? null
    let cost = 0
    let text = ""
    let buffer = ""
    const errors = []
    let stderr = ""
    const handle = (line) => {
      let e
      try {
        e = JSON.parse(line)
      } catch {
        return
      }
      sessionID ??= e.sessionID ?? null
      if (e.type === "tool_use") {
        const input = e.part?.state?.input ?? {}
        const target = input.path ?? input.pattern ?? input.query ?? ""
        log(`  ${e.part?.tool}${target ? ` ${String(target).slice(0, 100)}` : ""}${e.part?.state?.status === "error" ? "  (failed)" : ""}`)
      } else if (e.type === "retry") {
        // The provider refused a step and opencode waits to try again, which on
        // a subscription's usage limit can be hours: said, so a dream that is
        // waiting does not look stuck.
        const at = Number(e.nextRetryAt) ? ` at ${new Date(Number(e.nextRetryAt)).toTimeString().slice(0, 5)}` : ""
        log(`  opencode will try again${at} (attempt ${e.attempt ?? "?"}): ${e.error?.message ?? "the provider refused the request"}`)
      } else if (e.type === "step_finish") cost += Number(e.part?.cost) || 0
      else if (e.type === "text") text = e.part?.text ?? text
      else if (e.type === "error") errors.push(e.error?.message ?? e.error?.data?.message ?? JSON.stringify(e.error ?? e))
    }
    child.stdout.on("data", (chunk) => {
      buffer += chunk
      let i
      while ((i = buffer.indexOf("\n")) >= 0) {
        handle(buffer.slice(0, i))
        buffer = buffer.slice(i + 1)
      }
    })
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("error", (error) => errors.push(error.message))
    child.on("close", (code) => {
      if (buffer) handle(buffer)
      if (code !== 0 && !errors.length) errors.push(stderr.trim() || `opencode exited with ${code}`)
      resolve({ sessionID, cost, text, errors, code })
    })
    child.stdin.end(prompt)
  })
}

// The environment opencode is started with, in `cwd`.
//
// PWD is set because `opencode run` goes by it before the directory it was
// started in (it changes to $PWD first; read in its source and measured on
// 2.3.0). A child inherits PWD from this process, so without this the session
// runs wherever `marginalia` was typed, not in the dream's run directory, and
// finds none of its files.
//
// For a private server (--standalone) OPENCODE_DISABLE_FREE_MODELS removes
// free models from the catalog and from every fallback. The background server
// has its own environment, so it is the checks around each run that cover that
// case. Left off when free models are allowed, or the chosen one would vanish
// with them. OPENCODE_PASSWORD is the private server's, for the commands that
// talk to it.
/** @param {string} cwd @param {boolean} [allowFree] @param {Server | null} [server] */
const opencodeEnv = (cwd, allowFree = false, server = null) => ({
  ...process.env,
  PWD: cwd,
  ...(allowFree ? {} : { OPENCODE_DISABLE_FREE_MODELS: "1" }),
  ...(server ? { OPENCODE_PASSWORD: server.password } : {}),
})

/** @typedef {{ url: string, password: string, stop: () => Promise<void> }} Server */

// Where an opencode command finds the server: the background one, or the
// dream's private one.
/** @param {Server | null} server */
const reach = (server) => (server ? ["--server", server.url] : [])

// A private opencode server for the whole dream, started the way `opencode
// --standalone` starts one for a single command (read at 2.5.1): `opencode serve
// --stdio --port 0` with a password of its own, which says where it listens on
// its first line of output and stops when its stdin closes. One server for the
// dream rather than one per command, because a server that has just started
// answers before its plugins have loaded: until they have, it lists no models,
// so a command that reads the catalog and exits never sees one.
/** @returns {Promise<Server | null>} */
function privateServer({ opencode, cwd, allowFree }) {
  const password = randomBytes(24).toString("base64url")
  const child = spawn(opencode, ["serve", "--stdio", "--port", "0"], {
    cwd,
    env: { ...opencodeEnv(cwd, allowFree), OPENCODE_PASSWORD: password },
    stdio: ["pipe", "pipe", "ignore"],
  })
  return new Promise((resolve) => {
    let buffer = ""
    const done = (url) => {
      child.stdout.removeAllListeners("data")
      // Read whatever else it writes, so it never blocks on a full pipe.
      child.stdout.resume()
      if (!url) child.kill()
      resolve(
        url
          ? {
              url,
              password,
              // Closing its stdin ends it; given three seconds, it is killed.
              stop: () =>
                new Promise((ended) => {
                  if (child.exitCode !== null) return ended()
                  const timer = setTimeout(() => child.kill(), 3000)
                  child.once("exit", () => {
                    clearTimeout(timer)
                    ended()
                  })
                  child.stdin.end()
                }),
            }
          : null,
      )
    }
    child.stdout.on("data", (chunk) => {
      buffer += chunk
      const i = buffer.indexOf("\n")
      if (i < 0) return
      try {
        done(JSON.parse(buffer.slice(0, i)).url || null)
      } catch {
        done(null)
      }
    })
    child.on("error", () => done(null))
    child.on("exit", () => done(null))
  })
}

// Waits until the server has loaded its plugins, which is when its catalog
// lists models: what opencode's own commands do before they read it
// (waitForPlugins, read at 2.5.1). A server that has just started, or has just
// reloaded a plugin, lists none until then. False if they are not loaded in
// `ms`.
async function pluginsLoaded(input, ms = 20_000) {
  for (const until = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 250))) {
    const { body } = await apiGet({ ...input, path: "/api/plugin" })
    if (Array.isArray(body) && body.length) return true
    if (Date.now() > until) return false
  }
}

// A GET against the opencode server's API. Written to a file, not read from a
// pipe: opencode truncates piped output at 128KiB, and a model catalog with
// several providers is bigger than that. The body is never logged: a
// provider's settings can carry its API key.
/** @param {{ opencode: string, cwd: string, server?: Server | null, allowFree?: boolean, path: string }} input */
async function apiGet({ opencode, cwd, server = null, allowFree, path: route }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "marginalia-api-"))
  const file = path.join(dir, "body.json")
  const fd = await fs.open(file, "w", 0o600)
  try {
    const r = spawnSync(opencode, ["api", "get", route, ...reach(server)], {
      cwd,
      env: opencodeEnv(cwd, allowFree, server),
      stdio: ["ignore", fd.fd, "pipe"],
      encoding: "utf8",
    })
    await fd.close()
    if (r.status !== 0) return { body: null, why: (r.stderr ?? "").trim() || r.error?.message || `opencode api get ${route} failed` }
    const body = JSON.parse(await fs.readFile(file, "utf8"))
    return { body: body && typeof body === "object" && !Array.isArray(body) && "data" in body ? body.data : body, why: null }
  } catch (error) {
    return { body: null, why: error?.message ?? String(error) }
  } finally {
    await fd.close().catch(() => {})
    await fs.rm(dir, { recursive: true, force: true })
  }
}

async function modelCatalog(input) {
  const { body, why } = await apiGet({ ...input, path: "/api/model" })
  if (why) return { catalog: null, why }
  return Array.isArray(body) ? { catalog: body, why: null } : { catalog: null, why: "the model catalog was not a list" }
}

// Whether the server has the dream agent, as this version registers it. The
// server can have loaded another version of the plugin than this command, after
// an update say, and what contains a dream is in the plugin.
/** @returns {{ ok: boolean, other?: boolean, why: string | null }} */
function agentAvailable({ opencode, cwd, server, allowFree }) {
  const r = sh(opencode, ["debug", "agents", ...reach(server)], { cwd, env: opencodeEnv(cwd, allowFree, server) })
  if (!r.ok) return { ok: false, why: r.err || "opencode debug agents failed" }
  try {
    const agent = JSON.parse(r.out.slice(r.out.indexOf("["))).find((a) => a.id === core.DREAM_AGENT)
    return { ok: agent?.description === core.DREAM_DESCRIPTION, other: Boolean(agent), why: null }
  } catch {
    return { ok: false, why: "could not read the agent list" }
  }
}

// ------------------------------------------------------------------- the dream

// Asks on the terminal whether to go ahead. Null when there is none to ask on.
/** @returns {Promise<boolean | null>} */
function askToProceed() {
  if (!process.stdin.isTTY) return Promise.resolve(null)
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    let answer = null
    // Ctrl-C and Ctrl-D are a no, and leave the cursor on the question's line.
    rl.on("SIGINT", () => rl.close())
    rl.on("close", () => {
      if (answer === null) process.stdout.write("\n")
      resolve(/^y(es)?$/i.test((answer ?? "").trim()))
    })
    rl.question("Proceed? [y/N] ", (line) => {
      answer = line
      rl.close()
    })
  })
}

// How far the last dream that changed the store got (ms), read from its
// commit. It is what is left to go by when the state file is gone, so that
// losing the file does not start the whole history again. A commit from before
// `Until:` was written gives its own date.
function lastDreamMarker(mem) {
  const r = mem("log", "-1", "--grep=^Dream-Session:", "--format=%cI%n%B")
  if (!r.ok || !r.out) return null
  const ms = Date.parse(/^Until: (\S+)$/m.exec(r.out)?.[1] ?? r.out.split("\n")[0])
  return Number.isFinite(ms) ? ms : null
}

// Every index in the store at `root`, as store-relative path -> its entries.
async function indexesOf(root) {
  const projects = (await fs.readdir(path.join(root, "projects")).catch(() => [])).sort()
  const out = new Map()
  for (const dir of ["user", "global", ...projects.map((key) => `projects/${key}`)]) {
    const content = await store.read(path.join(root, dir, "MEMORY.md"))
    if (content !== null) out.set(`${dir}/MEMORY.md`, core.entriesOf(core.parseMemoryFile(content)))
  }
  return out
}

/**
 * @param {{ since?: string, days?: number, maxKB?: number, maxBatches?: number, model?: string, standalone?: boolean,
 *           effort?: string, allowFreeModel?: boolean, dryRun?: boolean, yes?: boolean, keep?: boolean, opencode?: string,
 *           log?: (line: string) => void, now?: Date }} [options]
 * @returns {Promise<number>} the process exit code
 */
export async function dream(options = {}) {
  const log = options.log ?? ((line) => console.log(line))
  if (!options.standalone || options.dryRun) return dreamOn(options, null)
  const opencode = options.opencode || process.env.MARGINALIA_OPENCODE || "opencode"
  const server = await privateServer({ opencode, cwd: os.homedir(), allowFree: Boolean(options.allowFreeModel) })
  if (!server) {
    log("Could not start a private opencode server (opencode serve).")
    return 1
  }
  try {
    return await dreamOn(options, server)
  } finally {
    await server.stop()
  }
}

/** @param {Parameters<typeof dream>[0]} options @param {Server | null} server */
async function dreamOn(options, server) {
  const log = options.log ?? ((line) => console.log(line))
  const now = options.now ?? new Date()
  const opencode = options.opencode || process.env.MARGINALIA_OPENCODE || "opencode"
  const MEM = store.memDir()
  const DREAM_DIR = path.join(MEM, ".dream")
  const mem = gitIn(MEM)

  // Decided before a single transcript is read, so a refusal has touched nothing.
  const allowFree = Boolean(options.allowFreeModel)
  const composed = withEffort(options.model, options.effort)
  if (composed.error) {
    log(composed.error)
    return 1
  }
  const model = composed.ref
  let context = 0
  if (!options.dryRun) {
    if (!model) {
      log("A dream needs --model provider/model. It sends your transcripts and memory to that model, so it is never left to a default.")
      return 1
    }
    if (!(await pluginsLoaded({ opencode, cwd: os.homedir(), server, allowFree }))) {
      log("The opencode server had not loaded its plugins after 20 seconds, so the models it offers cannot be checked.")
      return 1
    }
    const { catalog, why } = await modelCatalog({ opencode, cwd: os.homedir(), server, allowFree })
    if (!catalog) {
      log(`Could not read the opencode server's model catalog, so the model cannot be checked: ${why}`)
      return 1
    }
    // Where its provider sends requests decides whether a zero price means a
    // free tier or a model you run yourself.
    const want = parseModelRef(model)
    const entry = want && findModel(want, catalog)
    context = Number(entry?.limit?.context) || 0
    let hosting = { local: false }
    if (entry) {
      const providers = await apiGet({ opencode, cwd: os.homedir(), server, allowFree, path: "/api/provider" })
      const provider = (Array.isArray(providers.body) ? providers.body : []).find((p) => p?.id === want.providerID)
      hosting = await selfHosting({ baseURL: provider?.settings?.baseURL, modelID: entry.modelID ?? entry.id })
    }
    if (hosting.forwards && !allowFree)
      log(`${model} is served at ${hosting.host}, on ${hosting.where}, but that server forwards it to ${hosting.forwards}, so it counts as a hosted model.`)
    const refusal = modelRefusal(model, catalog, { allowFree, selfHosted: hosting.local })
    if (refusal) {
      log(refusal)
      return 1
    }
    if (hosting.local)
      log(
        `${model} runs at ${hosting.host}, on ${hosting.where}, so it counts as self-hosted, not a free tier. ` +
          "Marginalia sees only that first hop: if it is a proxy to a hosted model, your data goes wherever that sends it.",
      )
    else if (allowFree && isFreeModel(model, catalog))
      log(
        `${model} is a free model, used because --allow-free-model was given. Your transcripts and memory will be sent to ` +
          `${hosting.forwards ?? "it"}, and its provider may keep them and train on them.`,
      )
  }

  await fs.mkdir(DREAM_DIR, { recursive: true })

  // One dream at a time. A lock whose process is gone is stale.
  const lock = path.join(DREAM_DIR, "lock")
  try {
    const pid = Number(await fs.readFile(lock, "utf8"))
    let alive = false
    try {
      process.kill(pid, 0)
      alive = true
    } catch {}
    if (alive) {
      log(`Another dream is running (pid ${pid}).`)
      return 1
    }
  } catch {}
  await fs.writeFile(lock, String(process.pid))

  const cleanup = []
  try {
    // The repository the plugin keeps, with .dream/ ignored and nothing pending.
    if (!mem("rev-parse", "--git-dir").ok) {
      mem("init", "-q")
      if (!mem("config", "user.email").ok) {
        mem("config", "user.email", "opencode@localhost")
        mem("config", "user.name", "opencode")
      }
    }
    const ignore = (await store.read(path.join(MEM, ".gitignore"))) ?? ""
    const wanted = ["*.tmp-*", ".dream/"].filter((l) => !ignore.split("\n").includes(l))
    if (wanted.length) await fs.writeFile(path.join(MEM, ".gitignore"), `${ignore}${ignore && !ignore.endsWith("\n") ? "\n" : ""}${wanted.join("\n")}\n`)
    mem("add", "-A")
    mem("commit", "-q", "-m", "memory: before dream")
    if (!mem("rev-parse", "HEAD").ok) {
      log("The memory store is empty; there is nothing to dream about.")
      return 0
    }

    const statePath = path.join(DREAM_DIR, "state.json")
    let state = JSON.parse((await store.read(statePath)) ?? "{}")
    const save = async (patch) => {
      state = { ...state, ...patch }
      await fs.writeFile(statePath, JSON.stringify(state, null, 2))
    }
    const asked = options.since ? Date.parse(options.since) : options.days ? now.getTime() - options.days * DAY : null
    if (asked !== null && !Number.isFinite(asked)) {
      log(`Cannot read --since ${options.since}; use a date like 2026-11-01.`)
      return 1
    }

    // What the batches of a dream that has not finished found so far. How far
    // they read is in the state file alone, so without it there is no telling
    // which sessions the findings already cover.
    const findingsDir = path.join(DREAM_DIR, core.FINDINGS_DIR)
    const pending = await readFindings(findingsDir)
    const saved = Date.parse(state.lastRun ?? "")
    if (pending !== null && asked === null && !Number.isFinite(saved)) {
      log(`${findingsDir} holds the findings of a dream that did not finish, but the state file that says how far it read is gone.`)
      log("Pass --since to go on from a date, or delete the findings to start over.")
      return 1
    }

    const db = await openDb()
    if (!db) {
      log("Cannot open the opencode database (set OPENCODE_DB if it is not in the default place).")
      return 1
    }
    cleanup.push(() => db.close())
    // Said, rather than found to be nothing to do: that would also save the
    // store as dreamed, and the first dream would never happen.
    if (!hasSessions(db)) {
      log("The opencode database has no opencode 2 sessions in it. A dream reads those only, not what opencode 1 recorded.")
      return 1
    }

    // Where the window starts: where it was asked to, or where the last dream
    // stopped. With no dream before this one, at the oldest session there is.
    const stopped = Number.isFinite(saved) ? saved : lastDreamMarker(mem)
    const first = asked === null && stopped === null
    const sinceMs = asked ?? stopped ?? oldestSession(db) ?? now.getTime()
    if (asked === null && !Number.isFinite(saved) && stopped !== null)
      log(`The dream's state file is gone; going on from the last dream in the store's history, ${day(stopped)}.`)

    log(`Reading sessions since ${day(sinceMs)}…`)
    const usageSince = Math.min(sinceMs, now.getTime() - DEFAULTS.usageDays * DAY)
    const calls = memoryCalls(db, usageSince)
    const recent = recentSessions(db, sinceMs, { exclude: (s) => s.agent === core.DREAM_AGENT })
    const inWindow = calls.filter((c) => c.at >= sinceMs)
    const chosen = selectSessions(recent, inWindow)

    // Each transcript is rendered here for its size, which the batches are cut
    // by, and again when its batch runs: kept, they would be the whole history
    // in memory.
    const maxBytes = batchBytes({ maxKB: options.maxKB, context })
    const transcriptBytes = Math.min(DEFAULTS.transcriptKB * 1024, maxBytes)
    const sized = []
    for (const s of chosen) {
      const t = renderTranscript(db, s.id, { maxBytes: transcriptBytes })
      if (t) sized.push({ ...s, bytes: t.bytes })
    }
    // The index of the findings so far goes into every batch's prompt, so it
    // takes its room from the transcripts: as the findings grow, a batch holds
    // fewer sessions. Never none: planBatches gives a session that does not fit
    // a batch of its own.
    const room = (files) => Math.max(0, maxBytes - Buffer.byteLength(core.findingsIndex(files ?? new Map()), "utf8"))
    const plan = planBatches(sized, room(pending))
    if (!plan.length) {
      log(`No sessions since ${day(sinceMs)} wrote memory or had anything from the user.${pending === null ? " Nothing to do." : ""}`)
      if (pending === null) {
        // A dry run changes nothing, and where the next dream starts is something.
        if (!options.dryRun) await save({ lastRun: now.toISOString() })
        return 0
      }
    }
    // A dream of one batch reads its sessions and edits the store in one run.
    // A longer one, or one going on from findings already made, keeps what each
    // batch finds apart from the store, and applies it all in a run of its own
    // once the last batch is read.
    let collecting = plan.length > 1 || pending !== null

    // Notes this dream would have checked, had their sessions been readable. A
    // first dream answers for every note there is.
    const indexes = await indexesOf(MEM)
    const sources = [...new Set([...indexes.values()].flat().map((e) => e.session).filter(Boolean))]
    const unchecked = unreadableNotes(indexes, readableSessions(db, sources), first ? "" : day(sinceMs))

    log("")
    log(
      formatHeadsUp({
        first,
        since: day(sinceMs),
        sessions: sized.length,
        writers: sized.filter((s) => s.writes).length,
        bytes: sized.reduce((n, s) => n + s.bytes, 0),
        batches: plan.length,
        largest: Math.max(0, ...plan.map((b) => b.bytes)),
        maxBytes,
        maxBatches: options.maxBatches,
        collecting,
        findings: core.countFindings(pending),
        model: options.dryRun ? undefined : model,
        context,
        unreadable: unchecked.length,
      }),
    )
    if (!options.dryRun && !options.yes) {
      const yes = await askToProceed()
      if (yes === null) log("\nThere is no terminal to ask on, so nothing was run. Pass --yes to go ahead without being asked.")
      else if (!yes) log("Nothing was run.")
      if (!yes) return 1
    }

    // What usage.md needs from the database, read once: how memory has been
    // used is the same whichever run is given it. Globs are checked against
    // every repository any session has worked in, not only this window's: a
    // topic for a project not touched lately is not dead. Main checkouts only;
    // linked worktrees track the same files.
    const loaded = topicInjections(db, usageSince)
    const repos = []
    const seenRepos = new Set()
    for (const dir of knownDirectories(db)) {
      if (!(await exists(dir))) continue
      const repoRoot = store.repoRootFor(dir)
      if (seenRepos.has(repoRoot) || !(await exists(path.join(repoRoot, ".git")))) continue
      seenRepos.add(repoRoot)
      repos.push({ repoRoot, toplevel: repoRoot })
    }
    const filesOf = new Map(
      repos.map((s) => [s.toplevel, (store.git(["ls-files"], s.toplevel) ?? "").split("\n").filter(Boolean).slice(0, 50_000)]),
    )
    const reads = new Map()
    const repoKeys = new Map()
    const sessionsReading = new Set()
    const dirOf = new Map(recent.map((s) => [s.id, s.directory]))
    for (const c of calls) {
      if (c.name !== "memory_read") continue
      sessionsReading.add(c.session)
      const scope = c.input?.scope === "user" || c.input?.scope === "global" ? c.input.scope : null
      let id = `${scope ?? "project"}/${c.input?.file ?? "MEMORY.md"}`
      if (!scope) {
        const dir = c.directory ?? dirOf.get(c.session)
        if (dir) {
          if (!repoKeys.has(dir)) repoKeys.set(dir, core.projectKey((await repoOf(dir)).repoRoot))
          id = `projects/${repoKeys.get(dir)}/${c.input?.file ?? "MEMORY.md"}`
        }
      }
      const r = reads.get(id) ?? { calls: 0, sessions: new Set() }
      r.calls++
      r.sessions.add(c.session)
      reads.set(id, r)
    }
    db.close()
    cleanup.length = 0

    const eligible = new Set(sized.map((s) => s.id))
    const passed = recent.filter((s) => !eligible.has(s.id))
    const today = day(now.getTime())
    // To the millisecond: a run that failed keeps its directory and branch, and
    // the next one may start within the same second.
    const started = now.toISOString().replace(/[:.]/g, "-").slice(0, 23)
    const notChecked = unchecked.length
      ? [
          `Not checked: ${unchecked.length} ${unchecked.length === 1 ? "note" : "notes"} from sessions a dream cannot read ` +
            `(opencode 1 recorded them and nothing converted them, or they were deleted).\n` +
            unchecked.map((n) => `- ${n.file}: ${quote(n.text, 120)} (${n.session})`).join("\n"),
        ]
      : []
    const reports = []
    // A run's report joins the dream's, for .dream/last-report.md.
    const record = async (w) => {
      reports.push(`${w.report}\n\nsession ${w.sessionID}${w.costLine}`)
      await fs.writeFile(path.join(DREAM_DIR, "last-report.md"), `${[...reports, ...notChecked].join("\n\n---\n\n")}\n`)
    }

    // A run's directory: the store checked out on a branch of its own, and the
    // run's inputs beside it. Transcripts are private copies; they go with it.
    const openRun = async (stamp) => {
      const runDir = path.join(DREAM_DIR, "runs", stamp)
      const storeDir = path.join(runDir, "store")
      const branch = `dream/${stamp}`
      await fs.mkdir(runDir, { recursive: true, mode: 0o700 })
      const base = mem("rev-parse", "HEAD").out
      const added = mem("worktree", "add", "-q", "-b", branch, storeDir, base)
      if (!added.ok) {
        log(`Could not check out the store for the dream: ${added.err}`)
        return null
      }
      const removeTree = () => {
        mem("worktree", "remove", "--force", storeDir)
        mem("worktree", "prune")
      }
      return {
        runDir,
        storeDir,
        branch,
        base,
        removeTree,
        // The run came to nothing: nothing of it is kept.
        discard: async () => {
          removeTree()
          mem("branch", "-D", branch)
          await fs.rm(runDir, { recursive: true, force: true })
        },
        // The run is done and what it made is elsewhere.
        done: async () => {
          removeTree()
          mem("branch", "-q", "-D", branch)
          if (!options.keep) await fs.rm(runDir, { recursive: true, force: true })
        },
      }
    }

    // A batch's transcripts and its sessions.md, in a run's directory. `next`
    // is the first session after the batch, when there is one: then the store,
    // which is today's, is ahead of what the batch reads.
    const writeSessions = async (run, batch, { from, next, findings }) => {
      const until = next ? day(batch.sessions.at(-1).updated) : ""
      // Where the next dream starts once this batch is read: at the first
      // session it did not read, so one that shares a timestamp with the last
      // it did is read twice rather than never.
      const marker = next ? next.updated : now.getTime()
      const transcripts = await openDb()
      if (!transcripts) {
        await run.discard()
        log("Cannot open the opencode database (set OPENCODE_DB if it is not in the default place).")
        return null
      }
      await fs.mkdir(path.join(run.runDir, "sessions"), { mode: 0o700 })
      let used = 0
      const included = []
      try {
        for (const s of batch.sessions) {
          const t = renderTranscript(transcripts, s.id, { maxBytes: transcriptBytes })
          if (!t) continue
          used += t.bytes
          await fs.writeFile(path.join(run.runDir, "sessions", `${s.id}.txt`), t.text, { mode: 0o600 })
          const { repoRoot, toplevel } = await repoOf(s.directory)
          const key = core.projectKey(repoRoot)
          included.push({
            ...s,
            transcript: `sessions/${s.id}.txt`,
            bytes: t.bytes,
            repoRoot,
            toplevel,
            projectKey: key,
            projectMemory: `store/projects/${key}/MEMORY.md`,
            projectExists: await exists(path.join(run.storeDir, "projects", key)),
          })
        }
      } finally {
        transcripts.close()
      }
      const skipped = passed.filter((s) => s.updated >= from && (!next || s.updated < marker)).length
      await fs.writeFile(
        path.join(run.runDir, "sessions.md"),
        formatSessions(included, inWindow, { since: day(from), until, skipped, about: core.findingsAbout(findings) }),
      )
      return { included, kb: Math.round(used / 1024), since: day(from), until, marker }
    }

    // usage.md, for the store as a run that edits it finds it.
    const writeUsage = async (run) => {
      const shared = []
      const entries = {}
      for (const scope of ["user", "global"]) {
        const loadedScope = await store.loadScope({ user: path.join(run.storeDir, "user"), global: path.join(run.storeDir, "global") }, scope)
        shared.push(...loadedScope.topics)
        entries[scope] = loadedScope.entries
      }
      const projectDirs = await fs.readdir(path.join(run.storeDir, "projects")).catch(() => [])
      const projects = []
      for (const key of projectDirs.sort()) {
        const loadedScope = await store.loadScope({ project: path.join(run.storeDir, "projects", key) }, "project")
        projects.push({ key, ...loadedScope })
      }
      // Project topics are named by their directory here, as the dream sees them.
      const changedOn = lastChanged(run.storeDir)
      const topics = [...shared, ...projects.flatMap((p) => p.topics.map((t) => ({ ...t, scope: `projects/${p.key}` })))].map((t) => ({
        ...t,
        changed: changedOn.get(`${t.scope}/${t.file}`) ?? "",
      }))
      const sections = []
      // As a session in that repository would see the block.
      const shown = (projectEntries, projectTopics, projectName, relevant) =>
        core.renderBlock({
          userEntries: entries.user,
          globalEntries: entries.global,
          projectEntries,
          projectName,
          topics: [...shared, ...projectTopics],
          relevant,
          now,
        }).sections
      const base0 = shown([], [], "project", new Set())
      const line = (file, s) => `${file}: ${s.total} ${s.total === 1 ? "entry" : "entries"}, ${s.shown >= s.total ? "all shown" : `the first ${s.shown} shown`}`
      sections.push(line("user/MEMORY.md", base0.user), line("global/MEMORY.md", base0.global))
      for (const p of projects) {
        if (!p.entries.length) continue
        const repo = repos.find((s) => core.projectKey(s.repoRoot) === p.key)
        const relevant = repo ? core.relevantTopics(shared, filesOf.get(repo.toplevel), { root: repo.toplevel, home: os.homedir() }) : new Set()
        const s = shown(p.entries, p.topics, path.basename(repo?.repoRoot ?? p.key), relevant)
        // A project's own index and topics take room from the other two.
        const drops = [
          s.user.shown < base0.user.shown ? `user/MEMORY.md shows the first ${s.user.shown}` : "",
          s.global.shown < base0.global.shown ? `global/MEMORY.md the first ${s.global.shown}` : "",
        ].filter(Boolean)
        sections.push(`${line(`projects/${p.key}/MEMORY.md`, s.project)}${drops.length ? ` (in this repository ${drops.join(", ")})` : ""}`)
      }
      const dead = []
      if (repos.length)
        for (const t of topics) {
          if (!t.paths.length) continue
          const globs = t.paths.filter((g) =>
            repos.every((s) => core.deadGlobs([g], filesOf.get(s.toplevel), { root: s.toplevel, home: os.homedir() }).length),
          )
          if (globs.length) dead.push({ file: `${t.scope}/${t.file}`, globs })
        }
      await fs.writeFile(
        path.join(run.runDir, "usage.md"),
        formatUsage({
          since: day(usageSince),
          today,
          sections,
          topics,
          reads,
          loaded,
          dead,
          repos: repos.map((s) => s.toplevel),
          sessionsReading: sessionsReading.size,
        }),
      )
    }

    const dry = (run, what, files) => {
      run.removeTree()
      mem("branch", "-D", run.branch)
      log(`Dry run: no model was called. ${what} are in ${run.runDir} (${files}); delete it when done.`)
      return 0
    }

    // The server must have the dream agent as this version registers it. Asked
    // once, from the first run's directory.
    let agentOk = false
    const ready = async (run) => {
      if (agentOk) return true
      const available = agentAvailable({ opencode, cwd: run.runDir, server, allowFree })
      if (!available.ok) {
        await run.discard()
        log(
          available.why
            ? `Could not ask opencode for its agents: ${available.why}`
            : available.other
              ? "The opencode server is running another version of Marginalia than this command, so the dream would not run as this version means it to. Restart it (opencode service restart), or pass --standalone."
              : `The opencode server has not loaded a Marginalia that can dream. Restart it, or pass --standalone.`,
        )
        return false
      }
      return (agentOk = true)
    }

    // A run's session as opencode recorded it: what it cost, its assistant
    // messages (which model answered each), whether it was compacted, and the
    // tool calls it made. Null when it cannot be read.
    const readBack = async (sessionID) => {
      const d = await openDb()
      if (!d) return null
      try {
        const rows = d.prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant'").all(sessionID)
        return {
          cost: d.prepare("SELECT cost FROM session_v2 WHERE id = ?").get(sessionID)?.cost ?? null,
          messages: rows.map((row) => {
            try {
              return JSON.parse(row.data)
            } catch {
              return null
            }
          }),
          compacted: compacted(d, sessionID),
          calls: toolCalls(d, sessionID),
        }
      } catch {
        return null
      } finally {
        d.close()
      }
    }

    // Runs the model in a run's directory until what it did passes `check`,
    // giving it the chance to fix what fails, then reads its session back to
    // see which model answered. Null when the run cannot be used, which has
    // been said: `lost` is what that costs. A run whose result fails its checks
    // keeps its workspace, to see why; one that opencode could not finish (a
    // provider's usage limit, say) has nothing in it worth keeping, and its
    // session stays in opencode. A run opencode compacted comes back
    // with `compacted` and nothing else of it is used: past that point the
    // model worked from a summary of what it had read, not from what it read.
    /** @returns {Promise<{ compacted: boolean, sessionID: string, costLine: string, report: string, effortNote: string, changed: string[] } | null>} */
    const work = async (run, { prompt, title, verb, check, lost }) => {
      const kept = `Its workspace is kept: ${run.runDir} (branch ${run.branch}).`
      const call = (input) => runAgent({ opencode, cwd: run.runDir, model, server, allowFree, log, ...input })
      log(`${verb}${model ? ` with ${model}` : ""}…`)
      let r = await call({ prompt, title })
      let cost = r.cost
      const sessionID = r.sessionID
      const costLine = () => (cost ? ` · $${cost.toFixed(2)} at list price` : "")
      const failed = async (x) => {
        await run.discard()
        log(`opencode could not finish the run: ${x.errors.join("; ")}`)
        log(`Nothing of it is kept, so ${lost}. Run the dream again to go on from here.`)
        return null
      }
      if (r.errors.length) return failed(r)
      const compactedRun = async () => {
        if (!(await readBack(sessionID))?.compacted) return null
        log(`The model's context filled up and opencode compacted the run, so nothing it did is used${costLine()}.`)
        return { compacted: true, sessionID, costLine: costLine(), report: "", effortNote: "", changed: [] }
      }

      // Its report is how a run is known to have done the work. A model that
      // could not reach its inputs changes nothing and writes none, and that
      // must not pass for sessions that had nothing to show.
      const report = async () => ((await store.read(path.join(run.runDir, "report.md"))) ?? "").trim()
      const checked = async () => {
        const verdict = await check(sessionID)
        if (!(await report()))
          verdict.errors.push("report.md is missing. Write it even when nothing needed changing: without it this run does not count as done.")
        return verdict
      }
      let squeezed = await compactedRun()
      if (squeezed) return squeezed
      let verdict = await checked()
      for (let round = 0; verdict.errors.length && round < DEFAULTS.fixRounds; round++) {
        log(`The result fails ${verdict.errors.length} ${verdict.errors.length === 1 ? "check" : "checks"}; asking for a fix…`)
        r = await call({
          session: sessionID,
          prompt: `What you did cannot be used yet. Fix these, then update report.md if it no longer matches:\n${verdict.errors.map((e) => `- ${e}`).join("\n")}`,
        })
        cost += r.cost
        if (r.errors.length) return failed(r)
        squeezed = await compactedRun()
        if (squeezed) return squeezed
        verdict = await checked()
      }
      if (verdict.errors.length) {
        log(`The dream's result still fails its checks, so ${lost}:`)
        for (const e of verdict.errors) log(`  - ${e}`)
        if (r.text.trim()) log(`The model's last words: ${quote(r.text, 600)}`)
        log(`Its workspace is kept for inspection: ${run.runDir} (branch ${run.branch}).`)
        return null
      }

      // Read the session back: every step must have run on the model asked for.
      // A fallback to another model means the data went somewhere you did not
      // choose, so the result is not used and you are told where it went.
      const recorded = await readBack(sessionID)
      if (!recorded?.messages?.length) {
        log(`Could not read session ${sessionID} back to check which model answered, so the result was not used.`)
        log(kept)
        return null
      }
      const stray = strayModels(recorded.messages, model)
      if (stray.length) {
        log(`Session ${sessionID} was answered by ${stray.join(", ")} as well as ${model}. Your data reached a model you did not choose, so the result was not used.`)
        log(kept)
        return null
      }
      // Not a reason to throw the result away: the data went where you chose, at
      // a different price or care. But it is said, and goes in the report.
      const efforts = strayEfforts(recorded.messages, model)
      let effortNote = ""
      if (efforts.length) {
        effortNote = `Some steps ran at ${efforts.join(", ")} rather than ${variantOf(model) ?? "the model's default"} effort.`
        log(effortNote)
      }
      if (typeof recorded.cost === "number" && recorded.cost > 0) cost = recorded.cost
      return { compacted: false, sessionID, costLine: costLine(), report: await report(), effortNote, changed: verdict.changed }
    }

    // What a run that edits the store did, checked. A topic file it left empty
    // is removed (an index never is), and entries it wrote are given its
    // provenance, so the check sees the store as it would land.
    const storeCheck = (run, before) => async (sessionID) => {
      const after = await snapshot(run.storeDir)
      for (const [file, content] of after) {
        if (!file.endsWith(".md") || file.endsWith("/MEMORY.md") || content.trim()) continue
        await fs.rm(path.join(run.storeDir, file), { force: true })
        after.delete(file)
      }
      for (const [file, content] of after) {
        if (!file.endsWith("/MEMORY.md") || content === before.get(file)) continue
        const stamped = core.stampEntries(content, before.get(file), { date: today, session: sessionID, agent: core.DREAM_AGENT })
        const out = stamped.endsWith("\n") ? stamped : `${stamped}\n`
        if (out !== content) {
          await fs.writeFile(path.join(run.storeDir, file), out)
          after.set(file, out)
        }
      }
      return core.checkDream(before, after)
    }

    // The store as a run left it, onto the live store as one commit, and the
    // next dream set to start at `marker`. False when it could not be applied,
    // which has been said.
    const land = async (run, w, { reviewed, since, marker, unchanged }) => {
      const mark = { lastRun: new Date(marker).toISOString(), lastSession: w.sessionID }
      if (!w.changed.length) {
        await run.done()
        await record(w)
        await save(mark)
        log(`${unchanged}${w.costLine}`)
        return true
      }

      // One commit on the dream's branch, then onto the live store. `Until` is
      // what lastDreamMarker reads if the state file is ever lost.
      const [top = "", ...rest] = w.report.split("\n")
      const title = commitTitle(top) || `review memory against ${reviewed} sessions`
      const body = [
        rest.join("\n").trim(),
        ...(w.effortNote ? ["", w.effortNote] : []),
        "",
        `Dream-Session: ${w.sessionID}`,
        `Dream-Model: ${model}`,
        `Sessions-Reviewed: ${reviewed}`,
        `Since: ${since}`,
        `Until: ${mark.lastRun}`,
      ]
        .join("\n")
        .trim()
      const tree = gitIn(run.storeDir)
      tree("add", "-A")
      const committed = tree("commit", "-q", "-m", `dream: ${title}`, "-m", body)
      if (!committed.ok) {
        log(`Could not commit the dream: ${committed.err}`)
        log(`Its workspace is kept: ${run.runDir} (branch ${run.branch}).`)
        return false
      }

      // Live sessions may have written meanwhile; commit that first, so the merge
      // only ever combines two commits and never touches uncommitted work.
      mem("add", "-A")
      mem("commit", "-q", "-m", "memory: during dream")
      const head = mem("rev-parse", "HEAD").out
      const merged = head === run.base ? mem("merge", "-q", "--ff-only", run.branch) : mem("merge", "-q", "--no-ff", "-m", `dream: merge ${title}`, run.branch)
      if (!merged.ok) {
        mem("merge", "--abort")
        log("The dream conflicts with what sessions wrote while it ran, so it was not applied.")
        log(`It is on branch ${run.branch} in ${MEM}; merge it by hand, or run the dream again.`)
        log(`Workspace: ${run.runDir}`)
        return false
      }
      const sha = mem("rev-parse", "--short", "HEAD").out
      await run.done()
      await record(w)
      await save(mark)

      log("")
      log(w.report)
      log("")
      log(`Applied as ${sha} (${w.changed.length} ${w.changed.length === 1 ? "file" : "files"})${w.costLine}.`)
      log(`Undo: git -C ${MEM} revert ${head === run.base ? "" : "-m 1 "}${sha}`)
      return true
    }

    // Sessions not yet read, oldest first, and the cap a compacted run puts on
    // the next batch's size.
    let remaining = sized
    let cap = Infinity
    let batchesRun = 0

    // One batch and nothing found before it: read it and edit the store.
    if (!collecting) {
      log("")
      const batch = plan[0]
      const run = await openRun(started)
      if (!run) return 1
      const s = await writeSessions(run, batch, { from: sinceMs, next: null, findings: new Map() })
      if (!s) return 1
      await writeUsage(run)
      const prompt = core.dreamPrompt({ mode: "direct", sessions: s.included.length, transcriptKB: s.kb, since: s.since, today })
      await fs.writeFile(path.join(run.runDir, "prompt.md"), prompt)
      if (options.dryRun) return dry(run, "The inputs", "sessions.md, usage.md, prompt.md, sessions/")
      if (!(await ready(run))) return 1
      const before = await snapshot(run.storeDir)
      const w = await work(run, {
        prompt,
        title: `marginalia dream ${today}`,
        verb: "Dreaming",
        check: storeCheck(run, before),
        lost: "it was not applied, and these sessions do not count as read",
      })
      if (!w) return 1
      if (!w.compacted) {
        const landed = await land(run, w, {
          reviewed: s.included.length,
          since: s.since,
          marker: s.marker,
          unchanged: "No changes: the store already holds up against these sessions.",
        })
        return landed ? 0 : 1
      }
      // Too much for one run after all: read it in smaller batches, which keep
      // what they find apart from memory until one more run applies it.
      await run.discard()
      if (batch.sessions.length === 1) {
        log("That was one session, which cannot be cut smaller, so the dream stops here.")
        return 1
      }
      log("Reading these sessions again in smaller batches, and applying what they find once the last is read.")
      collecting = true
      cap = Math.floor(batch.bytes / 2)
    }

    // Each batch reads its sessions and adds to the findings. The store is
    // there to read, and the next dream starts after the batch once its
    // findings are kept.
    let findings = pending ?? new Map()
    const dirs = ["user", "global", ...(await fs.readdir(path.join(MEM, "projects")).catch(() => [])).map((key) => `projects/${key}`)]
    const limit = options.maxBatches ?? Infinity
    let attempt = 0
    while (remaining.length && batchesRun < limit) {
      log("")
      const [batch] = planBatches(remaining, Math.min(room(findings), cap))
      const next = remaining[batch.sessions.length] ?? null
      const total = batchesRun + 1 + planBatches(remaining.slice(batch.sessions.length), room(findings)).length
      const run = await openRun(`${started}-${++attempt}`)
      if (!run) return 1
      const s = await writeSessions(run, batch, { from: batchesRun ? batch.sessions[0].updated : sinceMs, next, findings })
      if (!s) return 1
      if (total > 1)
        log(`Batch ${batchesRun + 1} of ${total}: ${s.included.length} ${s.included.length === 1 ? "session" : "sessions"}, ${s.since}${s.until ? ` to ${s.until}` : " on"}.`)
      const mine = path.join(run.runDir, core.FINDINGS_DIR)
      await writeFindings(mine, findings)
      await fs.writeFile(path.join(run.runDir, core.DREAM_MODE_FILE), "collect\n")
      const prompt = core.dreamPrompt({
        mode: "collect",
        sessions: s.included.length,
        transcriptKB: s.kb,
        since: s.since,
        until: s.until,
        today,
        index: core.findingsIndex(findings),
        next: core.lastFinding(findings) + 1,
      })
      await fs.writeFile(path.join(run.runDir, "prompt.md"), prompt)
      if (options.dryRun) return dry(run, total > 1 ? "The first batch's inputs" : "The inputs", "sessions.md, findings/, prompt.md, sessions/")
      if (!(await ready(run))) return 1
      const had = findings
      const ids = new Set(s.included.map((x) => x.id))
      const w = await work(run, {
        prompt,
        title: `marginalia dream ${today}${total > 1 ? ` (${batchesRun + 1} of ${total})` : ""}`,
        verb: "Reading",
        check: async (sessionID) => {
          const after = (await readFindings(mine)) ?? new Map()
          const back = await readBack(sessionID)
          const opened = back ? readWhole(back.calls, run.runDir, had) : null
          return { errors: core.checkFindings(had, after, { dirs, sessions: ids, opened }), changed: [] }
        },
        lost: "its findings were not kept, and these sessions do not count as read",
      })
      if (!w) return 1
      if (w.compacted) {
        await run.discard()
        if (batch.sessions.length === 1) {
          log("That batch was one session, which cannot be cut smaller, so the dream stops here. The findings so far are kept.")
          return 1
        }
        log("Reading these sessions again in smaller batches.")
        cap = Math.floor(batch.bytes / 2)
        continue
      }
      findings = (await readFindings(mine)) ?? had
      await keepFindings(findingsDir, findings)
      await run.done()
      await record(w)
      const so = state.collected ?? {}
      await save({
        lastRun: new Date(s.marker).toISOString(),
        lastSession: w.sessionID,
        collected: { since: so.since ?? new Date(sinceMs).toISOString(), sessions: (so.sessions ?? 0) + s.included.length, passes: (so.passes ?? 0) + 1 },
      })
      remaining = remaining.slice(batch.sessions.length)
      batchesRun++
      cap = Infinity
      const n = core.countFindings(findings)
      log("")
      log(w.report)
      log("")
      log(`${n} ${n === 1 ? "finding" : "findings"} so far, ${n - core.countFindings(had)} new, kept in ${findingsDir}${w.costLine}. Memory is unchanged.`)
    }

    if (remaining.length) {
      const left = planBatches(remaining, room(findings)).length
      log("")
      log(
        `${left} ${left === 1 ? "batch is" : "batches are"} left, ${remaining.length} ${remaining.length === 1 ? "session" : "sessions"} ` +
          `from ${day(remaining[0].updated)} on. Run it again to go on from there. Memory changes once the last one is read.`,
      )
      return 0
    }

    // Every batch is read. One more run, with every finding whole in its prompt
    // and no transcripts, edits the store.
    log("")
    const all = core.findingsText(findings)
    const allBytes = Buffer.byteLength(all, "utf8")
    if (allBytes > maxBytes) {
      const [have, can] = size(allBytes) === size(maxBytes) ? [`${allBytes} bytes`, `${maxBytes} bytes`] : [size(allBytes), size(maxBytes)]
      log(
        `The findings are ${have}, more than one model run can weigh beside the store (${can}), ` +
          `so nothing was applied. They are kept in ${findingsDir}. A model with a larger context window can take them; ` +
          "--max-kb raises the limit, at the risk of the run being compacted.",
      )
      return 1
    }
    const run = await openRun(`${started}-apply`)
    if (!run) return 1
    await writeUsage(run)
    const so = state.collected ?? {}
    const since = day(Date.parse(so.since ?? "") || sinceMs)
    const prompt = core.dreamPrompt({ mode: "apply", sessions: so.sessions ?? 0, passes: so.passes ?? 0, since, today, findings: all })
    await fs.writeFile(path.join(run.runDir, "prompt.md"), prompt)
    if (options.dryRun) return dry(run, "The inputs", "usage.md, prompt.md")
    if (!(await ready(run))) return 1
    const before = await snapshot(run.storeDir)
    const w = await work(run, {
      prompt,
      title: `marginalia dream ${today} (apply)`,
      verb: "Applying the findings",
      check: storeCheck(run, before),
      lost: "the findings were not applied. They are kept, and the next dream tries again",
    })
    if (!w) return 1
    if (w.compacted) {
      log(`So the findings were not applied. They are kept in ${findingsDir}, and the next dream tries again.`)
      log(`Its workspace is kept: ${run.runDir} (branch ${run.branch}).`)
      return 1
    }
    const landed = await land(run, w, {
      reviewed: so.sessions ?? 0,
      since,
      marker: Date.parse(state.lastRun ?? "") || now.getTime(),
      unchanged: "No changes: nothing in the findings called for one.",
    })
    if (!landed) return 1
    // The findings are in the store now. The last set is kept beside the report.
    const lastSet = path.join(DREAM_DIR, `last-${core.FINDINGS_DIR}`)
    await fs.rm(lastSet, { recursive: true, force: true })
    await fs.rename(findingsDir, lastSet)
    await save({ collected: undefined })
    return 0
  } finally {
    for (const fn of cleanup) {
      try {
        fn()
      } catch {}
    }
    await fs.rm(lock, { force: true })
  }
}
