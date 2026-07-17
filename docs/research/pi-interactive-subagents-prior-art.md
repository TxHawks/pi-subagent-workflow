# Prior art: TxHawks/pi-interactive-subagents — notification method and carry-overs

Research for [ticket #2](https://github.com/TxHawks/pi-subagent-workflow/issues/2). Source: the repo itself via the GitHub API (`README.md`, `pi-extension/subagents/{index,activity,status,subagent-done}.ts`).

## Architecture (for contrast)

Subagents run as **full interactive Pi sessions in multiplexer panes** (cmux/tmux/zellij/WezTerm). Interactivity is free — the human switches panes. Parent↔child signalling goes through **child-written activity snapshot files** (`activity.ts`, throttled 500 ms) plus env vars, because there is no pipe between them. Spawning is async: `subagent()` returns immediately and results are steered back later.

## The notification method (adopted by decision on the map)

Two complementary channels in the parent session:

1. **Persistent live widget above the editor** — `ctx.ui.setWidget("subagent-status", <component>, { placement: "aboveEditor" })`, re-rendered on an interval (`index.ts` ~line 600–650). One line per running agent: elapsed `MM:SS`, name, agent type, and a right-aligned coarse state with duration — `starting`, `active · bash 7m`, `waiting 2m`, `stalled`, `running`. States derive from the activity snapshot (`status.ts`): `waiting` = agent finished a turn and awaits input; `stalled` = no snapshot update for 60 s (`SNAPSHOT_STALLED_AFTER_MS`). The widget disappears when no agents are running.
2. **Steer-back messages into the parent conversation** — `pi.sendMessage({customType, content, display: true, details}, { triggerTurn: true, deliverAs: "steer" })` for completions (`subagent_result`), errors, and **help requests** (`subagent_ping`): `Sub-agent "<name>" needs help (<elapsed>): <message>` plus `Session: <file>` / `Resume: pi --session <file>`. These render with a colored background and expand with Ctrl+O.

A per-agent `interactive: boolean` flag suppresses stalled/recovered wake-up steers when the human is driving the child directly in its pane — the widget still updates (`index.ts` ~line 510).

## What carries over to this package

- **The notification pattern itself**: persistent above-editor widget with per-agent coarse states + durations, paired with attention-demanding steer messages for discrete events (done / failed / needs help). Our `needs-input` maps naturally onto their `waiting`, with the RPC `extension_ui_request` event replacing snapshot-file inference — strictly better signal.
- **Child-side bundled extension precedent** (`subagent-done.ts`): the orchestrator loads its own extension into every child (identity widget, `subagent_done` self-terminate tool, activity recorder, env-var configuration). Direct template for bundling an `ask_user_question`-style extension into our children.
- **`Resume: pi --session <file>`** as the takeover affordance in ping messages — matches the post-mortem handoff identified in the attach-mode research.
- **The `interactive` suppression flag** — when the human is already engaged with a child, don't also wake the parent.
- Error propagation care: distinguishing `stopReason: "error"` from clean completion when auto-exiting (`findLatestAssistantError`).

## What does not apply

- Mux panes as the interactivity surface — our children are pipe-attached `--mode rpc` processes; interactivity arrives via the Extension UI Protocol and the peek overlay instead.
- Activity snapshot files and `PI_SUBAGENT_*` env plumbing — we get richer live events over stdout already.
- Focus management, `PI_SUBAGENT_SHELL_READY_DELAY_MS`, and the Claude-CLI backend.
- Its steer-back result delivery replaces our mailbox/`wait_agent` model — ours stays; only the notification pattern is adopted.
