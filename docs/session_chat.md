# Live rich chat support

This package provides an explicit native chat launch through Kimi Agent
Protocol (KAP). Select a **Direct** launcher with:

```text
kimi web --port 0 --json
```

Then select its new conversation in Logonomic's Chat view. This mode starts one
native server and one fresh conversation in the launch directory. The terminal
shows process status; Ctrl+C stops the native server. Closing and reopening Chat
keeps that same native conversation and event subscription alive.

Ordinary `kimi` continues to use the native TUI. Ordinary `kimi web` continues to
open Kimi's browser UI. Neither is silently converted into this chat mode. The
new mode does not attach to an existing TUI, replay its transcript into another
engine, or claim continuity with a previously running conversation.

## Native browser continuation

Kimi's own browser UI is also a supported option. Run `kimi web` for its native
session browser, or enter `/web` inside the TUI to hand the current conversation
to that UI. The `/web` command stops the original TUI harness and starts the web
server after it exits. This is a deliberate handoff, not simultaneous TUI/chat
attachment. Kimi owns the browser UI, session selection and native approvals.

See the official [web guide](https://github.com/MoonshotAI/kimi-code/blob/b2bed32848cd82257ab4142b8225a7ef4f5985e9/docs/en/guides/web.md)
and [TUI handoff](https://github.com/MoonshotAI/kimi-code/blob/b2bed32848cd82257ab4142b8225a7ef4f5985e9/apps/kimi-code/src/tui/commands/web.ts).

## Explicit launch contract

The saved launcher must use Kimi's direct executable and the `web`, `--port 0`
and `--json` options. Flag ordering, `--port=0` and optional `--no-open` are
accepted. Other options or launch wrappers remain unchanged and do not receive
chat availability. In particular, the add-in does not discard a model, account,
host or remote-control option to make a launch fit.

The helper uses a Node runtime with built-in `fetch` and `WebSocket`. Preparation
checks those APIs and Kimi's native `web --help` capability. The running process
must then produce KAP's structured boot line with a loopback HTTP/WebSocket
origin, an ephemeral bearer token and protocol major version 1. An unknown
protocol or failed native handshake leaves chat unavailable. Windows batch-file
launchers are not wrapped through a command interpreter; this mode requires a
direct native executable there.

The selected process inherits the original launch environment, account/profile
selection and working directory. Session creation omits permission/model
overrides, leaving native configuration in control. The helper resolves the
workspace for that directory through KAP, preferring a matching managed
workspace, and verifies the returned session directory. Ambiguous workspace
selection fails explicitly.

KAP documents `kimi web --port 0 --json` as its programmatic subprocess entry.
That mode disables browser auto-opening, emits one ready JSON line and uses a
process-local token without changing the persistent server registry. The helper
keeps that token private, never prints it, and does not enable remote control or
an authentication bypass. See the [KAP guide](https://github.com/MoonshotAI/kimi-code/blob/b2bed32848cd82257ab4142b8225a7ef4f5985e9/packages/kap-server/docs/kap.md)
and [native web command](https://github.com/MoonshotAI/kimi-code/blob/b2bed32848cd82257ab4142b8225a7ef4f5985e9/apps/kimi-code/src/cli/sub/web/run.ts).

## Content, input and native decisions

The package exposes `session-chat@2` through the existing SDK native bridge.
Only the newly created live session is a conversation candidate. Opening Chat
does not enumerate saved sessions, load a stored conversation, create a new
session or make a history request.

One authenticated WebSocket subscribes to the owned session's main-agent
conversation. Its initial native `turns` frame and ordered turn/item events
supply text, Markdown, reasoning, tool inputs and tool results. Markdown source,
including code, Mermaid and tables, reaches the shared renderer intact. Native
metadata remains structured JSON, with large metadata stored as immutable SDK
resources. Native item/turn removal events remove the corresponding content.
History coverage reports the native initial page's `has_more` value.

A failed turn can carry its reason only in the native turn header. Terminal
turn failures and header errors appear as separate system records with their
native outcome and full header metadata, even when no item or notice reports
them. Existing item/notice records keep their own native state, and a later turn
can continue in the same session. Prompt admission remains distinct from this
subsequent native outcome.

Human text is submitted to the native session's prompt endpoint with the
operation identity as `prompt_id`. A matching native `running` or `queued`
receipt establishes admission, not successful completion of the turn. No
terminal keystrokes or synthetic assistant messages are used.

Pending approvals and questions come from KAP's session interaction events,
including interactions belonging to its subagents. Approval offers approve
once, reject and native cancellation. The add-in does not widen approval scope.
Question forms retain native option IDs, single/multiple selection and an Other
answer when Kimi offers it. An omitted answer maps to Kimi's `skipped` answer;
cancelling the request dismisses it through the native API. These are structured
interaction responses, never prompt text.

A response requires the current native request ID and exact view revision.
KAP's `outcome` and `ended_at` receipt must match the submitted decision before
the add-in reports acceptance. Native withdrawal removes response authority.
An identical completed operation replays its retained result; an unconfirmed
dispatch remains uncertain and is never automatically retried. See the native
[conversation schema](https://github.com/MoonshotAI/kimi-code/blob/b2bed32848cd82257ab4142b8225a7ef4f5985e9/packages/kap-server/src/protocol/conversation.ts),
[interaction route](https://github.com/MoonshotAI/kimi-code/blob/b2bed32848cd82257ab4142b8225a7ef4f5985e9/packages/kap-server/src/routes/interactions.ts)
and [session broadcaster](https://github.com/MoonshotAI/kimi-code/blob/b2bed32848cd82257ab4142b8225a7ef4f5985e9/packages/kap-server/src/transport/ws/v1/sessionEventBroadcaster.ts).

## Lifetime and limits

Closing Chat detaches its projection; it does not stop Kimi. Reopening captures
the retained native state of the same session. Loss of the server, WebSocket,
native main agent or session permanently retires the captured authority. The
helper does not reconnect, restore a stored session, reinterpret a replacement
history stream or silently select another conversation. Stopping the terminal
forwards the stop signal to the owned native server.

Native acquisition and retained state are bounded. Overflow fails explicitly
instead of truncating conversation content. There is no transcript polling,
terminal scraping or filesystem history reader in this chat path.

This integration exposes main-agent content, text input and native
approval/question responses. It does not expose attachment input, media byte
fetching, child-agent conversation views, MCP Apps, URL callbacks, native model
or settings editors, or a terminal chat composer. Media descriptors may remain
in native tool metadata without claiming media rendering. Kimi's own web UI
provides a broader native surface.

## Source and verification attribution

The current source investigation used TypeScript Kimi Code **2.10.0** at
[`b2bed32848cd82257ab4142b8225a7ef4f5985e9`](https://github.com/MoonshotAI/kimi-code/tree/b2bed32848cd82257ab4142b8225a7ef4f5985e9).
The programmatic KAP launch is also documented at the previously inspected
**2.9.1** source
[`e10e02a4c5ca96942ce60087482f47c3237eb849`](https://github.com/MoonshotAI/kimi-code/blob/e10e02a4c5ca96942ce60087482f47c3237eb849/packages/kap-server/docs/kap.md).
The native KAP guide identifies protocol 1.0.0 from CLI 2.7.0. Those observations
are source evidence, not a claim that every earlier/later binary or launch
variant has been exercised. The archived Python `kimi-cli` is a different
runtime.

`kimi_chat_preparation` covers explicit launch admission and preservation of the
ordinary launcher/account/directory. `kimi_chat_native` runs a controlled KAP
HTTP/WebSocket peer through the shipped helper, SDK endpoint and packaged C++
adapter/SDK host. It checks native records, typed responses, admission receipts,
replay, metadata resources, stale requests, close/reopen and transport loss.
That test is a protocol stand-in. Stock Kimi execution and Logonomic's actual
application/renderer scenario require separately attributed qualification.

The original TUI limitation remains: its in-process harness does not expose a
supported live observer/input attachment route. Constructing another Node SDK
harness or starting a server to load its saved transcript would create another
owner. This package supports the explicitly selected new chat mode without
making that attachment claim.
