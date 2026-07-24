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

**Completion declaration**:
The subagent’s explicit signal that its assigned task is finished. A settled turn without a completion declaration remains open for direct human follow-up rather than completing implicitly.
_Avoid_: inferred completion, final-looking answer

**Input request**:
A handoff from a subagent to the human while the task remains open. It is either blocking, holding the current turn open, or conversational, following a settled turn without a completion declaration. Conversational questions are presented inline by the subagent; their prose is not interpreted by the extension.
_Avoid_: inferred question, prompt (ambiguous)

**Request alias**:
A parent-local representation of a nested subagent's input request. Each parent knows only the alias presented by its directly owned subagent and routes an answer or cancellation back through that ownership boundary; aliases are not global request identities.
_Avoid_: global request ID, descendant request ID

**Needs-input**:
The non-final runtime status of a subagent with an unresolved input request and no progress available without the human. Parent waits stay blocked while it holds; the status is visible to the user and the parent agent.
_Avoid_: paused, stuck, waiting (unqualified)

**Answer surface**:
Wherever the human resolves a subagent's input request. The peek overlay is the first answer surface.

**Attach mode**:
A full, free-form interactive session between the human and a running subagent — beyond answering the pending question. An optional upgrade from the peek overlay, feasibility pending.
_Avoid_: takeover, terminal mode

**Mailbox**:
The in-memory queue of subagent completion events the parent consumes through the wait tools.
