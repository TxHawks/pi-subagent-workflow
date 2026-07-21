/**
 * PROTOTYPE — pure state model for the interactive peek overlay.
 *
 * Question: can one keyboard model make concurrent input requests legible while
 * keeping foreground/background, request cancellation, direct child answers,
 * and the optional attach upgrade visibly distinct?
 *
 * This module is intentionally portable. The throwaway TUI shell lives in
 * peek-overlay.prototype.ts.
 */

export type DialogMethod = 'select' | 'confirm' | 'input' | 'editor';
export type AgentStatus = 'running' | 'needs_input' | 'interrupted';
export type Surface = 'parent' | 'peek' | 'attach';
export type Interaction =
  | 'browse'
  | 'select'
  | 'compose_answer'
  | 'compose_attach'
  | 'confirm_cancel';

export interface PrototypeRequest {
  id: string;
  kind: 'dialog' | 'conversation';
  title: string;
  detail: string;
  requestedAt: number;
  method?: DialogMethod;
  options?: Array<string>;
  allowOther?: boolean;
}

export interface PrototypeAgent {
  id: string;
  name: string;
  status: AgentStatus;
  model: string;
  transcript: Array<string>;
  requests: Array<PrototypeRequest>;
}

export interface DeliveryRecord {
  sequence: number;
  agentName: string;
  requestId?: string;
  operation:
    | 'dialog_response'
    | 'conversation_answer'
    | 'attach_message'
    | 'dialog_cancel'
    | 'conversation_interrupt';
  wire: Record<string, unknown>;
  note: string;
}

export interface PrototypeState {
  agents: Array<PrototypeAgent>;
  selectedAgentId: string;
  selectedRequestIds: Record<string, string>;
  surface: Surface;
  interaction: Interaction;
  selectedOption: number;
  transcriptOffset: number;
  deliveries: Array<DeliveryRecord>;
  nextDeliverySequence: number;
  injectedRequestCount: number;
  alertSnoozed: boolean;
  alertNotice?: string;
  showDebug: boolean;
  lastAction: string;
}

export type PrototypeAction =
  | { type: 'open_oldest' }
  | { type: 'background' }
  | { type: 'next_agent'; direction: 1 | -1 }
  | { type: 'next_request'; direction: 1 | -1 }
  | { type: 'scroll'; amount: number }
  | { type: 'begin_answer' }
  | { type: 'move_option'; direction: 1 | -1 }
  | { type: 'choose_option' }
  | { type: 'submit_answer'; value: string }
  | { type: 'leave_interaction' }
  | { type: 'begin_cancel' }
  | { type: 'confirm_cancel' }
  | { type: 'toggle_attach' }
  | { type: 'begin_attach_message' }
  | { type: 'submit_attach_message'; value: string }
  | { type: 'dismiss_alert' }
  | { type: 'inject_request'; now: number }
  | { type: 'toggle_debug' };

export function createPrototypeState(now = Date.now()): PrototypeState {
  const agents: Array<PrototypeAgent> = [
    {
      id: 'api-contract',
      name: '/api-contract',
      status: 'needs_input',
      model: 'openai-codex/gpt-5.4',
      transcript: [
        'I compared the v1 and v2 response envelopes.',
        'Two compatibility policies are defensible; I need the product constraint before writing the recommendation.',
        'Meanwhile, the migration table is still being assembled in a parallel tool call.',
      ],
      requests: [
        {
          id: 'rpc-select-41',
          kind: 'dialog',
          method: 'select',
          title: 'Choose the compatibility guarantee',
          detail: 'Should v2 preserve unknown response fields for old clients?',
          options: [
            'Preserve all unknown fields',
            'Preserve documented fields only',
            'Make v2 strict',
          ],
          allowOther: true,
          requestedAt: now - 15 * 60_000,
        },
        {
          id: 'rpc-input-42',
          kind: 'dialog',
          method: 'input',
          title: 'Name the deprecation window',
          detail:
            'Give the duration and any milestone it should be measured from.',
          requestedAt: now - 7 * 60_000,
        },
      ],
    },
    {
      id: 'release-notes',
      name: '/release-notes',
      status: 'needs_input',
      model: 'anthropic/claude-sonnet-4-5',
      transcript: [
        'The release note draft is complete except for the migration recommendation.',
        'I found two user-visible paths and need editorial direction before starting the next turn.',
      ],
      requests: [
        {
          id: 'conversation-7',
          kind: 'conversation',
          title: 'Pick the migration story',
          detail:
            'Should the note lead with the one-command migration, or explain the manual steps first? Add any tone guidance.',
          requestedAt: now - 9 * 60_000,
        },
      ],
    },
    {
      id: 'security-review',
      name: '/security-review',
      status: 'needs_input',
      model: 'openai-codex/gpt-5.4',
      transcript: [
        'The dependency is optional, but enabling it expands the network trust boundary.',
      ],
      requests: [
        {
          id: 'rpc-confirm-88',
          kind: 'dialog',
          method: 'confirm',
          title: 'Allow the optional network check?',
          detail:
            'This contacts the package registry once to verify the advisory database revision.',
          options: ['Yes', 'No'],
          requestedAt: now - 3 * 60_000,
        },
      ],
    },
    {
      id: 'docs-audit',
      name: '/docs-audit',
      status: 'running',
      model: 'openai-codex/gpt-5.4-mini',
      transcript: ['Scanning command examples for stale flags…'],
      requests: [],
    },
  ];

  return {
    agents,
    selectedAgentId: 'api-contract',
    selectedRequestIds: { 'api-contract': 'rpc-select-41' },
    surface: 'peek',
    interaction: 'browse',
    selectedOption: 0,
    transcriptOffset: 0,
    deliveries: [],
    nextDeliverySequence: 1,
    injectedRequestCount: 0,
    alertSnoozed: false,
    showDebug: false,
    lastAction: 'Actionable alert opened the oldest pending subagent directly.',
  };
}

