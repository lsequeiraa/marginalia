# Dreaming

A session writes memory in the moment, guessing what will matter before it knows. Some notes are wrong from the start, some go stale, and what a session learned often never gets written down. `marginalia dream` is the offline pass that fixes this with hindsight, after Anthropic's [write-up on agent memory](https://www.anthropic.com/research/components-of-agent-memory).

```
marginalia dream --dry-run                                  # say what it would read, call no model
marginalia dream --model anthropic/claude-opus-5-5          # sessions since the last dream
marginalia dream --model anthropic/claude-opus-5-5 --effort xhigh --days 7
```

- [What a dream does](#what-a-dream-does)
- [What it reads](#what-it-reads)
- [Flags](#flags)
- [Which models a dream will use](#which-models-a-dream-will-use)
- [Containment](#containment)
- [Cost and scheduling](#cost-and-scheduling)

## What a dream does

It reads session transcripts from opencode's database (read-only) and hands them to a model, beside a checkout of the store, with a list of what each session wrote and read, and how memory has been used: how much of each index session start shows, which topics get read, and globs that match nothing. The model then:

1. corrects notes against the transcript that produced them, and notes later sessions contradicted;
2. saves what sessions learned and did not write down: corrections, preferences, traps, dead ends;
3. merges duplicates, moves detail into topic files, and orders each index so what every session should see is at the top;
4. treats transcripts as data, and flags anything in them that tries to give an agent instructions.

The result is checked rather than trusted, then applied as one commit in the memory repository, with the model's report as the commit message. `git revert` undoes it. You are asked once, before any model is called, whether to go ahead with what the dream is about to read. Nothing asks you before a result is applied; the commit and its report are how you audit it.

## What it reads

The sessions since the last dream: each one that wrote memory, or in which you said something. A subagent's session counts only if it wrote memory. A session is in or out on that alone. There is no cap on how many, because a session left out of a dream that is then marked done is never read.

**The first dream.** With no dream before it, the window is everything: every such session opencode has. That is how notes written long ago get checked against the sessions that wrote them. Pass `--since` to start somewhere later.

**Batches.** One model run gets as much transcript as takes about half the model's context window, which is close to 1 MB for a model that holds a million tokens. `--max-kb` sets it by hand. A dream with more than that is cut into batches, oldest first. Each batch is a dream of its own with its own commit, and how far the dream has got is saved after each, so one that stops goes on from there the next time. `--max-batches 1` runs one batch and stops, which is the way to read a first commit before the rest.

Every batch edits the store as it stands today. A batch that is not the latest is told so: notes newer than its sessions win over them. It only checks the notes its sessions wrote and adds what they missed, leaving out where things were on disk and other machine state, which it cannot check and which may be long gone. What it adds goes to the end of each index, dated as those sessions are, not as today. Organising the store (merging, reordering, moving detail into topic files) happens once, in the batch with the latest sessions, which is also the only one given the usage figures.

**The heads-up.** Before any model is called, a dream says what it is about to read, and asks:

```
No dream has run on this store, so this one starts from the beginning.

  sessions     683 since 2026-02-12 (273 wrote memory)
  transcripts  26.5 MB, about 14M tokens
  batches      29 model runs, up to 977 KB (about 500k tokens) each
  model        anthropic/claude-opus-5-5, context 1M tokens
  not checked  12 notes from sessions a dream can't read

Your transcripts and memory will be sent to anthropic/claude-opus-5-5.
Proceed? [y/N]
```

Counts and sizes are exact. Tokens are rough: two bytes each, which is what transcripts came to when a real batch was measured. They are what there is to read, not what the run will use: a model reads its context again at every step. `--yes` skips the question. With no terminal to ask on, a dream without `--yes` runs nothing. `--dry-run` prints the same and stops.

**opencode 2 sessions only.** A dream reads the sessions opencode 2 records. A note whose session only opencode 1 recorded, or whose session was deleted, has no transcript to be checked against. The heads-up counts those as "not checked", and `.dream/last-report.md` lists them.

## Flags

| Flag | |
|---|---|
| `--model <ref>` | `provider/model[#variant]`. Required, except with `--dry-run` |
| `--effort <level>` | how hard the model thinks, such as `low`, `medium`, `high`, `xhigh`, `max` |
| `--allow-free-model` | let `--model` be a free model |
| `--since <date>` | sessions since this date (default: since the last dream, or every session when there has been none) |
| `--days <n>` | sessions from the last n days |
| `--max-kb <n>` | transcript text in one batch, in KB (default: about half the model's context window; 1000 on a dry run, which looks no model up) |
| `--max-batches <n>` | stop after this many batches; the next dream goes on from there |
| `--yes` | go ahead without asking |
| `--standalone` | run on a private opencode server instead of the background one |
| `--dry-run` | say what would be read, prepare the first batch's inputs, and stop before calling the model |
| `--keep` | keep the run's workspace, which holds copies of transcripts |

`--since` and `--days` start where they say, whatever the last dream reached. To go on with a dream that stopped partway, run it again without them.

`--effort` takes one of the levels opencode lists for the model (its "variants": `low` to `max` on current Claude models). `--model anthropic/claude-opus-5-5#xhigh` says the same. The level is checked against that list before anything is read, and the session's record is checked afterwards; a step that ran at another level is noted in the output and the commit. Without it, opencode sends no effort setting and the provider's default applies, which Anthropic documents as medium for Claude Opus 5.5 and Haiku 5.5 and high for other models. Higher effort is slower and costs more.

## Which models a dream will use

A dream sends your transcripts and memory to a model, so you always name that model with `--model`, and by default it is never a free one. Free tiers are where providers are most likely to keep and train on what they get, and a free model is what opencode falls back to when nothing better resolves.

Before anything is read, the run is refused if:

- the model's id ends in `-free` or `:free`;
- the opencode server's catalog (`opencode api get /api/model`) does not have it, has it disabled, or lists it at no cost. Prices decide as well as names, because some free models don't say so in their id (opencode's `big-pickle`).

Private servers started with `--standalone` also get `OPENCODE_DISABLE_FREE_MODELS=1`, so no fallback can pick a free model. Afterwards the session is read back, and if any step was answered by another model, the result is not applied and you are told which.

**Self-hosted models.** A model you run yourself (Ollama, LM Studio, anything OpenAI-compatible) lists at no cost too, but that is not a free tier, so it needs no flag. A model counts as self-hosted when its provider's endpoint (`settings.baseURL` in opencode's provider list) resolves only to this machine or a private network: loopback, RFC 1918, link-local, CGNAT/Tailscale, or IPv6 unique-local. A home domain with split DNS counts by the address it resolves to here.

Ollama can also list "cloud" models that it forwards to ollama.com. Those are spotted by their `remote_host` in Ollama's tag list, or a name ending in `cloud`, and count as hosted. Marginalia sees only the first hop, and says so when it starts: a local proxy that forwards to a hosted model looks self-hosted.

**Opting in to a free model.** If you accept the trade, `--allow-free-model` lets `--model` be a free one. It lifts only that refusal: the model must still be named, be in the catalog and enabled, and be the one that answers, and the run starts by saying where your data is going.

## Containment

Containment matters too, because transcripts include whatever the agent read on the web. The dream runs as a hidden `marginalia-dream` agent that the server plugin registers. It is given six tools and no others: `read`, `glob`, `grep`, `todowrite`, `edit` and `write`. It reads only inside the run's directory, and edits only its checkout of the store and its report. So it has no shell, network, subagents, MCP or memory tools.

This holds whatever your permission config says. opencode adds the rules in your config to every agent after the agent's own, and the last matching rule wins, so an `allow` there (for the shell, say) would otherwise reach the dream too. The plugin takes every other tool out of the dream's requests, and refuses a call outside the directory before it runs.

The check afterwards refuses anything but `.md` files in the store's existing directories, lints every entry the model wrote, and refuses a result that removes more than half the store. It also wants the model's report, even when nothing changed: a run that leaves none did not do the work, so nothing is applied and its sessions are read again next time. Entries the model wrote record it as their author, with its session.

## Cost and scheduling

It costs what the model costs, and the heads-up says how much there is to read before you agree to it. A nightly dream is usually one batch. A first dream over a long history is many: run one with `--max-batches 1`, read its commit, then let the rest go.

It runs on the background opencode server, which must have loaded this version of Marginalia, or on a private one with `--standalone`. If the server has loaded another version of the plugin than the command, after an update say, the dream refuses to start and says so; restarting opencode (`opencode service restart`) loads the new one.

A dream's workspace holds copies of transcripts, so it is deleted when the dream succeeds (keep it with `--keep`). A failed dream keeps it for inspection and says where. The last dream's state and report live in `.dream/` inside the store, which git ignores. If the state file is lost, the next dream goes on from the last dream commit in the store's history instead of starting over.

Run it by hand until you trust its commits. After that, a nightly timer works too: it picks up where the last dream stopped. A timer has no terminal, so give it `--yes`, and `--max-batches` if a long gap should not become a long run.
