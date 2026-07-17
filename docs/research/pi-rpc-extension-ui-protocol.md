# How Pi RPC mode handles interactive UI round-trips from child tools

Research for [ticket #3](https://github.com/TxHawks/pi-subagent-workflow/issues/3). Sources: `@earendil-works/pi-coding-agent` 0.80.9 as installed in this repo's `node_modules` (docs and dist are part of the published package).

## There is a first-class Extension UI Protocol in RPC mode

Documented in `docs/rpc.md` ("Extension UI Protocol"). When an extension in a `--mode rpc` Pi process calls `ctx.ui.*`, the call is translated into a request/response sub-protocol on the same stdio channel this package already uses:

- **Dialog methods** — `select`, `confirm`, `input`, `editor` — emit an `extension_ui_request` event on stdout and **block the extension until** the client writes an `extension_ui_response` with the matching `id` to stdin.
- **Fire-and-forget methods** — `notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text` — emit an `extension_ui_request` but expect no response.

Request shape (dialog example, from `docs/rpc.md`):

```json
{
  "type": "extension_ui_request",
  "id": "uuid-1",
  "method": "select",
  "title": "Allow dangerous command?",
  "options": ["Allow", "Block"],
  "timeout": 10000
}
```

Response shapes (stdin):

```json
{"type": "extension_ui_response", "id": "uuid-1", "value": "Allow"}
{"type": "extension_ui_response", "id": "uuid-2", "confirmed": true}
{"type": "extension_ui_response", "id": "uuid-3", "cancelled": true}
```

`ctx.mode` is `"rpc"` and `ctx.hasUI` is `true` in RPC mode. `ctx.ui.custom()` returns `undefined` and other TUI-only methods are no-ops (`setWorkingMessage`, `setFooter`, theme access, …) — full custom TUI components cannot run inside an RPC child.

## Blocking and timeout behavior

Verified in `dist/modes/rpc/rpc-mode.js` (`createDialogPromise`, lines ~45–85):

- A dialog request **without a `timeout` pends indefinitely** — nothing on the agent side ever resolves it. A child whose tool asked a question and got no answer simply blocks that tool call forever (the process stays alive and idle).
- With `opts.timeout`, the agent side auto-resolves after the timeout with the method's default (`undefined` for select/input/editor, `false` for confirm). The client does not need to track timeouts.

## What happens with this package's children today

`core.ts` `handleLine()` has no case for `extension_ui_request`. The event would be forwarded to peek sockets by `EventBroadcaster.broadcast()` (default passthrough) but never answered, so a dialog call in a child currently hangs the child's turn indefinitely. Status stays `running`; `wait_agent` blocks forever. Detection point for a `needs-input` state is therefore trivial: a dialog-method `extension_ui_request` arriving on the child's stdout.

## No built-in interactive tool — children need an extension

Pi's built-in tools are `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls` (`dist/core/tools/`). None is interactive. An `ask_user_question`-style tool must be **registered by an extension loaded into the child** and implemented via `ctx.ui.*` dialog calls. First-party precedent:

- `examples/extensions/rpc-demo.ts` — extension exercising `select`/`confirm`/`input`/`editor`/`notify`/`setStatus`/`setWidget` in RPC mode (e.g. a `tool_call` hook calling `await ctx.ui.select(...)` to gate dangerous bash commands).
- `examples/rpc-extension-ui.ts` — a complete TUI client that spawns `pi --mode rpc`, renders dialog requests as interactive components, and answers over stdin. This is effectively a reference implementation of what an interactive peek overlay must do.

Consequence for this package: since children are spawned with `--no-extensions` and an explicit `--extension` list (`core.ts` `startLiveAgent`), interactivity requires this package to bundle (or templates to configure) a child-side extension that registers the interactive tool(s).

## Also relevant

- Extension commands sent via `prompt` (e.g. `/mycommand`) execute even during streaming, and `steer`/`follow_up`/`abort` remain available on the same stdin — so a human-facing client multiplexed onto the child's stdio can both answer dialogs and converse.
- `queue_update`, `agent_settled`, and the rest of the event stream continue as documented in `docs/rpc.md`; the UI sub-protocol rides alongside them without changing framing (strict JSONL, LF only).