export function needsInputAgents(state: PrototypeState): Array<PrototypeAgent> {
  return state.agents
    .filter(
      (agent) => agent.status === 'needs_input' && agent.requests.length > 0,
    )
    .toSorted(
      (left, right) => oldestRequestTime(left) - oldestRequestTime(right),
    );
}

export function selectedAgent(state: PrototypeState): PrototypeAgent {
  return (
    state.agents.find((agent) => agent.id === state.selectedAgentId) ??
    needsInputAgents(state)[0] ??
    state.agents[0]!
  );
}

export function selectedRequest(
  state: PrototypeState,
): PrototypeRequest | undefined {
  const agent = selectedAgent(state);
  const selectedId = state.selectedRequestIds[agent.id];
  return (
    agent.requests.find((request) => request.id === selectedId) ??
    agent.requests.toSorted((a, b) => a.requestedAt - b.requestedAt)[0]
  );
}

export function optionRows(request: PrototypeRequest): Array<string> {
  return [
    ...(request.options ?? []),
    ...(request.allowOther ? ['Write another answer…'] : []),
  ];
}

export function reducePrototype(
  state: PrototypeState,
  action: PrototypeAction,
): PrototypeState {
  switch (action.type) {
    case 'open_oldest': {
      const oldest = needsInputAgents(state)[0];
      if (!oldest)
        return withAction(state, 'No pending input request to open.');
      return ensureSelection(
        {
          ...state,
          selectedAgentId: oldest.id,
          surface: 'peek',
          interaction: 'browse',
          alertNotice: undefined,
        },
        `Foregrounded ${oldest.name}; no request state changed.`,
      );
    }
    case 'background':
      return withAction(
        { ...state, surface: 'parent', interaction: 'browse' },
        'Backgrounded the overlay; every request remains pending.',
      );
    case 'next_agent': {
      const ordered = needsInputAgents(state);
      if (!ordered.length) return state;
      const current = Math.max(
        0,
        ordered.findIndex((agent) => agent.id === state.selectedAgentId),
      );
      const next =
        ordered[
          (current + action.direction + ordered.length) % ordered.length
        ]!;
      return ensureSelection(
        {
          ...state,
          selectedAgentId: next.id,
          interaction: 'browse',
          transcriptOffset: 0,
        },
        `Foregrounded ${next.name}; other subagents were left untouched.`,
      );
    }
    case 'next_request': {
      const agent = selectedAgent(state);
      if (!agent.requests.length) return state;
      const request = selectedRequest(state);
      const current = Math.max(
        0,
        agent.requests.findIndex((candidate) => candidate.id === request?.id),
      );
      const next =
        agent.requests[
          (current + action.direction + agent.requests.length) %
            agent.requests.length
        ]!;
      return withAction(
        {
          ...state,
          selectedRequestIds: {
            ...state.selectedRequestIds,
            [agent.id]: next.id,
          },
          interaction: 'browse',
        },
        `Selected request ${next.id}; no answer was sent.`,
      );
    }
    case 'scroll':
      return withAction(
        {
          ...state,
          transcriptOffset: Math.max(0, state.transcriptOffset + action.amount),
        },
        'Scrolled transcript only.',
      );
    case 'begin_answer': {
      const request = selectedRequest(state);
      if (!request) return state;
      const hasOptions = optionRows(request).length > 0;
      return withAction(
        {
          ...state,
          interaction: hasOptions ? 'select' : 'compose_answer',
          selectedOption: 0,
        },
        hasOptions
          ? 'Answer control owns navigation keys; Esc returns to browse.'
          : 'Answer editor owns typing keys; Esc returns to browse without cancelling.',
      );
    }
    case 'move_option': {
      const request = selectedRequest(state);
      if (!request) return state;
      const rows = optionRows(request);
      if (!rows.length) return state;
      return {
        ...state,
        selectedOption:
          (state.selectedOption + action.direction + rows.length) % rows.length,
      };
    }
    case 'choose_option': {
      const request = selectedRequest(state);
      if (!request) return state;
      const rows = optionRows(request);
      const chosen = rows[state.selectedOption];
      if (!chosen) return state;
      if (request.allowOther && state.selectedOption === rows.length - 1) {
        return withAction(
          { ...state, interaction: 'compose_answer' },
          'Opened the declared free-text escape; nothing was sent yet.',
        );
      }
      return resolveAnswer(state, request, chosen);
    }
    case 'submit_answer': {
      const request = selectedRequest(state);
      const value = action.value.trim();
      if (!request || !value)
        return withAction(state, 'Blank answers are not sent.');
      return resolveAnswer(state, request, value);
    }
    case 'leave_interaction':
      return withAction(
        { ...state, interaction: 'browse' },
        'Returned to browse; the request is still pending.',
      );
    case 'begin_cancel':
      return selectedRequest(state)
        ? withAction(
            { ...state, interaction: 'confirm_cancel' },
            'Cancellation requires a separate confirmation.',
          )
        : state;
    case 'confirm_cancel': {
      const request = selectedRequest(state);
      return request ? cancelRequest(state, request) : state;
    }
    case 'toggle_attach': {
      if (state.surface === 'attach') {
        return withAction(
          { ...state, surface: 'peek', interaction: 'browse' },
          'Returned to peek; the child process stayed live.',
        );
      }
      if (state.surface !== 'peek') return state;
      return withAction(
        { ...state, surface: 'attach', interaction: 'compose_attach' },
        'Upgraded over the same parent-owned pipe; no second process attached.',
      );
    }
    case 'begin_attach_message':
      return state.surface === 'attach'
        ? withAction(
            { ...state, interaction: 'compose_attach' },
            'Direct attach composer opened.',
          )
        : state;
    case 'submit_attach_message': {
      const value = action.value.trim();
      if (!value)
        return withAction(state, 'Blank attach messages are not sent.');
      const request = selectedRequest(state);
      if (request?.kind === 'conversation')
        return resolveAnswer(state, request, value);
      const agent = selectedAgent(state);
      return addDelivery(
        { ...state, interaction: 'browse' },
        {
          agentName: agent.name,
          operation: 'attach_message',
          wire: {
            type: agent.status === 'running' ? 'prompt' : 'steer',
            message: value,
          },
          note:
            request?.kind === 'dialog'
              ? 'Free-form attach traffic does not resolve a blocking dialog; answer its card explicitly.'
              : 'Human message went directly to the attached child session.',
        },
      );
    }
    case 'dismiss_alert':
      return withAction(
        { ...state, alertSnoozed: true },
        'Actionable alert snoozed; the persistent widget remains.',
      );
    case 'inject_request':
      return injectRequest(state, action.now);
    case 'toggle_debug':
      return { ...state, showDebug: !state.showDebug };
    default:
      return state;
  }
}

