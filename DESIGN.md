# Design of context-shaver

The details behind the [README](README.md).

## Running

```bash
bin/claude-via-shaver [claude args ...]
```

`bin/claude-via-shaver` starts the proxy if nothing is listening on its port,
then runs `claude` with `ANTHROPIC_BASE_URL` pointing at
it. The proxy is left running for later sessions, with its output in
`proxy-data/proxy.log`. It starts the proxy with the repo's `policy.local.json` (see
[Policy](#policy)), logging as its `log_step_events` says (see [Logs](#logs)). It also sets `ENABLE_TOOL_SEARCH=true`
where it isn't set: Claude Code turns its tool search off when the base URL
isn't Anthropic's, and every tool's definition then goes on every request
(about 26k more tokens). A value already set is kept, so Claude Code searches
for tools as it would without the proxy. `auto:N` turns the search on only if
the tools it could defer reach N% of the context window, decided when a
conversation starts and kept for it, so on a 1M window `auto:10` keeps it off.
With the search off, shaver can defer no tools either; `shaver info` warns of
it. The value as the user had it (`''` where unset) goes in the launch values,
and each conversation's journal records it as `toolSearchEnv`, logging on or
off.

The proxy can't see the window Claude Code compacts at, so it works the window
out itself, and where the two differ, with the proxy's larger:

1. `before_autocompact_rules` (server.ts) never fires: it waits for the
   prompt to come near the proxy's limit, and Claude Code compacts well before,
   so its compaction request reads the whole untrimmed prompt.
2. shaver info's cost without the shaver (cost.ts) lets that prompt grow past
   where it would really have compacted, so every request after is priced
   against a prompt that never existed and the savings are overstated.
3. The backtest compacts each row at the journaled limit, and overstates the
   same way.
4. shaver info's Context Window line is wrong, with nothing saying so.

With the proxy's smaller, the forced trim fires too early and keeps firing, and
the cost without the shaver is understated.

To agree across model and harness releases without a shaver release for each,
the proxy guesses the window: a name that ends in a separator and a size
(Claude Code's `[1m]` and `[2m]`, `-2m`, `.200k`) has that window, ahead of the
model's family, as a size named in the model is most likely its real one;
`CLAUDE_CODE_DISABLE_1M_CONTEXT` turns off sizes of 1M or more. Claude Code
gives a Claude model its release doesn't recognize a 200K window (Fable 5.2 on
2.1.319 or before), so the two differ there until Claude Code is updated. The
launcher doesn't set `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to close that gap: a
value set for every unrecognized model would go stale, and on a new model
smaller than it, Claude Code would compact too late and the API refuse the
prompt, where 200K only compacts early.

If the proxy can't be started (Node can't be installed, say, or its port is
taken by something else), `claude-via-shaver` says so, pauses 3 seconds for it
to be read, and runs `claude` without it, as it would run with no proxy; the
other launchers do the same. A base URL that points at the proxy, inherited
from a session run through it, goes back to the gateway it chains to, or is
dropped when there is none.

To pick up changes to the proxy's code, restart it:

```bash
bin/run-proxy --restart
```

Sessions running through it carry on with their next request. The new proxy
keeps the old one's `--log` or `--no-log`, if it was started with one; pass
either to choose. To drop one and go back to the policy's `log_step_events`,
run `bin/run-proxy --stop`, then `bin/run-proxy`. To stop it,
run `bin/run-proxy --stop`. `bin/run-proxy --update` fast-forwards the repo to
its upstream (fetch, then `merge --ff-only`, so no `pull.*` setting applies)
and restarts the proxy the same way, but only if the proxy then runs a
different commit from the checkout. If the repo has local changes in the way or
has diverged, it stops with git's error and leaves the proxy running.

`bin/run-proxy`, and so each wrapper, asks a proxy already on the port which
repo and commit it runs from. One from another repo is restarted from this one,
keeping its logging flag in the same way. One from this repo at another commit (a
pull without `--update`, say) is left running, since a restart would cut off a
reply another session is streaming, with a notice to run `--restart` or
`--update`. Uncommitted edits don't count.

`--when-idle`, with `--restart`, `--update` or `--stop`, has the old proxy
drain first, so no reply or summary fork is cut off: it answers new requests
`503` with `Retry-After: 5`, starts no summary fork, and exits once nothing it
started is still open; then the new one starts. Claude Code and Codex both
retried through a 3-minute drain this way (Codex gave up after 95s with
`Retry-After: 1`). A proxy still busy after 2 minutes is stopped anyway, and
one from before draining is stopped at once. Without an action, `--when-idle`
restarts a proxy at another commit of this repo that way, rather than warning.
A request is open until the proxy is done with it, so one whose client left
mid-reply is still read to its end and journaled before the exit.

`SHAVER_PRELAUNCH` names a program `claude-via-shaver` and `codex-via-shaver`
run first, as `"$SHAVER_PRELAUNCH" --prelaunch claude` (or `codex`), so a
checkout that sessions launch from through an alias or link can update
itself: the program may move the checkout and run `run-proxy --when-idle`,
and a launcher whose checkout it moved runs again, once, from the new one. The
launch waits for it, up to 2 minutes while another session finishes a reply,
so it should return quickly otherwise; one that fails fails no launch.

A command that never reaches the model runs the CLI as it is, with no
prelaunch, no proxy started and no base URL added: `--version`, `--help`, and
the subcommands that manage plugins, MCP servers (but `mcp serve`), sign-in
and the install. A wrapper may run these for its own setup before each
session, with a time limit; a prelaunch killed mid-restart would leave no
proxy. Claude Code's command must be its first argument, and Codex's may
follow only `-c` options; any other launch goes through the proxy.

Whether or not requests are
logged, every 4xx or 5xx answer from the upstream goes to `proxy.log` by its
shape: the error's type, code and the parameter it names, and its length. Its
message stays out, since it can quote the request; with requests logged, the
step events have the whole body.

`bin/run-proxy` starts the proxy under `bin/watch-proxy`, in a session of its
own, so a launcher cleaning up its process group doesn't take it down. Each
run's start, readiness (with version), stop or drain asked, and exit (its code
or signal, even SIGKILL) go to `proxy-data/proxy-lifecycle.jsonl` under a run
ID, with request logging on or off, and its readiness with whether a flag or
the policy set that; process metadata only. A run with no exit
line lost its watcher too. The watcher doesn't restart the proxy.

The port is 18787, or `SHAVER_PORT` if set; `bin/run-proxy`, every wrapper and
`scripts/backfill-suggestions.ts` read it, so set it once (say in your shell
profile) to move them all. When another program already has the port, the
proxy and `bin/run-proxy` stop with "port N is in use by another program. Set
SHAVER_PORT=NNNN to an available port number." `bin/run-proxy` takes something
on the port that doesn't answer the proxy's `procinfo` request to be another
program, and leaves it alone. A session started on the old port keeps using it, so moving
the port leaves running sessions on the old proxy until it stops.

Claude Code cannot reach the API while the proxy is down, so a session started
this way fails if the proxy is stopped.

To run the proxy by hand (Node 24 or newer runs the TypeScript directly):

```bash
bin/node-wrapper src/server.ts [options]
ANTHROPIC_BASE_URL=http://127.0.0.1:18787 claude
```

It works with a claude.ai login as well as an API key: the proxy forwards the
headers as they come.

### Node

`bin/node-wrapper` runs Node with the arguments given, as `node` would: one
installed under `proxy-data/node` if there is one, else the `node` on the PATH
if it is 24 or newer. Otherwise it installs `node@24` there with npm first, so
every run from the checkout uses it from then on. Where npm's registry is
blocked, as behind some corporate proxies, it lists the `registry=` lines of
the `.npmrc` files it finds on the machine, each with its file, and on a
terminal asks which to install from; it uses none unasked. Setting a registry
npm can reach (`npm config set registry <url>`) avoids the question, and so
does `SHAVER_INSTALL_DEPS=1`: with that set, it asks nothing and tries each
listed registry in turn. Being a variable, it reaches the install through
`claude-via-shaver`, `codex-via-shaver` and any wrapper that runs them.
Deleting `proxy-data/node` makes the next run install the newest 24.x.
`bin/run-proxy` starts the proxy through it.

Node's `fetch` ignores `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` unless
`NODE_USE_ENV_PROXY=1` is set, where curl, git, pip and most other tools
follow them. So where one of them is set, as on a machine that reaches the
internet only through a proxy, `bin/node-wrapper` sets `NODE_USE_ENV_PROXY=1`
for the Node it runs. A `NODE_USE_ENV_PROXY` already set is left as it is, so
`NODE_USE_ENV_PROXY=0` keeps them off. Whenever it is on, `localhost`,
`127.0.0.1` and `[::1]` go into `NO_PROXY`, since Node doesn't leave loopback
out on its own. The proxy's calls out then go through that proxy, as the
client's own would without context-shaver: the price feed's, and the API's
when the upstream is reached that way; an upstream on loopback, as a local
gateway, is reached directly. An upstream to reach directly otherwise, as a
gateway on the internal network, goes in `NO_PROXY` by name or exact IP:
Node ignores CIDR ranges there (`10.0.0.0/8`), which curl and Codex match.

Where `node` and `npm` are a version manager's shims (nodenv, asdf, mise),
they pick the version by the directory they run in, and a `.node-version` there
may name one not installed. So a `node` that fails from the caller's directory
is tried again from the checkout's, npm runs from there, and the Node found runs
by its own path, from the caller's directory. npm so reads the user's own
`.npmrc` but not the caller's project's. An npm that can't run at all is
reported as that, with no registries offered.

