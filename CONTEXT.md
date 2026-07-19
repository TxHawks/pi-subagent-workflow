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

**Input request**:
An explicit request from a subagent for human input. It is either blocking, holding the current turn open, or conversational, awaiting a direct human follow-up between turns.
_Avoid_: inferred question, prompt (ambiguous)

**Needs-input**:
The non-final runtime status of a subagent with one or more unresolved input requests and no progress available without the human. Parent waits stay blocked while it holds; the status is visible to the user and the parent agent.
_Avoid_: paused, stuck, waiting (unqualified)

**Answer surface**:
Wherever the human resolves a subagent's input request. The peek overlay is the first answer surface.

**Attach mode**:
A full, free-form interactive session between the human and a running subagent — beyond answering the pending question. An optional upgrade from the peek overlay, feasibility pending.
_Avoid_: takeover, terminal mode

**Mailbox**:
The in-memory queue of subagent completion events the parent consumes through the wait tools.