function oldestRequestTime(agent: PrototypeAgent): number {
  return Math.min(...agent.requests.map((request) => request.requestedAt));
}

function resolveAnswer(
  state: PrototypeState,
  request: PrototypeRequest,
  value: string,
): PrototypeState {
  const agent = selectedAgent(state);
  if (request.kind === 'conversation') {
    const next = addDelivery(state, {
      agentName: agent.name,
      requestId: request.id,
      operation: 'conversation_answer',
      wire: { type: 'prompt', message: value },
      note: 'Human-authored next-turn prompt went directly to the child and resolved this declared conversation request.',
    });
    return removeResolvedRequest(
      next,
      agent.id,
      request.id,
      `Answered ${request.title} with a direct child prompt.`,
    );
  }

  const response =
    request.method === 'confirm'
      ? {
          type: 'extension_ui_response',
          id: request.id,
          confirmed: value === 'Yes',
        }
      : { type: 'extension_ui_response', id: request.id, value };
  const next = addDelivery(state, {
    agentName: agent.name,
    requestId: request.id,
    operation: 'dialog_response',
    wire: response,
    note: 'Matching RPC response went straight to the child stdin; sibling requests were untouched.',
  });
  return removeResolvedRequest(
    next,
    agent.id,
    request.id,
    `Answered ${request.title} with its matching RPC response.`,
  );
}

