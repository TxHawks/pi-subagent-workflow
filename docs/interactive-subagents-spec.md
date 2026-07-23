# Interactive subagents specification

**Status:** Locked  
**Scope:** Behavior to implement after the [Wayfinder map: Interactive subagents](https://github.com/TxHawks/pi-subagent-workflow/issues/1) planning effort closes.

The key words **MUST**, **MUST NOT**, **SHOULD**, and **MAY** are normative.

## 1. Outcome

A subagent is a fresh-context Pi process that can complete multiple interactive turns with a human while remaining owned by one parent session. A subagent can block on Pi RPC dialogs or settle while awaiting a conversational reply. The human answers directly through a parent-hosted answer surface; no parent or intermediate LLM relays the question or answer.

The implementation is complete when it satisfies the behavioral requirements and acceptance scenarios in this document without requiring another product or architecture decision.

## 2. Invariants

1. **Fresh child context.** A newly spawned subagent receives only its configured template prompt and spawn task message. Parent conversation history, memory, and session state MUST NOT be copied into it. Resuming the same subagent MAY reuse that subagent's saved session.
2. **Direct human interaction.** Questions and answers MUST travel between the originating subagent and the human without entering a parent or intermediate LLM context.
3. **Generic Pi interactivity.** The runtime MUST bridge every Pi RPC dialog method supported here—`select`, `confirm`, `input`, and `editor`—regardless of which child extension or tool emitted it. It MUST NOT depend on a tool named `ask_user_question` or on a package-specific question schema.
4. **Explicit completion.** A settled turn is not completion. A subagent completes only after a successful completion declaration.
5. **Visible needs-input state.** An unresolved input request is a non-final runtime state. Completion waits remain blocked, while human and machine-readable surfaces explain why.
6. **Single-owner routing.** Each subagent process and RPC pipe has exactly one owning manager. Nested requests cross ownership boundaries through parent-local request aliases, not through a global broker.
7. **Planning boundary.** This document specifies the feature. The Wayfinder effort does not implement it.

## 3. Domain model

Use the terms in [`CONTEXT.md`](../CONTEXT.md): **subagent**, **parent session**, **peek overlay**, **completion declaration**, **input request**, **request alias**, **needs-input**, **answer surface**, **attach mode**, and **mailbox**.

### 3.1 Runtime statuses

`AgentRuntimeStatus` MUST contain:

- `starting`
- `running`
- `needs_input`
- `completed`
- `failed`
- `interrupted`
- `closed`

`needs_input` is active and non-final. The final statuses are `completed`, `failed`, `interrupted`, and `closed`.

### 3.2 Input requests

A manager MUST persist the unresolved input requests for each directly owned subagent in that subagent's `*.info.json` record. Each logical entry contains:

- a stable identifier within the ownership boundary;
- kind: `dialog` or `conversation`;
- full human-facing content and a compact title;
- request time;
- an optional absolute deadline owned by the request;
- enough origin/routing data to answer or cancel only that request; and
- display-only provenance when the request originated in a descendant.

These are logical data requirements; the exact TypeScript property layout is an implementation detail.

A **dialog** request represents a live child `extension_ui_request` for `select`, `confirm`, `input`, or `editor`. It retains the child's request id, method, and opaque method payload. Fire-and-forget Extension UI methods do not create input requests.

A **conversation** request represents a successful child turn that settled without a completion declaration. Its stable id is parent-generated, its compact title defaults to `Awaiting human response`, and its full content is the latest unparsed assistant response. The runtime MUST NOT infer question intent from prose or punctuation.

A **request alias** is a parent-local representation of one downstream request. It keeps the same dialog/conversation semantics but receives a fresh local id at every ownership boundary. There is no global nested-request id.

## 4. Child lifecycle extension

### 4.1 Injection

The package MUST inject its bundled lifecycle extension into every spawned subagent.

- Template and default extensions remain optional and additive.
- Automatic extension discovery remains disabled for the child.
- The lifecycle extension remains active when the child uses `--no-builtin-tools`.
- If the child launch uses an explicit `--tools` allowlist, it MUST include `subagent_done`.

The lifecycle extension MUST NOT register an ask-question tool, a plain-input tool, or a conversational-question tool. Third-party child extensions own their own question tools and may use Pi's supported `ctx.ui` dialogs.

### 4.2 Completion declaration

The lifecycle extension registers exactly one child-facing control tool:

```text
subagent_done({})
```

The tool has an empty object schema and returns `terminate: true`. Its description and the child's injected lifecycle guidance MUST say:

- ask any human question inline and end the turn without calling `subagent_done`;
- when the assigned task is actually finished, provide the final response and call `subagent_done` in that same assistant response; and
- make `subagent_done` the final and sole tool call in its batch.

A successful declaration is latched until the corresponding `agent_settled` event. At settlement, the manager records the latest assistant text as the final response, changes status to `completed`, emits the final mailbox event, resolves eligible waits, and gracefully stops the live RPC child. A later ordinary message MAY restart a fresh process on the saved child session.

Errors still produce `failed`; explicit interruption produces `interrupted`; permanent closure produces `closed`.

### 4.3 Settlement without completion

On successful `agent_settled` without a latched successful `subagent_done` declaration, the manager MUST:

1. create one conversation request from the latest assistant response;
2. persist it;
3. enter `needs_input`; and
4. keep the child session available for a direct human follow-up.

This is the explicit lifecycle signal for a conversational request. It is not prose inference.

## 5. Status transitions and concurrent activity

- `agent_start` and progress events enter or retain `running` only when no unresolved request exists.
- The first unresolved request enters `needs_input`.
- Additional requests are added independently. Pi tool execution may produce multiple concurrent dialogs.
- Parallel progress MUST NOT overwrite `needs_input` while any request remains unresolved.
- Resolving one request MUST NOT clear another.
- After the last dialog request resolves, status returns to `running` while the child turn continues.
- Answering the conversation request starts a direct child `prompt`, resolves that request, and returns status to `running`.
- A successful completion declaration followed by settlement enters `completed` even if the preceding assistant prose could also be read as a question.
- A forgotten completion declaration intentionally leaves the subagent in `needs_input` rather than silently completing it.

Duplicate, stale, or already-resolved answers MUST be rejected and MUST NOT be retargeted to a newer request.

## 6. Answering, cancellation, and control tools

### 6.1 Direct answers

For a dialog request, the answer surface writes the matching child `extension_ui_response` over the RPC stdin owned by the immediate manager.

- `select`, `input`, and `editor` return the selected or authored `value`.
- `confirm` returns `confirmed`.
- Explicit dialog cancellation returns `cancelled: true`; Pi applies that method's default.

For a conversation request, authored human text becomes a direct child `prompt`. The parent LLM MUST NOT receive, transform, approve, or relay that text.

Opening, closing, or switching away from an answer surface only changes focus. It MUST NOT answer, cancel, expire, interrupt, or close a request.

### 6.2 Request expiry

Requests wait indefinitely by default. The package MUST NOT add a default timeout.

A third-party dialog tool MAY supply a request-owned timeout. The manager tracks its absolute deadline and preserves the remaining duration at every RPC relay hop. Expiry resolves the dialog to Pi's method default and allows the child turn to continue. Pi 0.81 cannot represent an `editor` deadline, so the implementation MUST NOT promise one.

Conversation requests cannot derive a machine timeout from prose. If a conversation request ever has an explicitly represented deadline, cancellation or expiry records the originating subagent as `interrupted`; the runtime MUST NOT invent a human response.

### 6.3 Parent-agent controls

Parent-facing agent tools MUST expose no operation that answers an input request.

While a subagent is in `needs_input`, `send_message` MAY accept ordinary parent-to-subagent steering, but it MUST NOT resolve a request. It returns an explicit `queued_steer` result stating that human input remains pending. Queued steering retains ordinary Pi steering semantics and is discarded if the affected run or subtree is interrupted or closed.

`interrupt_agent` MUST:

1. cancel and clear every active request owned by the target;
2. discard queued steering;
3. recursively interrupt owned descendants;
4. recycle the live child process;
5. persist `interrupted`; and
6. emit the final event that resolves eligible completion waits.

A later message MAY resume the saved child session in a fresh process.

`close_agent` performs equivalent request, queue, descendant, and process cleanup, persists `closed`, resolves eligible waits, and permanently rejects future resume attempts.

Request cancellation is narrower than owner control: canceling one dialog or conversation request leaves unrelated requests and subagents untouched.

## 7. Mailbox, waits, and read surfaces

The mailbox remains a queue of final events only. Entering or changing `needs_input` MUST NOT add a mailbox item and MUST NOT resolve `wait_agent` or `wait_all_agents`.

An active wait MUST publish a non-final `onUpdate` result whenever a target needs input or its displayed request state changes. The partial result identifies each affected target and includes:

- needs-input age;
- request count;
- compact oldest-request title; and
- the human action route.

Displayed ages MAY update on a timer; state transitions MUST come from canonical request state. RPC/JSON clients receive the same structured progress. Final wait return values and final-only mailbox behavior do not change.

`list_agents` MUST return these fields when applicable, alongside `agent_status: "needs_input"`:

- `needs_input_age_ms`
- `input_request_count`
- `oldest_input_request_title`

The `/agents` UI renders the equivalent badge and compact details.

`read_agent_response` remains read-only. For a subagent with active requests it MUST expose the complete persisted request collection, including full content and provenance, but no answer operation.

## 8. Human notification

Notification is state-driven and human-only. It MUST NOT call `pi.sendMessage`, trigger a parent turn, inject content into the parent conversation, or infer a question from prose.

### 8.1 Needs-input episodes

A transition from zero unresolved requests to at least one starts one needs-input episode for that subagent and arms one alert.

- Additional requests update counts and details without repeatedly alerting.
- A request arriving while the alert is snoozed ends the snooze and displays the updated alert.
- The episode ends and alerting re-arms only when all requests resolve or the subagent reaches a final/interrupted state.
- An alert still fires when that subagent's peek overlay is already open.
- Alerts MUST NOT auto-open an answer surface.

### 8.2 Persistent widget

Use `ctx.ui.setWidget(..., { placement: "aboveEditor" })` for one row per active subagent (`starting`, `running`, or `needs_input`). Remove the widget when no active subagents remain. Do not add a footer status.

Rows in `needs_input` come first, ordered by oldest unresolved request, followed by other active subagents in stable order. A needs-input row uses warning emphasis and shows status, age of the oldest request, request count, and compact oldest-request title. All state comes from canonical `AgentInfo`; a timer only refreshes elapsed ages.

### 8.3 Configurable alert

The existing package configuration gains:

```json
{
  "notifications": {
    "needsInputAlert": "actionable",
    "openKey": "alt+o",
    "dismissKey": "alt+x",
    "snoozeMs": 600000
  }
}
```

`needsInputAlert` accepts:

- **`actionable` (default):** one coalesced, non-capturing overlay for all affected subagents, implemented with `ctx.ui.custom(..., { overlay: true, overlayOptions: { nonCapturing: true } })` and a temporary `ctx.ui.onTerminalInput` listener. `Open` foregrounds the oldest pending request. `Dismiss` snoozes until `snoozeMs` elapses or a new request arrives. The alert updates rather than queues, and auto-clears only when none of its represented requests remain.
- **`transient`:** a non-modal warning via `ctx.ui.notify` that names the affected subagent and the `/subagent <name>` route. The persistent widget remains the fallback because native notifications cannot update, snooze, or expose actions.
- **`off`:** no one-shot alert. Persistent widget and read/tool visibility remain.

The configured Open and Dismiss keys MUST differ. The UI renders the key hints and warns about runtime collisions. The accepted prototype used `Alt+S` locally because `Option+O` was globally occupied; this does not change the configurable `Alt+O` default.

No desktop/system notification or mouse-button integration is included.

### 8.4 Alert and answer-surface focus

While peek or attach owns focus, background the actionable alert. Restore its updated form on return to the parent while actionable requests remain. Dismissal is only a snooze. Changing focus does not create a new needs-input episode.

## 9. Peek overlay

Peek is a focused right-side overlay over the parent TUI. It is browse-first and MUST show:

- the selected subagent's recent transcript;
- the full selected request and its provenance;
- request position/count for concurrent requests; and
- controls to switch subagents, switch requests, answer, explicitly cancel, upgrade to attach, or return to the parent.

Needs-input subagents are ordered oldest-request-first. Structured dialogs render numbered options. `input`, `editor`, and conversation requests provide a direct composer. Answers use the direct operations in section 6.

Resolving one request updates only that request and its owning subagent. Other children and requests remain visible through the persistent widget and navigation. Returning to the parent or switching children is backgrounding, never cancellation.

The answer UI MUST keep explicit cancellation visually and operationally separate from answer submission and overlay close.

## 10. Attach mode

Attach is an upgrade from peek to a full, free-form interactive view of one live subagent.

- Upgrading closes peek and replaces the parent interaction area with a full-height, full-width attached-child TUI surface.
- The parent status widget is hidden while attached, and the footer identifies the attached subagent.
- The human can continue the child conversation, answer dialogs, steer/follow up, and abort through the manager-owned RPC pipe.
- Returning to peek restores peek; returning to the parent restores the parent interaction area, widget, and applicable actionable alert.

Attach remains emulated over the existing parent-owned child stdin/stdout. It MUST NOT start a second client or concurrently open the live session file. Child `ctx.ui.custom()` is unsupported by Pi RPC mode and is not promised inside attach.

A true Pi-session takeover is post-mortem only: first close the managed child, then offer `pi --session <file>` (or a fork) as a handoff. Concurrent writers to a live child session file are unsupported.

## 11. Parent modes

### 11.1 TUI parent

The persistent widget, configured alert, peek, and attach behaviors above are available.

### 11.2 RPC parent

Pi RPC reports `ctx.hasUI === true`. The package MUST bridge requests upward without involving the parent LLM:

1. Record the direct child request.
2. Invoke the matching parent `ctx.ui.select`, `confirm`, `input`, or `editor`, preserving content and any representable remaining deadline.
3. Correlate the resulting parent-level request with the child request using a fresh local alias.
4. Route the external client's answer down to the child through the owning manager.

A conversation request is exposed through the appropriate parent input/editor operation. Returned human text becomes the direct next child prompt. Parent-level fire-and-forget visibility and wait progress remain available. Multiple queued dialogs remain independently correlated.

### 11.3 JSON and print parents

These modes have no live answer channel (`ctx.hasUI === false`). They MUST NOT leave a silent, unresolvable wait.

- JSON mode emits a clear machine-readable diagnostic/progress record.
- Print mode emits a clear stderr diagnostic.
- A blocking dialog is canceled with its matching response; Pi applies the method default and the child may continue.
- A conversation request records `interrupted`.
- The runtime MUST NOT route around the headless boundary through another transport.

## 12. Nested subagents

### 12.1 Ownership and aliases

Every manager owns only its immediate subagents and treats the request id presented by each direct child as canonical within that boundary.

When a parent is itself an RPC subagent, its manager re-exposes a downstream request through the corresponding `ctx.ui` operation and creates a fresh upstream request alias. One live alias maps to exactly one downstream request. Human-facing provenance accumulates as a path such as `Planner › Researcher`, but the path is display metadata, not a routing address.

Every manager persists active aliases in the canonical request collection for its directly owned subagent and marks that direct subagent `needs_input`. Aliases remain non-final and never enter completion mailboxes.

### 12.2 Answer route

A nested dialog follows this route:

1. The origin emits `extension_ui_request`.
2. Its immediate manager records it.
3. Each RPC-capable intermediate manager creates one upstream alias with the matching `ctx.ui` operation.
4. The focused human answer surface answers the outermost alias.
5. The response resolves aliases in reverse ownership order.
6. Only the origin's immediate owner writes the original matching response to the origin's stdin.

A nested conversation request follows the same alias chain. Returned human text travels down the chain, and the immediate owner starts the origin's direct next turn. No intermediate LLM receives the content.

### 12.3 Notification and focus

Every manager owns notification state for its immediate subagents, but only the focused session presents it:

- root focus shows the root manager's aliases with descendant provenance;
- focus attached to an intermediate session shows that session's local subagent state; and
- focus on the origin foregrounds the real request.

Inactive ancestor and descendant notification views are suppressed, avoiding duplicate alerts. Focus changes do not re-arm or duplicate an episode. An external RPC client sees the top-level manager's view unless it explicitly focuses an attached subagent.

### 12.4 Nested cancellation and owner loss

Request cancellation travels down aliases and affects only the origin request. Dialog cancellation resolves to Pi's method default; conversation cancellation records the origin as `interrupted`.

Interrupting an intermediate subagent recursively interrupts its descendants. Closing it recursively closes descendants. Both clear aliases and affected queued steering so no live descendant becomes ownerless.

A headless intermediate manager terminates the route as specified in section 11.3. It creates no upstream alias.

## 13. Shutdown, restart, and recovery

- Requests and statuses are persisted through atomic `AgentInfo` writes.
- Graceful parent shutdown and crash recovery cannot reconstruct a live dialog or its aliases. The owning subagent becomes `interrupted`, ancestors clear stale aliases, and the request is not re-alerted as answerable.
- A persisted conversation request survives an infrastructure restart of the same parent session as `needs_input`.
- Answering a recovered conversation starts a fresh child process on the saved child session.
- Every surviving nested conversation receives fresh aliases as it is re-exposed upward. Old aliases remain invalid.
- Recovered conversation requests alert in the currently focused session. Actionable-alert snooze state is session-local and is not restored.
- Explicit interrupt or close is not infrastructure recovery and does not preserve conversation requests.

## 14. Acceptance scenarios

An implementation MUST demonstrate at least these scenarios:

1. A newly spawned child receives no parent history and can complete with `subagent_done`.
2. A settled child without `subagent_done` enters `needs_input`, remains absent from the mailbox, blocks waits, and exposes a conversation request.
3. Direct human conversation text starts the child's next turn without appearing in parent LLM context.
4. A third-party extension's `select`, `confirm`, `input`, and `editor` dialogs each round-trip through the answer surface without depending on tool names.
5. Multiple parallel dialogs in one child remain independently answerable.
6. Multiple children needing input are ordered by oldest request; answering one leaves all others intact.
7. Dialog cancellation and request-owned timeout apply Pi defaults; conversation cancellation records `interrupted`.
8. Overlay close/background changes no request state.
9. `send_message` reports queued steering and does not answer; interrupt and close perform their specified cleanup and wait resolution.
10. `list_agents`, `read_agent_response`, `/agents`, wait `onUpdate`, widget, and alert all reflect the same persisted canonical state.
11. Actionable alert Open/Dismiss/snooze/update behavior works without capturing the parent editor or waking the parent LLM.
12. Peek supports structured and free-text answers; attach replaces the parent interaction area and returns cleanly to peek or parent.
13. Parent RPC mode relays direct answers with local aliases. JSON/print modes diagnose and cancel/interrupt rather than hanging.
14. Parent restart interrupts lost dialogs but restores conversation requests; stale answers are rejected.
15. A nested descendant dialog and conversation each traverse at least two manager hops without entering intermediate LLM context or producing duplicate focused notifications.
16. Interrupting/closing an intermediate parent cascades to descendants, while canceling one nested request does not.
17. Completion, failure, interruption, and closure remain the only mailbox/wait-final events.

## 15. Explicit exclusions

- Parent-agent-mediated question or answer relay.
- Prose parsing or punctuation heuristics for question detection.
- A package-provided `ask_user_question` tool.
- A global request broker or global descendant request id.
- A second live client attached to a child RPC process.
- Concurrent access to a live child session file.
- Routing around JSON/print headless boundaries.
- Auto-opening peek on request arrival.
- Desktop notifications, sounds, mouse integration, or footer status.
- Implementing the feature as part of the Wayfinder planning ticket.

## 16. Decision traceability

This specification consolidates the resolutions from:

- [Mine pi-interactive-subagents for its notification method and carry-over ideas](https://github.com/TxHawks/pi-subagent-workflow/issues/2)
- [How Pi RPC mode handles interactive UI round-trips from child tools](https://github.com/TxHawks/pi-subagent-workflow/issues/3)
- [Full attach mode feasibility: can a human take over a running child Pi session?](https://github.com/TxHawks/pi-subagent-workflow/issues/4)
- [Needs-input semantics: status model, wait and mailbox interplay, interrupts, timeouts](https://github.com/TxHawks/pi-subagent-workflow/issues/5)
- [Notification design: adapt the pi-interactive-subagents method to this package](https://github.com/TxHawks/pi-subagent-workflow/issues/6)
- [Interactive peek overlay: question rendering, answer input, upgrade-to-attach](https://github.com/TxHawks/pi-subagent-workflow/issues/7)
- [Child-side interactive toolkit: bundled extension, tool schema, injection policy](https://github.com/TxHawks/pi-subagent-workflow/issues/9)
- [Nested subagents: route input requests and answers across parent chains](https://github.com/TxHawks/pi-subagent-workflow/issues/10)
