# Full attach mode feasibility: can a human take over a running child Pi session?

Research for [ticket #4](https://github.com/TxHawks/pi-subagent-workflow/issues/4). Sources: `@earendil-works/pi-coding-agent` 0.80.9 in this repo's `node_modules` (docs + dist).

## No second client can connect to a running RPC child

`dist/modes/rpc/rpc-mode.js` contains no socket or server of any kind (no `net.createServer`, no IPC endpoint). RPC mode is **stdio-only, single-client**: the only party that can talk to a running child is the process holding its stdin/stdout — this package's `AgentManager`. A literal "attach a second terminal to the live child" does not exist in Pi today.

## But attach can be fully emulated through the parent-owned pipe

Everything a human needs for a free-form session with the child is available over the stdin the parent already owns (`docs/rpc.md`):

- `prompt` (with `streamingBehavior: "steer" | "followUp"` while streaming), `steer`, `follow_up`, `abort` — full conversational control.
- `extension_ui_response` — answering the child's dialog requests (see the RPC extension-UI research note).
- The complete event stream (`message_update` deltas, tool executions, `queue_update`, `agent_settled`) already reaches the peek overlay via this package's `EventBroadcaster` socket.

First-party proof: `examples/rpc-extension-ui.ts` is a self-contained interactive chat TUI built on exactly this surface. An "attach mode" is therefore an overlay/TUI feature of the **parent**, multiplexed onto the child's existing stdio — input routed `overlay → AgentManager → child stdin`, output via the broadcaster socket the overlay already consumes.

Limitation inherited from RPC mode: `ctx.ui.custom()` returns `undefined` in the child, so child extensions cannot render arbitrary TUI components into an attached view; dialogs are limited to the select/confirm/input/editor vocabulary.

## Post-mortem handoff is supported natively

`docs/sessions.md`: `pi --session <path|id>` opens a specific session file interactively, and `pi --fork <path|id>` forks one. So after a child is closed, a real interactive Pi can be started on its session file — a true takeover, but not live. Nothing in Pi's docs describes locking or concurrent multi-process access to one session file; two live writers is unsupported territory (this package's child owns `--session <file>` while running). Prior art (`TxHawks/pi-interactive-subagents`) uses exactly this handoff: its "needs help" ping includes `Resume: pi --session <file>`.

## Conclusion for the answer surface

- **Interactive peek overlay**: fully feasible now — answer dialogs and steer/prompt over the child's stdio.
- **"Full attach mode"**: feasible as an upgraded overlay (free-form conversation with the child through the same pipe), not as a second OS-level client. The closest true takeover is close-then-`pi --session <file>` handoff, which trades liveness for a real TUI.
