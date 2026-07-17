# pi-subagent-workflows

Session-scoped subagents for Pi: a parent Pi session spawns isolated child Pi processes, waits on them, steers them, and inspects them in a live overlay.

## Language

**Subagent**:
An isolated child Pi process owned by exactly one parent session, addressed by its task name. Starts with a fresh context seeded only by the spawn prompt — never by parent conversation history.
_Avoid_: worker, child agent (in user-facing text)

**Parent session**:
The Pi session that spawned a subagent and is the only session allowed to control it.

**Peek overlay**:
The TUI panel that renders a subagent's session live inside the parent. Historically read-only; becoming the surface where the human answers a subagent.
_Avoid_: viewer, inspector

**Needs-input**:
The state of a subagent whose turn is blocked until the human supplies input. Parent waits stay blocked while it holds; the state must be visible to the user and the parent agent.
_Avoid_: paused, stuck, waiting (unqualified)

**Answer surface**:
Wherever the human types or picks the answer a subagent is blocked on. The peek overlay is the first answer surface.

**Attach mode**:
A full, free-form interactive session between the human and a running subagent — beyond answering the pending question. An optional upgrade from the peek overlay, feasibility pending.
_Avoid_: takeover, terminal mode

**Mailbox**:
The in-memory queue of subagent completion events the parent consumes through the wait tools.
