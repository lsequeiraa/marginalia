# Setup

## Install

```
opencode plugin add opencode-marginalia
```

Then restart opencode. Nothing is written until something is actually worth remembering.

Marginalia needs opencode 2.3 or later.

## The CLI

The `marginalia` command ships in the same package. Run it without installing anything:

```
npx opencode-marginalia inspect
```

or install it once to get a plain `marginalia` command:

```
npm install -g opencode-marginalia
```

It needs Bun or Node 22.5 or later. The agent-facing tools do not.

| Command | |
|---|---|
| `marginalia inspect` | what is loaded for this repository, and what it costs |
| `marginalia why <text>` | which conversation taught a fact, with the command to resume it |
| `marginalia log [n]` | what has been learned, in order |
| `marginalia version` | installed version against the latest on npm |
| `marginalia path` | print the storage directory |
| `marginalia dream` | review memory against recent sessions, see [Dreaming](dreaming.md) |

## Updating

opencode tracks plugin versions itself:

```
opencode plugin check    # report available updates
opencode plugin update   # apply them, then restart opencode
```

`marginalia version` also tells you when a newer release exists, checking npm on demand.

The daily background update check was removed in the opencode 2 port. Its only output was a toast, and server plugins have no way to raise one, because they run in a separate process from the terminal client. `opencode plugin check` covers it properly.

## Upgrading from a two-scope install

Older versions had two scopes, "global" and "project". There are now three: `user`, `global` and `project`.

`global/MEMORY.md` is left exactly as it is and now renders as *Across projects*. Nothing is moved for you, because guessing which of your entries are about *you* would get it wrong. If some are, move them into `user/MEMORY.md` by hand, or re-add them with `#me`.

Note that `#user` used to be a synonym for `#global`. It is now not a prefix at all, so `#user …` saves to the current project with the text intact.

## Server, terminal and app

The package has three parts that run in **different processes**. The memory engine is a server plugin. A `/memory` dialog for browsing the store is a CLI plugin living in the terminal client; it shares no state with the server and reads the memory files itself. The desktop and web app get their own `/memory` window, which the server hands to the app. The app cannot read the files, so the window asks the server plugin for everything.

opencode resolves all three from one package via the `exports` map, so a single install covers them:

```jsonc
// ~/.config/opencode/opencode.json
{ "plugins": ["opencode-marginalia"] }   // -> ./server, ./tui and ./gui-experimental
```

The app window needs opencode 2.6.6 or later. Each browser asks once whether to enable it, listing the one thing it may do: call the server plugin (`server-rpc`). It asks again after an update, because what it trusts is the exact files.

The window opens on an overview: what memory costs each turn, the days it learned something, what changed lately, and which topic files agents used. That last part comes from a log the server half keeps in the store's `.usage/` folder, one line each time a topic file reaches an agent, which git ignores. The first time the window opens, the log is seeded with the last 30 days from opencode's database.

If you run the terminal client against a *remote* server, register the terminal half separately so it stays local:

```jsonc
// ~/.config/opencode/cli.json
{ "plugins": ["opencode-marginalia"] }   // -> ./tui
```

The server half works on its own. Memory itself, the tools and path-scoped loading do not depend on the terminal dialog or the app window.

If `/memory` ever stops appearing, check the `/plugins` dialog. A plugin disabled there stays disabled regardless of config.