function cancelRequest(
  state: PrototypeState,
  request: PrototypeRequest,
): PrototypeState {
  const agent = selectedAgent(state);
  if (request.kind === 'conversation') {
    const next = addDelivery(state, {
      agentName: agent.name,
      requestId: request.id,
      operation: 'conversation_interrupt',
      wire: { type: 'interrupt_conversation', request_id: request.id },
      note: "No answer was invented; conversational cancellation records interruption and clears this subagent's requests.",
    });
    const interruptedAgent: PrototypeAgent = {
      ...agent,
      status: 'interrupted',
      requests: [],
    };
    return ensureSelection(
      {
        ...next,
        agents: next.agents.map((candidate) =>
          candidate.id === agent.id ? interruptedAgent : candidate,
        ),
        interaction: 'browse',
      },
      `Cancelled ${request.title}; ${agent.name} is now interrupted.`,
    );
  }

  const next = addDelivery(state, {
    agentName: agent.name,
    requestId: request.id,
    operation: 'dialog_cancel',
    wire: { type: 'extension_ui_response', id: request.id, cancelled: true },
    note: "Explicit dialog cancellation returns Pi's method default; the child may continue.",
  });
  return removeResolvedRequest(
    next,
    agent.id,
    request.id,
    `Cancelled ${request.title} with its matching RPC response.`,
  );
}

function removeResolvedRequest(
  state: PrototypeState,
  agentId: string,
  requestId: string,
  action: string,
): PrototypeState {
  const agents = state.agents.map((agent) => {
    if (agent.id !== agentId) return agent;
    const requests = agent.requests.filter(
      (request) => request.id !== requestId,
    );
    return {
      ...agent,
      requests,
      status: requests.length ? ('needs_input' as const) : ('running' as const),
    };
  });
  return ensureSelection(
    { ...state, agents, interaction: 'browse', alertNotice: undefined },
    action,
  );
}

function addDelivery(
  state: PrototypeState,
  record: Omit<DeliveryRecord, 'sequence'>,
): PrototypeState {
  const delivery: DeliveryRecord = {
    sequence: state.nextDeliverySequence,
    ...record,
  };
  return {
    ...state,
    deliveries: [...state.deliveries, delivery].slice(-6),
    nextDeliverySequence: state.nextDeliverySequence + 1,
  };
}

function injectRequest(state: PrototypeState, now: number): PrototypeState {
  const injection = state.injectedRequestCount + 1;
  const targetId = injection === 1 ? 'docs-audit' : 'api-contract';
  const target = state.agents.find((agent) => agent.id === targetId)!;
  const wasRunning = target.requests.length === 0;
  const request: PrototypeRequest = {
    id: `injected-${injection}`,
    kind: injection % 2 === 1 ? 'conversation' : 'dialog',
    ...(injection % 2 === 0 ? { method: 'input' as const } : {}),
    title:
      injection % 2 === 1
        ? 'Clarify the command naming'
        : 'Supply one more constraint',
    detail:
      injection % 2 === 1
        ? 'Should the docs use the long command name everywhere, or introduce the alias?'
        : 'A parallel tool call discovered another decision while this overlay was open.',
    requestedAt: now,
  };
  const agents = state.agents.map((agent) =>
    agent.id === targetId
      ? {
          ...agent,
          status: 'needs_input' as const,
          requests: [...agent.requests, request],
        }
      : agent,
  );
  const episode = wasRunning
    ? `New needs-input episode from ${target.name}`
    : `New request added to ${target.name}`;
  return ensureSelection(
    {
      ...state,
      agents,
      injectedRequestCount: injection,
      alertSnoozed: false,
      alertNotice: `${episode}; the toast lifecycle re-armed while the answer overlay kept focus.`,
    },
    `Observed ${request.id}; existing selections and requests were preserved.`,
  );
}

function ensureSelection(
  state: PrototypeState,
  action?: string,
): PrototypeState {
  const ordered = needsInputAgents(state);
  if (!ordered.length) {
    return {
      ...state,
      interaction: 'browse',
      alertSnoozed: false,
      alertNotice: undefined,
      ...(action ? { lastAction: action } : {}),
    };
  }
  const current = state.agents.find(
    (agent) => agent.id === state.selectedAgentId,
  );
  const selected =
    current?.status === 'needs_input' && current.requests.length
      ? current
      : ordered[0]!;
  const requestId = state.selectedRequestIds[selected.id];
  const request =
    selected.requests.find((candidate) => candidate.id === requestId) ??
    selected.requests.toSorted((a, b) => a.requestedAt - b.requestedAt)[0]!;
  return {
    ...state,
    selectedAgentId: selected.id,
    selectedRequestIds: {
      ...state.selectedRequestIds,
      [selected.id]: request.id,
    },
    selectedOption: 0,
    transcriptOffset: 0,
    ...(action ? { lastAction: action } : {}),
  };
}

function withAction(state: PrototypeState, lastAction: string): PrototypeState {
  return { ...state, lastAction };
}