| Option | Default | |
| --- | --- | --- |
| `--port` | `18787` | Listens on 127.0.0.1 only. The scripts pass `SHAVER_PORT` here ([above](#running)) |
| `--upstream` | `https://api.anthropic.com` | For requests that don't name one ([below](#when-the-model-is-already-proxied)) |
| `--dir` | the repo's `proxy-data/` | Where `state/` and `logs/` go |
| `--policy` | the repo's policy files | The policy file to use, taken whole (format documented below). If not specified, the repo's `policy.local.json` over `policy.org.json` over `policy.stock.json` (see [Policy](#policy)) |
| `--log-step-events`, `--no-log-step-events` | the policy's `log_step_events` | Write the log ([below](#logs)), or don't, whatever the policy says |
| `--no-price-feed` | (the feed is on) | Don't check LiteLLM's prices ([below](#the-price-feed)); a `models.remote.json` already written stays in use until it's deleted |
| `--cache-ttl-seconds` | `3600` | The longest cache TTL; a request's breakpoints or its model can make it shorter. Lower it only to test the cold path |

With `SHAVER_MODE=passthrough` set when it starts, the proxy sends every
request on byte for byte as it came, compressed or not, and passes its answer
back as it came, to measure the unshaved path, such as a benchmark's baseline,
with exact counts. Nothing is trimmed, marked with a breakpoint, resent, forked,
frozen or warned of, and `shaver` commands go to the API unanswered. The policy
file is neither read nor written, nor is `state/`, unless gateway headers are
asked for: then each request is read before it's sent, for its session and
model, and the report queue and each conversation's request IDs are kept in
`state/` as when shaving. As no policy is read, only `--log-step-events`
turns the log on here. With it, each request the API
answers or refuses is logged as a `passthrough` line: its messages whole,
with its usage, or the API's error, and its internal `id` when it has one.
Any other value of `SHAVER_MODE` stops the proxy at start. `bin/run-proxy
--restart` doesn't keep the mode: the proxy it starts shaves unless
`SHAVER_MODE` is set where it runs.

### When the model is already proxied

If `ANTHROPIC_BASE_URL` is already set when `claude-via-shaver` runs, say to a
company gateway, context-shaver goes in front of it rather than replacing it.
Claude Code's base URL becomes `http://127.0.0.1:18787/harness/claude/via/<upstream>`, the
upstream's base URL percent-encoded as one path segment, and
the proxy sends that session's requests there with the prefix stripped
(`src/via.ts`). The upstream may be `http` or `https`, and may have a path of
its own. One proxy serves sessions behind different upstreams; requests with no
`/via/` go to `--upstream`, and a `/via/` that doesn't name an `http(s)` base URL
is refused, never sent there instead. A base URL already through this proxy, as
a teammate session inherits, is left as it is.

Some setups set the base URL only after `claude` starts: a wrapper installed as
`claude` that runs its own proxy for each session, on a new port each time, and
then runs Claude Code. A launcher run before it can't see that URL, and the
wrapper replaces the one it's given, so context-shaver would be bypassed.

If the wrapper can run a command in front of the binary it chooses, as `nice`
or `caffeinate` run one, that is the way to use it: give it
`claude-via-shaver --run` (or `codex-via-shaver --run`, or
`opencode-via-shaver --run`). Run as `<launcher> --run <binary> <args>`, the
launcher runs exactly that binary, in place of finding one itself, and chains
to the base URL the wrapper set, as above. The wrapper keeps choosing,
fetching and checking the binary, so nothing here needs to know where it keeps
them, or to keep a release from being removed while it runs:

```bash
export <WRAPPER_RUN_VIA_VAR>="$HOME/context-shaver/bin/claude-via-shaver --run"
claude [claude args ...]
```

`--run <binary>` must come first, and every argument after the binary is the
binary's, passed on as it is. It wins over
`SHAVER_REAL_CLAUDE_LOCATIONS` and over the shell's `claude`, and as the binary
is named, a launcher run again from a session it started, as a teammate's is
through the wrapper, isn't taken for a loop. It works without a wrapper as
well: `alias claude='claude-via-shaver --run ~/.local/bin/claude'`.
Use one way or the other, not both: a wrapper told to run `claude-via-shaver`
as its binary and also to run its binary via `claude-via-shaver --run` would
run the launcher through itself.

If the wrapper can't run a command in front of its binary but lets you choose
the binary it runs (often an environment variable naming its path), give it
`claude-via-shaver` itself: run by the wrapper, it
sees the base URL the wrapper set and chains to it, as above. Tell it where the
real Claude Code is with `SHAVER_REAL_CLAUDE_LOCATIONS`: paths or globs of
versioned installs, separated by colons, as on `PATH`. The first with a match is
taken, and of a glob's matches the newest:

```bash
export SHAVER_REAL_CLAUDE_LOCATIONS='~/path/to/claude-code-*:~/other/claude'
export <WRAPPER_BINARY_VAR>=~/context-shaver/bin/claude-via-shaver
claude [claude args ...]
```

Without `SHAVER_REAL_CLAUDE_LOCATIONS` it would run `claude`, the wrapper,
which would run it again; it notices and stops with an error instead. With it
set, start sessions through the wrapper, as above: `claude-via-shaver` run
directly would skip the wrapper and whatever it sets up.

`codex-via-shaver` chains the same way, with `SHAVER_REAL_CODEX_LOCATIONS`.
A Codex wrapper sets its gateway with `-c` flags rather than the environment:
`model_provider` and that provider's `base_url`. When the arguments name a
provider, `codex-via-shaver` keeps it and its other settings, puts the proxy's
`/harness/codex/via/<upstream>` in its `base_url`, and turns off its
WebSockets; with a provider but no `base_url` to chain to, it stops with an
error.

```bash
export SHAVER_REAL_CODEX_LOCATIONS='~/path/to/codex/*/codex-<target>'
export <WRAPPER_BINARY_VAR>=~/context-shaver/bin/codex-via-shaver
codex [codex args ...]
```

Only a provider in the arguments is chained to; `codex-via-shaver` doesn't read
Codex's `config.toml`. With none in the arguments, it gives Codex its own
provider, straight to ChatGPT, and as `-c` flags win over `config.toml`, a proxy
set only there is bypassed, not chained to. To chain to one, name it in the
arguments, with its `base_url`:

```bash
codex-via-shaver -c model_provider=<name> \
  -c 'model_providers.<name>.base_url="<its base URL>"' [codex args ...]
```

A wrapper may also want the files a Codex install has beside Codex, beside the
binary it is given. `codex-via-shaver --stand-in` makes one with them: in
`proxy-data/stand-in/`, links to all beside the Codex that
`SHAVER_REAL_CODEX_LOCATIONS` finds, with Codex itself a script that runs
`codex-via-shaver` with that Codex. It prints that script's path, for the
wrapper to be given instead:

```bash
export SHAVER_REAL_CODEX_LOCATIONS='~/path/to/codex/*/codex-<target>'
export <WRAPPER_BINARY_VAR>=$(~/context-shaver/bin/codex-via-shaver --stand-in)
codex [codex args ...]
```

Its path depends only on `SHAVER_REAL_CODEX_LOCATIONS`, not on the install
found, so it can be printed once, where the variable is set. Its links are made
again for the newest install each time it is made or run. A wrapper that
fetches a newer install and then looks beside the stand-in sees the previous
install's files on that first launch. A Codex that is itself a link (as npm's
and Homebrew's are) is followed to its install, but the directories above it
are kept as matched, so through a `current` link that a deploy tool swaps to
each new release, the links follow each release without being made again.
Only a name the new release lacks dangles, until the next launch removes
it. Each link is replaced by a rename, never removed first, from a directory
of its own beside them, and only links to names the install lacks are
removed, so a launch while another relinks finds every file, from one install
or the other.

While it runs, Codex keeps starting helper programs from its own directory
(with links followed), so a deploy tool that removes an old release can leave
a running Codex without them. Where the tool keeps a release while a shared
`flock(2)` is held on a file in it, `SHAVER_REAL_CODEX_LOCK` names that file,
and `codex-via-shaver` runs Codex from the release's own directory, with the
lock held by a process of its own until Codex exits, so nothing Codex starts
inherits it. A stand-in made with it set keeps it, as it does
`SHAVER_REAL_CODEX_LOCATIONS`; one made without it uses whatever its caller
has, since an empty one kept would override that until the stand-in is made
again:

```bash
export SHAVER_REAL_CODEX_LOCATIONS=~/path/to/releases/current/codex
export SHAVER_REAL_CODEX_LOCK=<lock file name>
```

A release it can't lock, as one being removed, is looked up again; one with no
such file, or a host without `flock(1)`, runs Codex as found.

The proxy serves only requests whose `Host` is `127.0.0.1` or `localhost`.
Since a request can name any upstream, a web page that reached the proxy by DNS
rebinding (which sends the page's own domain as `Host`) could otherwise read
whatever it had the proxy fetch from your network.

## Protocols

The proxy speaks Anthropic's Messages protocol (`/v1/messages`, Claude Code),
OpenAI's Chat Completions (`…/chat/completions`, OpenCode) and OpenAI's
Responses (`…/responses`, Codex); the request's path picks which
(`src/protocol.ts`). The trim, the policy, the cache model and the journal work
on one message model, the Messages shape (`src/items.ts`). A protocol turns its
requests into that and back (`src/messages.ts`, `src/chat.ts`,
`src/responses.ts`), and supplies what only it knows: what a response's usage
is and when its answer is complete, and how an answer made here looks.

What a request holds depends on three things apart. The protocol decides how
it is read and written. The model and its provider decide what the cache does
and what it costs ([Models and prices](#models-and-prices)). The harness, the client sending it,
decides what the conversation is made of (`src/harness.ts`): its tools'
names and the inputs that can be stubbed, which tool runs shell commands, its
system prompt's sections, and its session's ID. OpenCode speaks all three
protocols, to any of their models, and its tools are its own on each.

A wrapper names its harness in the base URL, `/harness/<name>` before any
`/via/` (`claude`, `codex` or `opencode`). Without one, the harness is the one
whose own headers the request sends (`x-claude-code-…`, `x-codex-…`,
`x-opencode-…`): each sends them on purpose, to name itself and its session,
so they are not a guess from what its requests happen to look like. With
neither, the harness is unknown, and the core trims with no conventions: no
inputs stubbed, the system prompt one section. A `/harness/` that names none
is refused.

The conversation ID is the clearest thing a harness supplies: the core needs
one per conversation, the same on all its requests and on no other's, and
keys state, journals and logs on it. Claude Code's comes from its session and
agent IDs, OpenCode's from `x-opencode-session-id`, Codex's from
`prompt_cache_key` or the `session-id` header (What it trims).

A Chat Completions or Responses request is rebuilt only where the core changed
it: every message, item and block it left is sent as it came, since the cache
matches bytes. Chat Completions streams are asked for their usage
(`stream_options.include_usage`), which is otherwise left out.

The core's terms are the Messages protocol's: a request is a list of
*messages*, each a role and a list of content *blocks*, and an error locates a
block as `messages.<m>.content.<b>`. OpenAI's differ. A Chat Completions message
holds content *parts*. A Responses request's `input` is a flat list of *items*,
of which a `message` is one type: reasoning, a tool call and its output are
items beside it, not blocks inside one. So a message's number in the logs is
the core's, and on Responses one message can be several items.
`src/responses.ts` maps them:

| Responses items | Core message |
|---|---|
| leading developer and system messages, `additional_tools`, Codex's environment and AGENTS.md messages | the system (tools join `tools`) |
| a user `message` | a user message, a block per part (`input_text` → `text`) |
| a run of `reasoning`, assistant `message` and `*_call` items | one assistant message: `thinking`, `text`, `tool_use` |
| a run of `*_call_output` items | one user message of `tool_result` blocks |
| `tool_search_call`, `tool_search_output` | `tool_use`, `tool_result` of `tool_reference` blocks |
| any other item | a message of its own, an `item` block holding it |

```
input items                          core messages
0 message (user) "fix the bug"   →   0 user: text
1 reasoning                      ┐
2 function_call  read_file       ├→  1 assistant: thinking, tool_use, tool_use
3 function_call  grep            ┘
4 function_call_output           ┐
5 function_call_output           ┘→  2 user: tool_result, tool_result
```

Each message keeps the items it was made from, each block its item and part,
and each call and output its `call_id`. Rendered back, a message the core left
is its items as they came; one whose text alone changed keeps its item's other
parts and fields; one it changed otherwise is rebuilt block by block, each
block back in its item, a stubbed call or output as its item with only
`arguments` or `output` new, and text the core made (a record) a new `message`
item. When the usage counts each item (`attribution`, by item ID), a message's
tokens are its items' counts added up.

After a compaction Codex sends the
first prompt first, then the compaction and those messages, so they are system
messages, kept in their place: the stats read them by Codex's headings and
count them as base, and the compaction as conversation, and a message the core
changes (a skill list shortened) is sent with its new text.

A client may hang up once its answer is complete, before the stream's last
bytes: Codex does. That isn't an interruption, so the proxy keeps reading the
stream for the usage (`UsageReader.done`).

The cache differs too. Messages marks breakpoints; OpenAI and Chat Completions
providers cache each request's prefix themselves and read the longest part of it within
the model's lookback of the new request's end, with writes priced as input. The
lookback counts user or tool-result runs (20 on GPT-5.6), or input items where
the model's `lookbackCounts` says so, as luna's, sol's, terra's and astra's do. `positionsOf` models that
as one breakpoint at the end, which is the request's one entry: only where a
request ended, not at each user message's end. Summary forks work on both: each
protocol builds its own summary fork request and reads its answer. Messages
and Responses requests get anchor breakpoints, placed differently ([When the
applied clock moves](#when-the-applied-clock-moves)); Chat Completions
requests get none. Tool deferral works in Claude Code, whose
`ToolSearch` loads deferred tools, and in Codex with an API key, where the
proxy adds a `tool_search` tool the backend runs. Codex answers searches only
for the tools it deferred, and ChatGPT's backend, which Codex signed in with
ChatGPT uses, runs none itself, so there nothing is deferred; tools can only be
dropped.

`bin/opencode-via-shaver` and `bin/codex-via-shaver` run OpenCode and Codex
through the proxy as `claude-via-shaver` runs Claude Code, leaving their
configs alone. OpenCode reaches it through `/via/` with each provider's base
URL (OpenRouter's is `/via/https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1`; OpenAI's
and Anthropic's are set the same way), in `OPENCODE_CONFIG_CONTENT`, which
OpenCode merges over its config, after merging the user's own
`OPENCODE_CONFIG_CONTENT` under it (left out, with a warning, if it isn't
JSON). Its background service doesn't read that, so
the TUI, `run` and `mini` get `--standalone`. Through OpenAI it uses Responses
and tries a WebSocket first, which the proxy refuses with 426; through
Anthropic it uses Messages. Codex keeps its own OpenAI provider, given the
proxy's address with `-c openai_base_url=...`, so it runs as it does without
the proxy: a provider of the proxy's own would get a custom provider's
defaults, which compact locally where Codex's compacts remotely. The proxy
answers its first WebSocket with 426, so it goes straight to HTTP (a refusal
passed on as the backend's 405 cost ~8s of retries), and reads the bodies it
compresses with zstd, sending them on uncompressed. To send every Codex
session through the proxy, put the address in `~/.codex/config.toml` instead:

```toml
openai_base_url = "http://127.0.0.1:18787/harness/codex/via/https%3A%2F%2Fchatgpt.com%2Fbackend-api%2Fcodex"
```

## Policy

The policy is layered, as the model files are: `policy.local.json` over
`policy.org.json` over `policy.stock.json`, all in the repo root. The repo
tracks only the stock file. The org file is optional, a company's defaults.
The local file is yours; when the proxy starts and there is none, it makes an
empty one (`{}`), so the policy in effect is the stock one, and later changes
to the stock policy reach you. Both are ignored by git.

An org or local file that can't be read or merged, such as one a newer shaver
wrote in a form this one doesn't know, is left out, the proxy runs on the
files below it, and the startup log and `shaver info` name it and why; it's
left as it is, and `shaver optimize` and the backtest refuse to run. The model
files are layered the same way. A `models.remote.json` that can't be read is
deleted at startup and downloaded again on the first check, tried once.

Objects merge key by key, at any depth. A list replaces the list below it
whole, never spliced, since rules are tried in order and some only work
together: a local `file_read_calls` hides the org's and stock's, and a local
`claude` tool list hides the lower ones' `claude` list but not their `codex`
one. A key left out takes the layer below's value; `[]` turns a list off.
So put in `policy.local.json` only what you want to differ, each list whole.
Each file is checked as it's read, an error naming the file, and the merged
policy is checked whole. To go back to the default, make the local file `{}`
and restart the proxy (`bin/run-proxy --restart`). A `--policy` file is the
whole policy and used alone, with no layers.

Before 2026-12-02 the local file was a whole copy of the stock policy (named
`policy.json` before 2026-12-01). When the proxy starts with one, it rewrites
it as only what differs from the layers below, a list it left out being `[]`,
so an unchanged copy becomes `{}`; the policy in effect is the same. The old
text is kept beside it as `policy.local.json.old`.

The policy file has three sections: `conversation_shaver_rules` for the parts
of the conversation, `tool_shaver_rules` for the tools and
`skill_shaver_rules` for the skill list. A file in an older form (the part
rules and thresholds at the top level, `tool_list`, `tools_not_deferred`,
`skill_list`, part rules timed by `on` and `wait`) is rewritten in this one
when the proxy starts, the old text kept beside it as `policy.local.json.old`.

`conversation_shaver_rules` gives each kind of part a list of rules. A rule is
due once its item's request or turn is among the completed ones, leaving out
the latest few: `"eligible_after": "4 requests"` or `"eligible_after": "1 turn"`, the unit read
singular or plural whatever the count. `"eligible_after": "20000 tokens"` keeps the
latest 20000 tokens of the kind: a rule is due to an item of a completed
request once the items of its kind after it in completed requests hold that
many tokens. Thinking counts at the tokens it billed, as the proxy recorded
them (`thinking` in a session's state), and a Codex tool call, with its output,
at the tokens Codex counted for it (`calls`); other parts at 0.39 tokens a
character.
Like any rule, it only makes an item eligible; the cache gate still decides
whether trimming it pays. The strongest due rule wins, drop over stub. Every
key must be listed; an empty list (`[]`) means the kind is never trimmed, and
a key left out is an error. A kind's key is its only rules: no key falls back
on another.

The harness's notes that restate part of the current state (`notes.ts`,
`latest`: the token counter, the date, an environment update) need no rule. One a
newer note replaces goes once the request holding its replacement is completed
at the clock, so only with a move a trim pays for or on a cold cache, and it
stays gone.

A note about a file (`file_note`: one changed on disk, or read before a
compaction) goes by `file_read_calls`'s drops, and a background task's output
(`task_output`) by `shell_calls`'s. Only drops by requests or turns apply: a note has no call to stub
and no token count of its own. Other notes are kept.

A user message holding nothing but notes that are due can't be dropped, since
that could put a system message where the API refuses one. Its content becomes
a stub instead (`[CULLED N B FROM CTX]`, a string if it was one), so the policy's
drop becomes a stub where a drop can't be made, with no stub rule of its own.
A system message left empty goes.

```json
{
  "conversation_shaver_rules": {
    "file_read_calls": [
      { "action": "stub", "eligible_after": "1 request" },
      { "action": "drop", "eligible_after": "10 requests" }
    ],
    "file_edit_calls": [{ "action": "drop", "eligible_after": "4 requests" }],
    "shell_calls": [{ "action": "drop", "eligible_after": "4 requests" }],
    "web_calls": [{ "action": "drop", "eligible_after": "2 turns" }],
    "skill_calls": [{ "action": "drop", "eligible_after": "0 turns" }],
    "tool_search_calls": [],
    "other_tool_calls": [{ "action": "drop", "eligible_after": "4 requests" }],
    "reasoning": [
      { "action": "drop", "eligible_after": "0 turns" },
      { "action": "drop", "eligible_after": "20000 tokens" }
    ],
    "user_and_assistant_text": [
      { "action": "summary", "eligible_after": "15000 tokens" },
      { "action": "memoir", "eligible_after": "15000 tokens" }
    ]
  }
}
```

| Kind | Item | Actions |
| --- | --- | --- |
| `file_read_calls` | A call that shows a file (`Read`; shell `cat`, `sed -n`, `head`, …), or a file Claude Code restores | `stub`, `drop` |
| `file_edit_calls` | A call that changes a file (`Edit`, `Write`, `apply_patch`; shell `sed -i`, `tee`, a write into a file) | `stub`, `drop` |
| `shell_calls` | Any other shell command, and a search or listing (`Grep`, `Glob`) | `stub`, `drop` |
| `web_calls` | A web fetch or search (`WebFetch`, `WebSearch`, `web_search`) | `stub`, `drop` |
| `skill_calls` | A `Skill` call, its result and the skill's body beside it | `stub`, `drop` |
| `tool_search_calls` | A `ToolSearch` call and its result | `drop` |
| `other_tool_calls` | Any other tool call with its results (subagents, MCP tools, todo lists, …) | `stub`, `drop` |
| `reasoning` | An assistant message's thinking blocks | `drop` |

The logs keep the kinds' internal names (`tool`, `command`, …) and name these calls and results the same way, as
`toolCalls:skill` and `toolResults:tool_search`. The groups are sorted as the
logs sort them (`src/tool-groups.ts`); a token rule counts all tool calls'
tokens, whatever their group.

When a skill is invoked again, Claude Code sends a note beside the result in
place of the body, or before it; the note goes with the skill.

A stubbed skill keeps its call, its result (which only names it) and the first
line of its body, `Base directory for this skill: <path>`; the rest of the body
is stubbed. The model can still read the skill's files, or invoke it again for
the body. A skill loaded by slash command has no `Skill` call, so it is no item
and stays.

A Read that Claude Code sends as a system message's text is a `tool` item too:
after a compaction it re-attaches the files read before, each as `Called the
Read tool with the following input: …` with the file's numbered lines after.
A stub replaces the lines, a drop the whole Read; the rest of the message (the
skills list, the environment block) stays. In the base, before the first
response, it is left alone. Claude Code now sends each such Read in a user
message instead, as two reminder blocks, the call and then the result; the
pair is a `tool` item the same way.

`tool_shaver_rules` says which tools each harness sends in full to defer, keyed by the
harness's name (`claude`, `codex`), since tool names and a `*` rule mean
something different in each. Each rule has a `name`, a tool name or `*` for
any, and an `action`, `keep`, `defer` or `drop`; the first matching rule wins, and a tool no
rule matches stays. A dropped tool is taken out of every request, so the model
can't use it at all; `shaver optimize` offers dropping only on Codex with
ChatGPT sign-in, whose backend won't run tool searches, so nothing can be
deferred there. A harness with no list defers nothing. A deferred tool is
marked `defer_loading`. On Claude Code it is added to the deferred tools listed
in the environment message, so the model loads it with `ToolSearch`; on Codex
the proxy adds a `tool_search` tool the backend runs, and moves the tool out
of the `additional_tools` input item, where the backend ignores
`defer_loading`, to the top-level tools. Each harness names the tools it never
defers or drops, whatever the rules say, so a tool of the same name on another
harness can still be deferred: the tools the others are loaded by or run
through (`ToolSearch` on Claude Code, `functions.exec` and `functions.wait` on
Codex), and those a Claude Code session uses on most requests (Bash, Edit, Read,
Write) or that the model must see to invoke (Skill). Of the older
forms, a flat `tool_list` or `tools_not_deferred` (tools to keep with every
other deferred) becomes Claude Code's rules, since only it deferred tools then,
and a rule's `defer`, true or false, its action. With tool search
off (on Claude Code, an `ENABLE_TOOL_SEARCH` that keeps it off) nothing is deferred. Changing the
rules rewrites the cache of open sessions once.

`shaver optimize` offers tool rules before the skill lines: the policy's own
rules first, then `*` deferring the rest. A policy that already has a `*` rule is left as it is, so
nothing is offered. It names the tools that would newly
be deferred and the tokens deferring them saves, measured as for the skill
lines: the base sent with the old rules and with the new. It asks which to
defer first, since tools take only those two requests, and asks the model for
the skill lines meanwhile, so they are often ready once the tools are
answered; the skills' base keeps the tool rules the offer began with. Where
tools can't be deferred it offers dropping instead, the same way, warning that
the model can't use a dropped tool.
Deferring all writes those rules, some
adds a deferring rule for each, in the asking harness's list only.
With tool search off it says how to turn it on.

`skill_shaver_rules` shortens the list of skills Claude Code gives the model in its
environment message, or Codex in its developer message (`### Available
skills`, each entry ending with where its SKILL.md is, which stays). On
Responses the core sees the head as the system, and a part it changed there is
sent with its new text, every other item as it came. Each rule has a `name`, a skill name with `*` for any
run of characters, and an `action`: `keep`, `drop`, or `stub` with `sentences`,
which keeps that many sentences of the description. Each skill takes the first
rule that matches it, so `keep` rules go before a broader `stub` or `drop`; a
skill no rule matches is kept. A dropped skill can still be run as `/name`, but
the model won't invoke it. The bytes taken out count as a base saving of their
own. A conversation keeps the rules it took while its cache is warm, so a
changed policy reaches it once the cache is cold.

A `stub` can instead carry `text`, a line written for the skill, and
`replaces`: `*`, so the line stands in for any description, or the hash of the
description it was written from, so it stands in for that one only and a skill
whose description changed shows it whole until a new line is written. Either
way the line is used only when shorter. `shaver optimize` writes these lines,
with `*`: for each skill the rules keep whole, or gave a line before, it asks
the session's own model for one of at most 6 words that tells the skill from
the others, asking once more for any it left out. The question is a fork of the
request's base as the proxy sends it, through the message holding the skill
list (on Codex, the head alone), so it reads what the session has cached of
it: on Claude Code past a conversation's first request, the tools and system
prompt, since only that request marks the base's end. Claude Code lists a skill
again in a later system message when its description changes, as with a new
working directory; the base ends at the first list, and a skill listed again
is taken at its later entry. "Analyzing skills..." streams first, then the
tokens the skill list adds, then the tokens the lines save and the lines as a
table: the base is sent with the old lines and with the new, each with a short
question after it, and the difference of their prompt tokens, as the API's
usage reports them, is the saving. The skills and the tools are numbered, with
a Trimmed or Deferred column saying which the policy changes now, and each list
ends asking which to change: `all`, `none`, numbers and ranges split by commas
or spaces like `1 3 5-8`, or `keep` as the next prompt is the answer, a command
like the others. Any other reply (a number out of range, a range written high
to low like `5-3`, a stray dash, words) asks again, so nothing reaches the
model until a valid answer does. The answer sets every row: those picked are trimmed or
deferred, the rest are not, and `keep` leaves the policy as it is. Skills
already trimmed keep their lines; the others get new ones. The policy changes
in memory and in the policy file, and every session gets them from its next
request. The file is read
again, and only its top-level `skill_shaver_rules` value is rewritten, so edits by hand
elsewhere in it stay as they were. Probes found 6-word lines made the model
pick the right skill more often than the full descriptions, at about a tenth of
their tokens. Its requests' cost counts against the skill list's saving. A
session's stats start again only with a new conversation, so a change asks
for `/clear` in every active session on the machine.

The user's and the assistant's text are never stubbed or dropped, only
summarized, so their rules in `conversation_shaver_rules`,
`user_and_assistant_text` (named for `shaver info`'s `user` and `assistant`),
have two actions of their own, at most one rule each, eligible after a token
count. Without a rule, that step is off; `[]` makes no records.
`summary` turns on heavy compaction (below): a summary fork is made once the
completed turns past the last one offered hold that many tokens of the user's
and the assistant's text. Unlike other rules' `N tokens`, which keep the
newest N, it makes a record of all of them, a batch at a time. The default is
15000; a model can set its own (`summaryThreshold` in the [model files](#models-and-prices), 7000 for
DeepSeek at DeepInfra).

`memoir` turns on the memoir (below), and needs a `summary` rule: once the
records hold more than that many tokens, the oldest are merged into it. It is
15000 in the default policy.

A policy file that still holds the two thresholds this key had until
2026-12-01 (`summary_threshold_tokens` and `memoir_threshold_tokens`, a number
or `"never"`) is rewritten with rules when it loads, the old text kept as
`.old`, and caught up then, once, with defaults added since: a memoir at 15000
where it has none, a summary at 15000 where it was 20000 with no memoir or
with the memoir at 15000, and reasoning dropped after 20000 tokens as well
where it was dropped only at the end of a turn. A policy saved in the logs is
rewritten the same way, without the catch-up, so it reads as it ran.

`before_autocompact_rules` (top level, as `[{ "action": "trim", "eligible_within":
"20000 tokens", "if_saves_at_least": "20000 tokens" }]`, off as `[]` or without it)
trades cost for the client's compaction never happening while the
shaver can prevent it. A warm cache holds trims back until they pay, so a long session can reach the
client's own compaction point with trims and records pending. That point is
worked out per request as the harness works it out (`autocompact.ts`): from
the model and the harness's own settings, config files and caches on this
machine, such as Claude Code's `autoCompactWindow`, Codex's
`model_auto_compact_token_limit` and opencode's `compaction.buffer`; where it
can't be said, `compaction.at` in the [model files](#models-and-prices) stands. What moves those files
or overrides them from the harness's environment or command line (Claude
Code's `CLAUDE_CONFIG_DIR` and window variables; Codex's `CODEX_HOME`, `-p`
and `-c` limits; opencode's `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, `XDG_*`
and the compaction settings and model limits of the user's own
`OPENCODE_CONFIG_CONTENT`) counts only as the launcher passes it on: never
from the proxy's own environment, as the proxy may have been started by
another launcher, and a wrapper the launcher stands in for may set them. Each
launcher runs `src/launch-vals.ts`, which saves just those values, if any are
set, as `proxy-data/launch-vals/<id>.json`, named by a hash of them, and the
launcher puts `/launch-vals/<id>` in the harness's base URL; the proxy reads
the file. No keys or prompts go in it. Not yet seen: Claude Code's
`--settings`, opencode's managed settings, what the harness's login shell
sets after the launcher has run, the window a
Codex custom provider gets, and an opencode provider's own gateway, which its
launcher bypasses. A prompt within `eligible_within` of that
point, counted as `promptTokens` counts it, is sent as a cold cache would
send it: every trim due and every record made, whatever the cache, if that
saves at least `if_saves_at_least`. A file with the older
`force_trim_before_autocompact` object is rewritten as this rule on load, its
saving the proximity where it left that out. As a trim leaves nothing due, the next one fires only once that much
more has come due, however long the prompt stays near the point. 20000 suits
a 200K window: a reply and its tool results have run to about that between
requests (a 12.6K-token reply, logged). A 1M window wants more. Within one
turn little comes due, as the rules count turns, so a least saving well
under the proximity lets the trim keep up in a long turn, at the cost of more
cache rewrites. The step events log each forced trim as `autocompact-trim`,
with its tokens before and after, and each one held back as
`autocompact-skip`, with where the full trim would have left it and the
least saving asked. Measured on the logged compactions, the client's own was
the cheaper over the cycle by 7–45%, a compaction leaving a smaller prompt
than a trim; what the setting buys is no wait for the summary and no detail
lost to it.

The proxy reads the file when it starts; restart it after editing.

## Models and prices

What each model costs and how its cache and compaction behave come from model
files in the repo root, highest priority first:

| Layer | File | In git | Written by |
| --- | --- | --- | --- |
| local | `models.local.json` | ignored | you |
| org | `models.org.json` | ignored | your company, by copying it in |
| remote | `models.remote.json` | ignored | the proxy, from the [price feed](#the-price-feed) |
| stock | `models.stock.json` | tracked | shaver's releases |

A missing file means that layer isn't there. Under node's test runner the
repo's folder gives the stock file alone, so the tests and the proxies they
start see the same models on every machine; a test of the layers writes its
own in a folder of its own. The files are JSON, with
whole-line `//` comments allowed, and nest three levels, from the least
specific: a creator (`openai`), its `families` (`gpt-sol`), and their `models`
(`gpt-6.2-sol`). Any level may set any of a model's fields:

```jsonc
{
  "openai": {
    "ttl": 1800,
    "families": {
      "gpt-sol": {
        "models": {
          "gpt-6.2-sol": { "input": 2, "output": 10, "read": 0.1, "write": 2.5, "source": "OpenRouter 2026-11-24" }
        }
      }
    }
  }
}
```

- Prices (`input`, `output`, `read`, `write`) are dollars per million tokens;
  a price needs `input`, `output` and `read`, each 0 or more, so a free model
  is priced at 0. `long` prices prompts over `over` tokens at `times` the
  input price and `output` times the output price.
- A model without `write` writes at `writeTimes` its input price, set on it
  or on its family, creator or provider; without either, at 1.25x input for
  5 minutes and 2x for the hour, as Anthropic's do.
- The rest: `ttl` (seconds), `lookback`, `lookbackCounts`,
  `summaryThreshold`, `compaction`, `providers` (an entry per provider, for a
  model served at different prices), and `source`, saying where values came
  from.
- A model's family is its name without its version numbers: `gpt-6.2-sol`'s
  is `gpt-sol` and `claude-opus-5-5`'s `claude-opus`, and a model must be
  filed under its own. A version no file lists gets its family's and
  creator's settings, but no price. Names are matched without case, with `.`,
  `_`, `/` and `-` alike, and by their end, so a router's name
  (`openai/gpt-6.2-sol`) finds its model.
- A request whose model has no price when it's made adds nothing to the cost
  or savings, and `shaver info` warns how many it left out; the requests after
  it are priced as usual. A conversation with no priced request shows no cost.

Each layer works out a model's values on its own first, model over family over
creator, and then the layers are taken in order, field by field, nested
fields too. So a family value in `models.local.json` beats a model value in
`models.org.json`. **Put only model-level values in the local and org files**,
as the feed does in `models.remote.json`, and leave values for a whole family
or creator to `models.stock.json`; then a broad value can't hide a precise
one by accident.

A local or org file that isn't valid stops the proxy at startup, naming the
file and model: an unknown field, a value of the wrong kind, or a price
without all of `input`, `output` and `read`. The proxy reads the files when it
starts; restart it after editing.

Each request records the model entry it was priced on, in its journal and
with logging on in its request line (`modelEntry`), so `shaver info`
and the backtest don't reprice old requests when a file changes.

### The price feed

The proxy keeps `models.remote.json` up to date from
[LiteLLM's price file](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json),
which lists new models and price changes within days. It checks only while it
has requests, at most once a day, in the background, so no request waits on
it. The check is a plain GET with an ETag, sending nothing about your requests;
the download and the time of the next check are kept in
`proxy-data/price-feed/`. Behind a proxy that `HTTPS_PROXY` names, the check
goes through it ([Node](#node)).

From the file it keeps OpenAI's and Anthropic's own chat models with input,
output and cache-read prices, and their prices for prompts over 272K tokens.
It keeps OpenAI's cache-write price but not Anthropic's, which is the
5-minute rate and would hide the 1-hour rate's 2×. Each price that differs
from stock's is named in `proxy-data/proxy.log`.

When a check fails, the last `models.remote.json` stays in use. After no
answer, a timeout (30s) or a 5xx, the next check comes after an hour, then
2, 4, 8 and 16 hours, then once a day; after a 4xx, or a download with no
usable prices, after a day. Each wait is moved by up to ±20% at random, so
proxies that failed together don't try again together. Each failure is a line
in `proxy-data/proxy.log` with its error, and `shaver info` warns from the
second in a row, or the first when none has downloaded yet, with the count,
how long, and the last error.

## What it trims

Only requests that carry tools are trimmed: the main loop and subagents. Claude
Code's side requests pass through unchanged.

A conversation is a series of parts, the message history the client sends,
which the proxy drops, trims and summarizes as it goes. The client re-sends
the whole series with every request and only adds to its end, so the series
continues until the client starts a new one. Each conversation has its own
state: the applied clock below counts requests and turns into it, its summaries
and trims stand for its parts, and its cache entries are prefixes of it, so
none of it carries over to another series. Its key has to stay the same for
as long as the series continues, and only then. It is `claude-`, the session
ID, the agent ID and a hash of its first message
(`claude-<session>-<agent or main>-<hash>`); OpenCode's and Codex's start
`opencode-` and `codex-` with their session's ID (Protocols).

`shaver` commands and their answers are part of the history as the harness
sees it: the client keeps them and sends them again with every request, though
the proxy strips them before forwarding, so the model never sees them. The
first message is hashed as the client sent it, command included, before that
stripping or any other change the proxy makes. Its breakpoints are left out:
a client that marks a request's last message marks the first one on a
conversation's first request only, as Claude Code does on a one-message
request. So only the client can change the key, and only by sending a new
series.

- Claude Code sends the session ID with every request. It keeps apart sessions
  whose first message is the same, as when two start with the same prompt in
  the same repo state.
- Each subagent's requests carry `x-claude-code-agent-id`; the main loop's
  carry none and are keyed `main`.
- One agent can still send several histories. A WebSearch call is its own
  one-message request with no agent ID, and a compaction (`/compact`, or the
  automatic one) replaces the history with a summary and carries on from
  that, never sending the old messages again. The first message changes
  exactly then, so the new history starts fresh: nothing trimmed, nothing
  cached, a new journal. Keeping the old state would point its clock at turns
  the new history doesn't have, and count on cache entries it can't read.

Without a session ID, the key is the harness's name and the first message's
hash. An unknown harness's starts with its protocol's name (`messages-`,
`chat-` or `responses-`), and has the body's `prompt_cache_key` or `user` as
its session if it sends one.

A request is an assistant message with the tool results that answer it. The
latest request, the one the model is answering, is never touched. A turn starts
at a prompt (user text that is not a tool result, a `<system-reminder>` or a
command row). The current turn, from the last prompt on, is never touched.
A side request's ask is not a prompt either: it copies the conversation and
adds a question of its own, such as Claude Code's prompt suggestion or its
recap, after a reply that may not end the turn (as when a background task's
notice resumes the agent), so a turn ends only at the next prompt. The
harness's headers say which requests are side requests where they can:
Claude Code's `x-claude-code-request-class` (sent when
`CLAUDE_CODE_GATEWAY_HINT_HEADERS` is set, as `bin/claude-via-shaver` does)
is `compaction`, `auxiliary` or `side_reply` for one and `main`, `subagent`
or `workflow` for the rest, and the `request_kind` in Codex's
`x-codex-turn-metadata` is `compaction` or `turn`. Where they don't say, or
give a value not known yet, its wording does: an ask starting
`[SUGGESTION MODE:` or `The user stepped away and is coming back.`. A side
request's last message is left out of the turns only when it is a prompt.

The API constrains what can go:

- a dropped call goes with its results;
- a system message (`role: "system"`, which Claude Code sends mid-conversation)
  must come after a user or a system message, and before an assistant message
  or at the end. Tested against the API on 2026-10-10:

  | Messages | Result |
  |---|---|
  | user, system | allowed |
  | user, system, system | allowed |
  | user, call, result, system | allowed |
  | user, assistant, system | 400: must follow a user message |
  | user, system, system, user | 400: must precede an assistant message |
  | user, call, result, system, user | 400: must precede an assistant message |

  The drops are made together and only then checked against this, so two
  pairs that are each due can go together when what remains is allowed. Where
  it isn't, the pair just before the system message (or just after) is
  stubbed instead, whatever the policy's stub rules say: a stub moves no
  message;
- a message whose only content is thinking keeps it, since an empty message is
  refused. One left empty by dropped calls is removed;
- the API joins assistant messages side by side, and on some routes refuses
  a join that puts one message's thinking straight before the next's:
  "thinking or redacted_thinking blocks in the latest assistant message cannot
  be modified", in any turn. A call dropped after a message's thinking makes
  that when the next assistant message starts with thinking. Seen on Opus,
  Sonnet and Haiku 5.5 by a user on 2026-11-25, where a call dropped with its
  thinking kept, or beside text, was allowed. Not reproduced through a Claude
  subscription sign-in the same day: every such join was allowed, on all
  three models. Thinking blocks side by side as the model wrote them are
  always allowed. So such calls are dropped until the API refuses one; the
  request is then trimmed again with them stubbed, as for a system message,
  and sent at once, and they're stubbed for the rest of that conversation.
  Stubbing them always would cost about 0.7% of the prompt tokens sent,
  measured over 23 Claude Code conversations on a route that takes the join.

Each conversation has an applied clock, saved in
`proxy-data/state/<key>.json`: the completed requests and turns the policy was
last applied at. Every request is trimmed at it, so they all send the same
prefix and the prompt cache keeps reading it. The clock only moves forward.

If the API refuses a shaved request (400), the conversation is frozen
(`src/server.ts`, `freeze` in its state). The request goes again shaped as
the last one the API took: the applied clock, summaries and kept notes as
saved after it, with the new messages after them as they came. Only if that
is refused too does the request go as it came, as it did before 2026-11-08,
when one refused shave (a tool defined twice in one message) sent 724K
tokens to a cold cache, about $5.80. While frozen, every request is sent so,
and the shave is worked out without being sent. It's tried again once it
would save another `RETRY_STEP` (10K) tokens since the shape was frozen or
last refused, and the freeze ends when one is taken, or when the proxy
restarts, since a restart is how a fix arrives. Each turn's last reply, the
one that ends it, ends with a `[shaver] Warning` block, which later
requests leave out, as they do mid-turn command answers (`src/command.ts`,
`WARNING`). It gives the tokens not saved and the API's error, and asks the
user to report it at `SHAVER_BUG_REPORT_URL`, if set when the proxy starts
(by default this repo's GitHub issues), and to run `bin/run-proxy --update`
once a fix is out. Each request line has a `freeze` record:
`mode` (`frozen` or `retry`), `gap` (the tokens the shave would save),
`frozenSince`, `unfrozen` (`retry-worked` or `restart`) on the one that ends
it, and `attempts`, each sent shape (`shaved`, `frozen` or `original`) and
the status it got, with each refusal also on a `failed` line.
`proxy.log` has a line for each freeze, retry and unfreeze.

Two refusals are handled before a freeze, each by a setting kept for the rest
of the conversation, restarts included, in its state (`joins`,
`dropUnbound`): they come from its route, which stays, and one proxy can carry
conversations on routes that differ. A join of thinking to thinking turns on stubbing such calls
(above). Thinking no longer bound to what came before it, as a trim leaves the
thinking after its first change, "The block is bound to a different
conversation", turns on asking the API to drop such blocks (`src/binding.ts`,
`drop_block`), and the request is sent again asking. On 2026-11-25 an API key
refused every trim before thinking so, on Fable 5.2 and Opus 5.5, while a
Claude Code sign-in left the unbound blocks out itself, unbilled and
unreported: the input tokens billed came to the request's with that thinking
removed. So drop_block isn't asked before a refusal, where it would change
nothing. `SHAVER_DROP_UNBOUND_THINKING=1` asks it from the start, and `=0`
never, so the refusal freezes. A client can unbind thinking itself: after its
own compaction Claude Code can send thinking from before it after the summary,
and Fable 5.2 refuses that with the same error. Where the proxy sent the
system, tools and messages as they came (breakpoints aside), the refusal is
handled the same, since the client sends that thinking again, but logged as
the client's (`cause: "client"`), not as a refused shave.

## When the applied clock moves

On each request the proxy prices moving the applied clock up to the
conversation's (`src/trim.ts`, `decide`). Everything due by then goes in one
batch: a call the clock skipped past both rules for goes straight to dropped.
It prices each candidate, keeping and advancing, against the cache
entries the conversation's earlier requests left. They are saved in the
state with the time each expires and the TTL it was written at: an entry
lasts that TTL from its last write or read, whatever the TTL of the request
reading it. The TTL is an hour if every breakpoint asks for `"ttl": "1h"`,
else the API's default of 5 minutes, which Bedrock clients often keep; never
past `--cache-ttl-seconds`. So an hour's entry that a 5-minute side request
reads still lasts its hour, and a side request's 5-minute entry is gone 5
minutes on, even when a 1-hour request read it: a probe on 2026-10-18 found a
read doesn't extend an entry to the reader's TTL. And a 1-hour request reads
a 5-minute entry only on its last breakpoint: the API counts no hit on a
5-minute entry that a 1-hour breakpoint after it misses (prompt-caching docs,
"Mixing different TTLs"). Past one, it reads the last 1-hour entry before it
and writes the rest at an hour. A request with breakpoints of both TTLs is
counted as a 5-minute one, which reads them all; Claude Code sends none.
(Before 2026-12-18 the state kept when each was last written or read, and an
entry lasted the TTL of the request asking.)
Where a response's breakdown of writes by TTL (`cache_creation`) shows only
5-minute entries for a request that asked for an hour, as a gateway that
drops `ttl` would give, the conversation's requests count at 5 minutes until
a response shows 1-hour entries again; `proxy.log` says so each time it
changes. A response with no breakdown says nothing
either way, and its writes are priced at the TTL the request was counted at.
Each breakpoint (a block with `cache_control`) leaves an entry for the prefix
through it. A request reads the longest live entry it finds by looking
back at most 20 positions from each of its breakpoints. A position is a block,
or a message's run of `tool_use` or `tool_result` blocks. The request writes
from there to its last breakpoint. A written character costs M + 1 reads, where
M + 1 = 2 / read cost, because a 1-hour write is 2× input. So M = 19 at the
usual 0.1× read, 39 on Opus 5.5, and 79 on Fable and Mythos 5.1. A 5-minute
write is 1.25× input, so M = 11.5 at the usual read.

Advancing pays when its extra cost on this request is at most H·S read
characters, where S is the characters it saves every later request and H, the
horizon, is min(20, 0.6n, s/2), given the n requests before this one and the
s since the messages were last trimmed, for every model (`src/models.ts`). A trim
held back is mostly made a little later, once about as much more is due, so
its savings last only so long. In backtests of logged Claude Code, Codex and
OpenCode sessions (`scripts/backtest-shaver.ts`) it did as well as or better
than each harness's best before.
Advancing reads no further than its first change. It reads less when no
entry ends there, and nothing when every entry is out of the breakpoints'
reach. When nothing is cached (the TTL lapsed, or the model, tools or system
prompt changed), both candidates write everything, so advancing always pays.
A request with no breakpoints in its messages (a side request branched off
the conversation) never advances: it reads none of them whatever is cached,
so it says nothing about whether advancing would pay. Nor does any other side
request but the compaction (whose horizon is 0, since no later request sends
its messages): the later requests are the conversation's own, and Claude
Code's prompt suggestion and recap ask for no hour, so they write 5-minute
entries minutes before the next prompt, which that prompt's 1-hour request
doesn't read: its last breakpoint is on the new prompt, past them. A trim
advanced on one is written again by the next request; held, it is weighed
there.

Claude Code's message breakpoints are all near the end, so on their own an
advance finds no entry in reach of its first change and rewrites everything
after the system prompt. So the proxy adds one breakpoint of its own
(`anchored`), on the last block before the messages first differ from them
settled, trimmed as far as the policy ever takes them (`settledEnd`). No
advance changes anything before that block, so every request keeps its entry
live, and an advance reads through it and rewrites only from there. It is
found on the messages as kept, before the request's own advance, and it takes
Claude Code's settings and skips thinking blocks. The API allows 4
breakpoints per request, and Claude Code often sends 4 (two in the system
prompt, two in the messages). Then the added one replaces the system
prompt's first, which ends after the identity line. A request reads that
entry only when the system prompt changed but the tools did not, which the
logs show 3 times in 2,740 requests. Claude Code's message breakpoints stay,
because a request that adds more than 20 blocks puts the previous request's
entry out of the last one's lookback, and the one before it still reaches
it. A request where the swap would leave less read from the cache goes
without it. `decide` prices both candidates with it.

On Responses (Codex) the cache is automatic: each request leaves one entry,
at its end, and a later one reads the newest entry within the model's
lookback. The lookback isn't one number: probed through the same Codex, sol
read an entry 78 input items back on 2026-11-19 and, a week later, one 20
back but not 21; astra then read one 19 back but not 23, and terra 40 but not
47. So the proxy counts on 20 for all of them (`lookback` for
`openai` in `models.stock.json`), about the least any probe measured, and doesn't depend on
it where it can mark. Unless `SHAVER_CODEX_BREAKPOINTS=0`
(`breakpoints.ts`), every request carries up to three explicit breakpoints in
its messages, OpenAI's `prompt_cache_breakpoint` on an `input_text` part,
each on the last block of a user message (`responses.ts`, `markable`): a
prompt's text or a tool's output, sent as an array of parts, which is the
same prompt as its string. The text must have something in it: a breakpoint
on an output of `''` (a command that printed nothing) is refused, and one
refusal ends the model's marking until the proxy restarts. An explicit
breakpoint reads only the entry at its own end, however far back, and a
request makes one there only where it writes past it, not where it reads
through it (`probe-codex-model-details.ts`, `breakpoints` and `boundaries`).
An assistant's text and a call can't carry one (a reasoning item wasn't
tried), and a request can carry four (the same probe, `kinds`).

The first goes on the last block it can mark whose prefix is a live entry
(`liveEnd`): where an earlier request ended, or where one wrote past the
second. The second goes where Claude Code's anchor does, on the last block it
can mark before the messages first differ from them settled (`settledEnd`),
but found on the messages sent, the kept and the trimmed alike, not on the
messages as kept. So a request that trims writes past its new boundary, which
leaves an entry there, and reads through the first breakpoint whatever is
still cached before its first change. The requests after it read through the
boundary however many items they have added since, and the next trim, which
changes nothing before that boundary, reads through it too and writes past
its own.

The second stays where the turn began while a rule waits for the turn to end,
as reasoning's does by default, so by itself each trim of a long turn reads
to the turn's start and rewrites all the turn has kept since. The third goes
on the last block it can mark before the messages first differ from them
trimmed as far as more requests of the turn take them (`trimmedInTurn`).
The turn's next trim changes nothing before it, so a trim's request, which
writes past it, leaves there the entry the next trim reads. Messages with
nothing more due in the turn carry no third. Replayed on six shaved sol runs,
the next trim began at it after 38 of 39 trims of the main
conversation, and a trim's uncached tokens averaged 11.6K with it against
19.2K without. Where two are the same block, it's marked once. `positionsOf`
marks them `exact`, and `readThrough` and the entries recorded follow;
`decide` prices both candidates with theirs.

The system prompt's end is marked as well, on its last part with text
(`markedSystem`; `responses.ts` puts it on the head item the part came in).
The lookback finds only an entry at a request's end, so a request that finds
none in its messages reads nothing, not the system prompt and tools either:
a trim with no block before its first change that can be marked, as in a
Codex sub-agent's conversation, which starts with an item that can't be, and
a sub-agent's first request, whatever sub-agents with the same system prompt
came before. Such a request writes past the system prompt's end, which leaves
an entry there, and the next one reads it. Entries are kept by
`prompt_cache_key` (the `kinds` probe, `head-key`: the same marked prompt
under another key read nothing): a conversation's requests share one, and so
do its sub-agents', which Codex sends under their parent's, but a new
conversation reads nothing an earlier one wrote. In four sol runs
without it, 4 of the 13 trims of sub-agents' conversations read
nothing, each rewriting the 29.5K tokens of system prompt and tools, and so
did the first request of each of the 5 sub-agents whose system prompt and
tools an earlier one in its run had sent. The cache model starts after the
system prompt, so it's unchanged.

The first two go on every request, whatever the lookback would have read.
Replayed on shaved Codex runs from 2026-11-26 with the lookback at 20 items,
the two cost 8% less than the proxy as it was then (the first breakpoint
alone, only where it was thought to read more, counting on 78 items) on sol,
and 14% less on astra. With the lookback anywhere from 5 to 78 items, sol's
cost stayed within 2% of that, and what the proxy believed the lookback to be
changed it by 0.4% at most; as it was then, believing 78 where it was 20 cost
4% more.
`backtest-shaver.ts` places them as `prepare` does; `--no-codex-breakpoints`
turns them off there.

They're on by default, and have been seen to work for gpt-6.1-sol,
gpt-6.1-terra, gpt-6-luna and gpt-6-astra. Codex's ChatGPT backend refuses
them for gpt-6-luna. A 400 to a request with a breakpoint, however it's
worded, sends the same request again without them (`breakpoints.ts`); if
that's accepted, the field was what was refused, so a refusal costs one
request, the first the proxy sends that model, and that model isn't marked
again until the proxy restarts. A refusal of where a breakpoint went ("must
be attached to a content block …") is a fault of that request's blocks, not
of the field, so it sends only that request unmarked, and the model's next
request is marked as before. If it's refused too, the first refusal goes to the freeze, as
any other does. An unmarked request reads only an entry within the lookback
of its end, so a trim reads one only where an earlier request ended before
its first change and no more than 20 items before its end, and otherwise
rewrites everything.

## Heavy compaction

A conversation's early turns can be replaced with a record of their memorable
events: the goal of each arc (a stretch spent on one goal), the outcomes that
landed, the user's decisions and the traps hit (`src/summary.ts`). Making a
record is kept apart from sending it.

- **Made while the cache is warm.** Once a request's completed turns, since
  the turn the last summary fork was offered at, hold
  the `summary` rule's tokens of the user's and the assistant's text as
  sent (not tool calls or results, reasoning, or the harness's messages),
  counted as the stats count them from the API's usage, the proxy sends a summary fork of it
  after it is answered, as the user's next prompt would come: once a reply
  ends the turn, it is the same request with that reply's text after it (its
  reasoning left out, as the policy's rules drop a finished turn's) and the
  instructions in a user message of their own; while the turn goes on (the
  reply calls a tool the client runs), none is sent. After a reply with no
  text, the instructions are appended to the request's last message instead.
  Either way they go after the
  breakpoint, so the summary fork reads the request's cache entry and pays
  only for the reply, the instructions and the record. Claude Code never sees
  it, and only one runs at a time per conversation.
- **Made in parts.** The instructions list the uncovered turns by internal ID,
  each with its prompt quoted, and ask for complete arcs only, ending with the turn
  the record stops before. They read as the user asking for a record for
  their journal, to resume the work from later, so the record speaks as the
  model to the user, as the assistant message it goes back in as does. Each
  arc starts with a heading, `## [<ID>] <title>`,
  giving the turn it starts at and a one-sentence title that stands on its own.
  The model sees no times (neither protocol puts one on a part), so the proxy
  dates each arc itself when it keeps the record: by when its first turn's
  prompt was sent, and its minutes by its turns' own, from each prompt to its
  last request, leaving out the time between turns. Arcs can start in the
  same turn, when one prompt's work went to two goals; the first of them has
  the turn's minutes. The record also keeps the
  summary fork's output tokens. A record ending where a turn starts leaves no tool
  call without its result. A record covers the turns from its start up to its
  end, with no gaps, so the instructions define its end as where the earliest
  arc still in progress starts: an arc finished after that one, as interleaved
  work leaves, waits for a later summary fork. Written anyway, its text is cut
  off at the first arc starting at or after the end, its turn IDs logged as
  `cutArcs` in the fork's summary line and in `proxy.log`, with the answer
  saved. An answer with only such arcs makes no record: ending at the fork's
  first turn, it counts as nothing complete, and otherwise it's rejected. The
  next summary fork asks from that turn on. A summary fork that finds no
  complete arc, or calls a tool, makes no record. `scripts/audit.ts` reports
  each fork whose answer departs from the instructions: rejected, with arcs
  cut, or kept without arcs.
- **Turns by internal ID.** Each conversation has a counter, in
  `proxy-data/state/<key>.ids.json`, that every request and fork moves on.
  A prompt seen for the first time takes its next value as its turn's ID,
  keyed by the prompts up to it, so a rewound turn gets a new ID, a side
  request's ask is a turn of its own, and no ID names two turns. Records name
  turns by ID, and so do the logs. A conversation's first request with IDs
  numbers its prompts 1, 2, 3 in order, as records from before IDs did.
- **Kept** in `proxy-data/state/<key>.summaries.json`, apart from the state,
  which a request answered while a summary fork runs would save over. Each
  record holds a hash of the prompt it stops before; when that prompt is no
  longer there (the conversation was rewound), it goes with the records after
  it.
- **Sent once the cache is cold.** A request that reads nothing from the cache
  writes everything anyway, so it takes all the records there are: everything
  from the preamble's end to the last record's end is replaced by the records,
  one assistant message each, oldest first. The messages before it (the
  preamble and the first prompt) stay. The preamble ends at the first
  response, except after a `/compact`: Claude Code keeps the last exchange
  before it and sends the preamble after that, so then it ends at the first
  response after the preamble's headings. Assistant messages fit
  after them where a user one can't, since they can end with a system message.
  Every request after sends the same records, so the cache keeps reading them.
  In `shaver info` each record counts as `summary` and is dated by the first
  message it replaced, so several records can fall in several age rows.
- **Merged into the memoir once they hold too much.** Each time a record is
  kept, if the records hold more than the `memoir` rule's tokens by their output
  tokens, the oldest are merged until the rest fit. The memoir is one assistant
  message before the records left: a line saying it holds the titles of the
  session's oldest arcs of work, then each merged arc's title and minutes under
  the date it started, each date once, then a line saying the details are in
  the session transcripts. Records and the memoir are found by the fixed start
  of their headings, `[shaver] Summary records:` and `[shaver] Memoir
  records:`, so the rest can be reworded; older logs by their old headings.
  Like a new record,
  it is sent once the cache is cold. A record kept without arcs, whose headings
  the summary fork's turns didn't bear out, gives its headings before its end,
  undated and untimed. A record without arc headings (made before they were
  asked for) stops the merge, along with every record after it. In
  `shaver info` the memoir counts as `memoir`.

A summary fork's cost is in the session's actual cost in `shaver info`, which
also shows how many summary forks have been sent, answered or not, and what
became of them: their records the prompt now sends (applied), those still to
answer or waiting for a cold cache (pending), and the rest, which failed,
answered with nothing, were replaced or no longer fit the messages (dropped),
and the last one to give no record, or only part of one: whether it failed,
was rejected or was salvaged, why (for a salvage, its stop reason), and when.

## Logs

Logging is on when the policy's `log_step_events` is `true` (top level; the
stock policy has `false`, and it's off without one), unless the proxy was
started with `--no-log-step-events`; `--log-step-events` turns it on whatever
the policy says. `bin/run-proxy --log` and `--no-log` pass these. An org can
set it in `policy.org.json`, and a user override it in `policy.local.json` or
with a flag; the setting in effect counts toward the `policy-hash`
[gateway header](#gateway-headers), so a gateway can tell those users apart.
It's read as the proxy starts, as the rest of the policy is. Logs go to
`proxy-data/logs/<key>/`:

- `step_events.jsonl`, with one line per event:
  - a `request` line for each answered request: usage, and the request's
    messages as sent, by hash. Of the usage, `writtenTokens60m` and
    `writtenTokens5m` are the tokens written to the cache for an hour and for
    5 minutes; an hour's write costs more. `predictedCachedChars` is the
    message characters the proxy expected the cache to serve, to check the
    model against `cachedTokens`; `breakpoints` is how many of the messages'
    blocks carry `cache_control` (with none, the messages are read from no
    entry, so the proxy holds trimming). `params` is the rest of the request
    as the client sent it (thinking, effort, reasoning, `max_tokens` and the
    like), without the content, the model, or who is asking (`metadata`,
    `client_metadata`, `prompt_cache_key`, `user`). On the Responses API it also has
    `attribution`, the usage per input item and block as the API gives it,
    keyed by the items' IDs. The IDs Codex sends with its items are logged
    too: the head's (tools and instructions) as `headIds`, and each part's
    with it as `ids`, as sent. One attribution entry is logged nowhere; it
    looks like the model's answer to the request itself. When the proxy
    changed the messages, `received` is them as the client sent them, by
    hash, so what a trim took (the newest answer's thinking, say) can be
    rebuilt. It is logged as `{ keep, add }`: how many hashes it shares at
    the start with the previous request line's, and the ones after those.
    The first line after a restart has no previous one and lists them all.
    `id` is the request's internal ID, and `turns` the ID of each prompt in
    the messages as the client sent them (`received`, or `messages` when nothing
    changed), oldest first: the last is the request's turn, a summary line's
    `current` (not the clock's `turns`, the completed ones). Fork lines have
    their `id` too. `headers` is the harness's
    own headers (Claude Code's `x-claude-code-*`, Codex's `x-codex-*` and
    `x-openai-*`, OpenCode's `x-opencode-*`), all of them so new ones are
    seen, but those whose names say they may carry a secret (a signature,
    ticket, token, key and the like). They include Codex's `installation_id`,
    which identifies the machine. A request logged whole has them too;
  - a `compaction` line for each decision that had something to trim:
    advanced, cache state, saved and rewrite characters, and `transitions`,
    the items whose treatment it changes (or would have, if deferred) by kind
    and treatment, as `{"tool:stub": 2, "reasoning:drop": 1}`;
  - a `summary` line for each summary fork: the turns it was offered (`start`
    to `current`), its `outcome`, the record's characters and the summary
    fork's usage, and `stop`, why the answer stopped as the API says
    (`end_turn`, `max_tokens` and the like). An outcome is one of:
    - `recorded`: with the turn its record ends before, and its arcs, or
      `unparsed` when their headings don't parse;
    - `salvaged`: the answer was cut off partway (a `stop` of `refusal`,
      `max_tokens`, `length`, `content_filter` or the like) before its
      closing line, and its record is the arcs before its last heading:
      whole, as each arc starts with its turn's heading. It ends before that
      heading's turn, so the arc cut off is left for a later fork;
    - `rejected`: the answer gave no record, for a `reason`: `tool-call`,
      `no-ends-before`, `ends-before-misformatted` (a line names "Ends before"
      but isn't the closing line exactly), `ends-before-out-of-range` (with
      the turn it named as `foundEndsBefore`) or `empty`;
    - `failed`: with the `stage` it failed at (`fetch`, `status`, `read`,
      `usage`, `parse`, `record` or `write`) and the error with its stack.

    `answer` names the response's body, saved under `forks/`, for any
    outcome but `recorded`. A request line's `summaries` is how many records
    it sent, and `summaryCheck` whether it sent a summary fork: `sent`, or
    why not (`skip`): `side-request`, `no-breakpoint`, `in-flight` (one is
    running), `turn-continues` (the reply asks for more, such as a tool's
    result, so no prompt could follow it yet), `no-new-turn`, `no-preamble`, or `below-threshold` with the
    turns' `tokens` and the `threshold`;
  - a `summary-dropped` line when the records stop fitting the messages, once
    for each way they break: the first record that no longer fits (`index`)
    and the turn it ends before, how many records go from it on, and that
    turn's prompt hash as stored and as `found` now (null when the
    conversation has fewer turns).
- `objects/`, where each distinct message, system block and tool definition
  is saved once, named by the hash of its JSON, with each message's bytes
  split by kind beside it. A trimmed message shares a lineage with the
  original. Before 2026-11-07 the folder was `parts/`, and a request line's
  `messages` were `parts`, each with its role as `part`; the scripts read
  both, and the proxy renames a conversation's `parts/` the next time it logs
  one of its requests.
- `forks/`, the bodies of the summary forks that gave no record.

Whether logging is on or not, `proxy-data/proxy.log` gets a line for each
summary fork that failed or was rejected, and for each way a conversation's
records break; like the rest of `proxy.log`, it holds problems only, so a
fork that recorded is in the step events alone.
These lines hold no conversation content: a failure gives only the error's
name, code, status and the code location it was thrown at, since an upstream's
error body or a parser's message can quote what it was sent.
An upstream's error answer, as when a shaved request is refused, is logged
by its type, code, parameter and length, and its message with what it
quotes emptied (`"…"`), so the refusal can be told apart with logging off.

Scripts:

- Typing `shaver info` as a prompt shows the session's latest request,
  logged or not, in three sections: the base, the conversation before the
  frontier (by type, then by age, newest first), and the frontier. Every percentage is of
  the whole request. After each request the proxy counts its parts' tokens
  (`src/stats.ts`) and answers from those counts. Where the API counts each
  input item, as the Responses API does, the base and each part it counted
  all of take its counts, and so does what a reasoning item costs to send
  back, for the trims; the rest share what is left by bytes, as every part
  does where the API gives only totals. Such a part also keeps its tokens by
  kind, each item's count going to its kind, so splitting it by kind needs no
  bytes either. Before any request is
  answered it shows the command's own request instead, as it will be sent,
  its count estimated from its bytes and marked so. It answers without calling
  the model, and strips the command and its answer from every later request
  (`src/command.ts`), keeping the system messages between them: after a first
  prompt those are Claude Code's whole preamble. Blocks that open with a tag,
  of any name (reminders, a local command and its output, a `!` command), don't
  stop a prompt being a command, and are kept when it is stripped, so the model
  reads them with the next prompt. A breakpoint on the command
  or its answer moves to the message before them. Claude Code's prompt
  suggestion puts its breakpoint on the last reply, and when that reply is the
  proxy's, stripping it would leave the suggestion reading only the system
  prompt.
  A command sent while the model works is added to the turn by the harness:
  Claude Code wraps it in the tool results' message, or from 2.1.312 sends it
  as a system message after them; Codex and OpenCode send it as a plain user
  message after a tool result. It is taken out before the request goes on, so
  the model never sees it. The proxy keeps it, in memory, until a streamed
  response ends the turn, and adds the answer to that response before its
  close: one more text block on Messages, more of the reply's text on Chat
  Completions, and one more message item on Responses. The answer and the
  command are stripped from every later request too, and an answer after a
  mid-turn `shaver optimize` answers it as usual.
  `shaver policy` shows the policy in effect the same way, from the files as
  they are on disk now: the layers merged, each list's lines marked with the
  file it came from, `[L]` local, `[O]` org or `[S]` stock; a `--policy` file
  is shown as it is.
  `shaver info all` adds up the costs of every conversation with a journal
  (`src/totals.ts`), replaying each as its own `shaver info` does, then one
  entry per harness and model. Requests that weren't journaled (side requests
  and requests cut off before 2026-10-24, and suggestion mode before
  2026-10-23) aren't counted.
  Each request the API answers appends what it changed to
  `proxy-data/state/<key>.journal.jsonl` (`src/journal.ts`), about 1 KB a
  request, with the usage the API reported for it: cache reads, cache writes
  by TTL, and output tokens. Replayed from the start, the journal gives the
  stats after any request. Each fork the proxy sends of its own (only
  summary forks so far) goes through one routine, `forked` in
  `src/server.ts`, which journals it as soon as the API answers 200, before
  its answer is used: a `fork` line with its kind, time, model and usage,
  or, with none read, why (`no usage`, or `cut off` if the answer broke
  off), as for a request. Stats replay skips fork lines; a summary fork's
  cost still comes from the conversation's summaries file. Before
  2026-10-24 the line was `summaryFork`, read now as a fork of kind
  summary. Claude Code's prompt suggestions, which it sends
  after a reply asking what the user will type next, are trimmed and
  journaled like any request, with what they cost and any trim they make,
  but marked, and not counted as requests or turns: the user took none.
  Before 2026-10-23 they weren't journaled, so a trim made on one went
  uncounted; `scripts/backfill-suggestions.ts` adds them back from a
  logged conversation's logs. A changed request the API refuses, answered as it came (both the
  shave and the frozen shape refused), adds a line marked resent: one more request, its usage, the stats otherwise as
  they were, and the same cost with or without the shaver. Any other request
  the API answers is journaled bare, with its time, model, usage if it
  came, and why: a side request without tools (Codex's compaction, Claude
  Code's titles), sent as it came and journaled with its session's main
  conversation; a request answered with no usage; or one cut off before
  its answer ended, whose state is left as it was, so its trim is decided
  again with the next. A stream is cut off when its connection breaks, or
  when it ends, however cleanly, before its final event (a hop between
  the proxy and the API losing its own upstream, say): Messages'
  `message_stop`, or Responses' `response.completed` or
  `response.incomplete`. Chat Completions has no final event, only a closing
  `data: [DONE]` a provider may leave out, so its streams are cut off only
  when the connection breaks. Before 2026-12-18 a stream that ended early
  was journaled as answered, with the output count of the stream's first
  event, a placeholder of a few tokens. A bare line counts as no request
  and costs the same with or without the shaver, at its own model; with `--log`, a side
  request is logged too. A line writes null for a field that has gone, so
  replay drops it (before 2026-10-24 it was left out, so replay kept the
  old value). The proxy counts each request answered that wrote no line,
  logs it to `proxy.log` and shows the count in `shaver info`; there
  should be none. `scripts/audit-journal.ts` checks the journals against
  the harnesses' own records of their API calls (Codex's rollouts,
  OpenCode's database, Claude Code's transcripts) and lists the calls with
  no line. The
  proxy keeps only each conversation's latest stats in memory,
  replaying the journal once after a restart; a journal that won't replay
  is moved aside to `<key>.journal.bad.jsonl` and the stats start again.
  Counting starts when the
  journal does, so a conversation begun under an older proxy counts its
  earlier messages by bytes.
- The stats also show the session's cost (`src/cost.ts`), from the journal
  alone, so it adds nothing to it: replayed once with the stats, then kept as
  a running total. Each request's actual uncached, cache-read, cache-write and
  output tokens come from its usage. Without the shaver the prompt would have
  been `inputTokens + removedTokens`, plus the tool definitions the proxy
  deferred (`defs.deferred`) and the skill list it shortened (`defs.skills`),
  in bytes, at the base's tokens a byte (before 2026-10-21, `defs.deferred`
  held both), until
  the client compacts it itself: past the model's `compaction.at`, the
  shaverless prompt keeps its base and what that client's compaction keeps,
  then grows as the client's prompt grows (at the point `autocompact.ts`
  worked out for the request, where it could). Claude Code's keeps 20%
  of the rest; each adds a request reading the whole prompt and writing a
  7.6K-token summary, and about 65 seconds of waiting, which the stats show
  as avoided; the figures come from five logged compactions. Codex's (v2,
  remote), at 90% of the window, keeps the user's messages, up to 64K
  tokens, and an ~800-token summary, and takes ~34 seconds (the figures in
  `models.stock.json`). Where the client compacts with the proxy, which for Codex
  shows as a request without the last message of the one before
  (`compacted`), the shaverless prompt compacts then too, to the client's
  size if it held more, and nothing taken out is left: both are cold past
  the base. The split is estimated from the gap
  since the previous request and whether the trim advanced. After a gap
  longer than the cache TTL (the request's, as the journal records it), both read only the shared prefix and write the
  rest. On a warm advance, which rewrites the cache, the shaverless prompt
  would have read everything the previous one sent, or the base after a
  compaction. Otherwise it mirrors the actual request, with the trimmed-out
  tokens read on a hit and written on a miss. Output is the same in both.
  Dollars use a per-model price table; for an
  unknown model the costs are left out.
  The saving is shown by type of trim. Each base shave's is what the request
  would cost without that shave alone, at the price the request without the
  shaver paid for it: read as far as its reads reach, from the front, and
  written past that. The rest is the conversation's: tool
  calls and results, reasoning, messages, summaries, or other. The summaries'
  type is net: what the parts their records replaced would have cost, less
  what sending the records and memoir costs and what the summary requests
  cost, so it starts negative and gains as later requests leave out what the
  records replaced. A request records the parts the records it adds replace;
  journals from before 2026-10-27 don't, so their summaries show only their
  cost. A replay works out what
  each request's trim took out of each, from the parts it dropped or changed
  and their tokens by kind. A request that trims still gains from the trims
  before it: they're credited what the request without the shaver paid for
  the tokens of theirs it still held, as a base shave is, shared by what
  each type has taken out so far. The trim's own types take what's left,
  its rewrite with it, shared by what it took out. Every other request is
  shared by what each type has taken out so far. When the request without
  the shaver compacts, what was taken out until then is cut to the share a
  compaction keeps, none for Codex's. That rule, and the byte split of a part's
  tokens where the API gives no count by kind, make the split an estimate. Command replies
  are left out, as the journal leaves them out.
- `bin/node-wrapper scripts/stats-from-logs.ts <conversation dir> [--request N]
  [--check-journal]` replays a logged conversation through `src/stats.ts`
  and prints what `shaver info` would have said. `--check-journal` also
  checks that the journal replays to the same stats after every
  request.
- `bin/node-wrapper scripts/backfill-suggestions.ts <key>…`, with the proxy
  stopped, adds to each conversation's journal the prompt suggestions its
  logs hold and the journal doesn't, keeping the journal as
  `<key>.journal.jsonl.pre-backfill`.
- `python3 scripts/strip-savings.py [dir ...]` reports, per conversation, the savings
  against the cost of rewriting the cache.
- `bin/node-wrapper scripts/refresh-kinds.ts <conversation dir>` relabels a conversation's
  logged parts with the current part-type rules. The proxy labels a part once,
  when it first logs it, so run this after changing the rules in `src/log.ts`.
- `python3 scripts/reruns.py [conversation dir]` lists tool calls that fetched again
  output trimming had taken from the model: at least half their result lines
  were in earlier results stubbed or removed from the request they answered,
  and in none still whole. With each, the request wait that would have avoided it,
  and a histogram of those: what trimming too much costs.
- `python3 scripts/prompt-cost.py "<prompt start>" <session id> ...` compares one
  user prompt across sessions, such as runs of the same prompt under different
  policies: from the prompt to the next one, its requests, duration, cost, tool
  calls, trims applied and peak context.
- `bin/node-wrapper scripts/read-codex-stops.ts [conversation dir ...]` shows, for
  each Codex request logged with its items' IDs, where the cache read stopped
  (by the API's usage per item), how much of what the request shared with the
  one before it read, and why the rest was not read: the first request, the
  tools or instructions changing, a trim, a message changing, a gap past the
  TTL, or the API reading less than it had. It ends with the tokens each cause
  cost. With no directory, it reads every Codex conversation.
- `bin/node-wrapper scripts/audit.ts [--since <date>] [--all]` runs the checks listed in
  the script over every logged conversation and reports which need action,
  with what to do about each. It exits 1 when any check has findings.
  `--since` skips messages first logged before the date, so findings already
  looked at stop coming back.
- `[WAIT=<n>] bin/node-wrapper scripts/replay.ts <conversation dir> [from] [to]` replays
  one logged conversation under several policies with the model's actions
  held fixed: it rebuilds each request untrimmed, runs the proxy's logic on
  it, and prices the result with the cache model. WAIT, the drop wait the run
  used, also checks that the rebuild reproduces what the proxy sent.

Each request line logs the size of everything sent: its messages (`messages`),
system blocks (`system`) and tool definitions (`tools`, deferred ones marked).
The scripts turn bytes into tokens at the conversation's rate, its requests'
tokens over all the bytes they sent, and read only conversations logged with
those fields.

## Gateway headers

With `SHAVER_SEND_HTTP_HEADERS_WITH_PREFIX` set, requests go on with headers
named `<prefix>-<name>` (`src/gateway.ts`; a prefix of `x-shaver` gives
`x-shaver-version-hash`), for an LLM gateway that logs a request's headers to
count the proxy's cost by. Unset, none are sent. A prefix that can't start a
header name stops the proxy at startup, and the startup line says when the
headers are on.

The headers are a report of one upstream response, and go on a later
request. An answer's cost is known only once it's complete, after its own
request has gone, so each response's report waits for its session's next
upstream send, from whichever of the session's conversations (its main one,
subagents and side requests: the session ID their keys start with), and
each send carries the oldest waiting. Every
header in a row but `carrier-request-id` describes the same response, so a
gateway that drops rows by their policy drops only those responses' amounts,
never another's. A report:

- `version-hash`: the proxy's code, as the startup line gives it (8 characters
  of the commit, `+uncommitted` when `src/` was changed).
- `model`: the model the response's request named, so a row reads without
  joining it to the request it rides on, whose model may differ.
- `policy-hash`: the state the response's request was sent in: the policy as
  parsed, keys sorted, without the skill and tool lists `shaver optimize`
  writes (they're each user's own, so would make every hash a user's), with
  `log_step_events` as in effect, a flag's included ([Logs](#logs)); `none`
  with no policy; or `frozen` for a request the policy didn't shave: sent as
  the last shape that worked, its conversation's shaving frozen after a
  refusal, or sent as it came after a refusal. So a gateway can count how
  often and how long shaving is off.
- `list-cost-usd`: what the response cost at the proxy's list prices, from
  the usage the API gave; or what a summary fork the proxy sent cost.
- `list-savings-estimated-usd`: the cost model's estimate of what the proxy
  saved on it, at list prices, or a fork's cost taken out; negative when
  trimming cost more than it saved. `list-cost-usd` plus this is the
  estimated cost without the proxy. As an estimate of what a request never
  sent would have cost, it carries all of the model's error; the measured
  check is a passthrough session's cost.
- `request-id`: the `carrier-request-id` of the send the response answered,
  so a gateway joins a report to the row it describes.

Apart from the report, each send the proxy prepared, and each fork it sends,
carries `carrier-request-id`: an ID of that send, the same for each try of
one prepared request (a sender's resend after a refusal, or the request sent
as it came), and new for a request prepared again (as the last shape that
worked). It's the conversation's key and the internal ID its step events log
(`<key>.r<id>`), and is for matching only: a gateway shouldn't read anything
out of it, as its form may change.

Every upstream send carries one report, resends after a refusal too, the
proxy's own and a sender's (`fetchBound`, `fetchMarked`), and every response
gets one: a refusal or error, unbilled, gets a report with no amounts, as
does an answer whose model has no price. A summary fork's report is in the
policy's state. So a gateway counts responses by state from the rows that
carry a report. Summed over rows, the amounts are each session's, but for its
last answers, which no request carries: a small part of a long session's
cost, but most of a short one's. Requests with no session (no messages),
`shaver` commands' forks and summary forks carry no report, and only summary
forks get one. Passthrough reports the same way, in state `passthrough` and
with no amounts, as it prices nothing.

What's not yet reported is kept in memory, and across restarts in
`state/unreported.json`: written at exit, which run-proxy's stop and drain
both go through, as do SIGINT and SIGTERM, and read and deleted at startup.
Deleted then, a proxy that later crashes leaves nothing to be reported twice;
what it had is lost instead, so a crash undercounts and never overcounts. A
proxy that exits adds what it has to a file already there, so two proxies on
one state folder lose nothing either.

## Limits

- **Claude Code sends some requests twice in parallel** (the same history with
  a different tail). Both trim alike, but each logs its own decision, so
  `strip-savings.py` counts those advances twice.
- **Changes to Claude Code's request shape can make it trim less**: it only
  edits the block types it knows.
- **Claude Code has its own context clearing, off behind server-side flags.**
  Version 2.1.289 contains two kinds. Either would trim the same content
  this does if Anthropic turned it on for an account:
  - API-side: beta `context-management-2025-06-27` with
    `clear_tool_uses_20250919` and `clear_thinking_20251015`, gated by
    `tengu_zany_pike`. Once the cache is cold (65 minutes idle), it clears
    all but the last 5 tool results, if at least 20k tokens can go.
  - Client-side microcompact, gated by `tengu_time_based_microcompact`: old
    results become `[Old tool result content cleared]` once more than 20k
    tokens can be cleared.

  Signs it's on: a `context_management` field in requests, or those
  placeholders in tool results.

## Tests

```bash
bin/node-wrapper --test tests/*.test.ts
```
