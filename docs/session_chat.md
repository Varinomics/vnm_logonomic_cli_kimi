# Live rich chat support

This package does not advertise `session-chat@2`. Kimi Code 2.9.1 has no
supported interface that lets this add-on observe and submit input to the
original interactive TUI while keeping that TUI and its native conversation
alive. This is a native attachment limitation, not a missing renderer feature.
Ordinary launch, existing lifecycle observation, finite export and delegated
ACP sessions keep their own contracts.

## Native surfaces checked

The official `@moonshot-ai/kimi-code` 2.9.1 executable was installed and its
`--version` and `--help` executed on Linux. The source review used
[`MoonshotAI/kimi-code` at `e10e02a4c5ca96942ce60087482f47c3237eb849`](https://github.com/MoonshotAI/kimi-code/tree/e10e02a4c5ca96942ce60087482f47c3237eb849).
The separate archived Python `kimi-cli` distribution is not an oracle for this
package's current TypeScript runtime.

| Surface | Native ownership and reason it cannot provide this integration |
| --- | --- |
| Interactive TUI | `apps/kimi-code/src/cli/run-shell.ts` constructs `createKimiHarness(...)` and passes that in-process harness to `KimiTUI`. It does not publish an authenticated observer/input endpoint. |
| Node SDK | `packages/node-sdk/src/sdk-rpc-client-v2.ts` constructs an in-process engine and memory transport. Calling `createKimiHarness` from an add-on constructs another runtime; it does not join the TUI's engine. The public `KimiHarness` operations act on that SDK instance. |
| `/web` | `apps/kimi-code/src/tui/commands/web.ts` registers `startServerForeground` as an exit foreground task, then calls `host.stop()`. The web server starts after the original terminal runtime stops. A URL naming the previous session is not concurrent attachment authority. |
| `/remote-control` | The same TUI command module calls `host.stop()` before starting its server and relay. It also requires the native account/remote-control authorization. It is not a local live-TUI join route. |
| `kimi web`, `kimi rc`, `kimi acp` | These are separately launched server modes. Starting one to reproduce an existing TUI conversation would change native ownership and can load stored state. |
| `--prompt --output-format stream-json` | This is a noninteractive invocation with its own lifetime, not a transport for the running terminal. |
| Plugins and hooks | Documented plugins provide skills, agents, prompt/Markdown commands, MCP configuration and shell hooks. They do not inject a live harness observer and an authenticated native input/typed-response callback into the TUI. |

The decisive sources are the
[TUI construction](https://github.com/MoonshotAI/kimi-code/blob/e10e02a4c5ca96942ce60087482f47c3237eb849/apps/kimi-code/src/cli/run-shell.ts),
[SDK construction](https://github.com/MoonshotAI/kimi-code/blob/e10e02a4c5ca96942ce60087482f47c3237eb849/packages/node-sdk/src/sdk-rpc-client-v2.ts),
[web/remote-control transition](https://github.com/MoonshotAI/kimi-code/blob/e10e02a4c5ca96942ce60087482f47c3237eb849/apps/kimi-code/src/tui/commands/web.ts),
[command contract](https://github.com/MoonshotAI/kimi-code/blob/e10e02a4c5ca96942ce60087482f47c3237eb849/docs/en/reference/kimi-command.md)
and [plugin contract](https://github.com/MoonshotAI/kimi-code/blob/e10e02a4c5ca96942ce60087482f47c3237eb849/docs/en/customization/plugins.md).

## Required upstream interface

A future integration needs a supported TUI extension or authenticated local
attachment API that exposes the existing harness and its native generation.
It must provide a bounded snapshot plus an ordered event subscription, actual
human input admission, native permission/question/form responses with settlement
receipts, and explicit unload/replacement notifications. The endpoint must bind
to the existing account, working directory, configuration and conversation;
opening a view must not resume a saved session.

When such a surface exists, implement the vendor projection in this repository
using the shared SDK native bridge and endpoint utility, then qualify explicit
selection, terminal/chat switching, streaming, native responses and stale
authority against that stock runtime. No special Logonomic host logic is needed.

## Verification limits

The observations above establish the executable version/help and the native
source boundary. They are not execution of a rich-chat adapter, a stock TUI
conversation, an authenticated model turn or the Logonomic renderer. There is
no new chat package to build or negotiate for Kimi, and no chat declaration or
transcript-based substitute has been added. Recheck the upstream attachment
surface before treating a newer Kimi release as supported.
