/**
 * PROTOTYPE — interactive peek overlay TUI.
 *
 * This is a throwaway Pi extension for one question: can a browse-first
 * keyboard model make direct answers, multiple pending requests,
 * foreground/background behavior, and upgrade-to-attach feel unambiguous in
 * the real parent TUI?
 *
 * Run: pnpm prototype:peek (the overlay opens automatically inside Pi)
 */

import {
  Input,
  matchesKey,
  Text,
  truncateToWidth,
  TUI,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
} from '@earendil-works/pi-tui';

import {
  createPrototypeState,
  needsInputAgents,
  optionRows,
  reducePrototype,
  selectedAgent,
  selectedRequest,
  type PrototypeAction,
  type PrototypeAgent,
  type PrototypeState,
} from './peek-overlay.prototype-state.ts';

import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from '@earendil-works/pi-coding-agent';

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const CYAN = '\x1b[36m';
const YELLOW = '\x1b[33m';
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const MAGENTA = '\x1b[35m';

const bold = (text: string) => `${BOLD}${text}${RESET}`;
const dim = (text: string) => `${DIM}${text}${RESET}`;
const accent = (text: string) => `${CYAN}${text}${RESET}`;
const warning = (text: string) => `${YELLOW}${text}${RESET}`;
const success = (text: string) => `${GREEN}${text}${RESET}`;
const error = (text: string) => `${RED}${text}${RESET}`;
const attached = (text: string) => `${MAGENTA}${text}${RESET}`;

type OverlayResult = {
  action: 'background' | 'peek' | 'attach';
  state: PrototypeState;
};

class InteractivePeekPrototype implements Component, Focusable {
  private readonly input = new Input();
  private timer: ReturnType<typeof setInterval> | undefined;
  private hasFocus = false;

  constructor(
    private readonly tui: TUI,
    private state: PrototypeState,
    private readonly onStateChange: (state: PrototypeState) => void,
    private readonly onDone: (result: OverlayResult) => void,
  ) {
    this.input.onSubmit = (value) => this.submitComposer(value);
    this.input.onEscape = () => {
      this.dispatch({ type: 'leave_interaction' });
      this.input.setValue('');
    };
    this.timer = setInterval(() => this.tui.requestRender(), 1_000);
  }

  get focused(): boolean {
    return this.hasFocus;
  }

  set focused(value: boolean) {
    this.hasFocus = value;
    this.syncInputFocus();
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'ctrl+c')) {
      this.background();
      return;
    }

    if (
      this.state.interaction === 'compose_answer' ||
      this.state.interaction === 'compose_attach'
    ) {
      this.input.handleInput(data);
      this.tui.requestRender();
      return;
    }

    if (this.state.interaction === 'select') {
      if (matchesKey(data, 'escape'))
        this.dispatch({ type: 'leave_interaction' });
      else if (matchesKey(data, 'up') || data === 'k')
        this.dispatch({ type: 'move_option', direction: -1 });
      else if (matchesKey(data, 'down') || data === 'j')
        this.dispatch({ type: 'move_option', direction: 1 });
      else if (matchesKey(data, 'return')) {
        this.dispatch({ type: 'choose_option' });
        this.input.setValue('');
      }
      return;
    }

    if (this.state.interaction === 'confirm_cancel') {
      if (data === 'y' || data === 'Y')
        this.dispatch({ type: 'confirm_cancel' });
      else if (matchesKey(data, 'escape') || data === 'n' || data === 'N')
        this.dispatch({ type: 'leave_interaction' });
      return;
    }

    if (matchesKey(data, 'escape') || data === 'q') this.background();
    else if (matchesKey(data, 'left'))
      this.dispatch({ type: 'next_agent', direction: -1 });
    else if (matchesKey(data, 'right'))
      this.dispatch({ type: 'next_agent', direction: 1 });
    else if (data === '[' || matchesKey(data, 'shift+tab'))
      this.dispatch({ type: 'next_request', direction: -1 });
    else if (data === ']' || matchesKey(data, 'tab'))
      this.dispatch({ type: 'next_request', direction: 1 });
    else if (matchesKey(data, 'up') || data === 'k')
      this.dispatch({ type: 'scroll', amount: -1 });
    else if (matchesKey(data, 'down') || data === 'j')
      this.dispatch({ type: 'scroll', amount: 1 });
    else if (matchesKey(data, 'pageUp'))
      this.dispatch({ type: 'scroll', amount: -3 });
    else if (matchesKey(data, 'pageDown'))
      this.dispatch({ type: 'scroll', amount: 3 });
    else if (matchesKey(data, 'return')) {
      this.dispatch({ type: 'begin_answer' });
      this.input.setValue('');
    } else if (data === 'a') {
      this.dispatch({ type: 'toggle_attach' });
      this.input.setValue('');
      this.onDone({
        action: this.state.surface === 'attach' ? 'attach' : 'peek',
        state: this.state,
      });
    } else if (data === 'i' && this.state.surface === 'attach') {
      this.dispatch({ type: 'begin_attach_message' });
      this.input.setValue('');
    } else if (data === 'x') this.dispatch({ type: 'begin_cancel' });
    else if (data === 'n')
      this.dispatch({ type: 'inject_request', now: Date.now() });
    else if (data === 'v') this.dispatch({ type: 'toggle_debug' });
  }

  invalidate(): void {
    this.input.invalidate();
  }

  render(width: number): Array<string> {
    return this.renderSurface(Math.max(1, width));
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private submitComposer(value: string): void {
    const action: PrototypeAction =
      this.state.interaction === 'compose_answer'
        ? { type: 'submit_answer', value }
        : { type: 'submit_attach_message', value };
    const before = this.state;
    this.dispatch(action);
    if (this.state !== before && value.trim()) this.input.setValue('');
  }

  private dispatch(action: PrototypeAction): void {
    this.state = reducePrototype(this.state, action);
    this.onStateChange(this.state);
    this.syncInputFocus();
    this.tui.requestRender();
  }

  private background(): void {
    this.dispatch({ type: 'background' });
    this.onDone({ action: 'background', state: this.state });
  }

  private syncInputFocus(): void {
    this.input.focused =
      this.hasFocus &&
      (this.state.interaction === 'compose_answer' ||
        this.state.interaction === 'compose_attach');
  }

  private renderSurface(width: number): Array<string> {
    const agent = selectedAgent(this.state);
    const request = selectedRequest(this.state);
    const ordered = needsInputAgents(this.state);
    const pendingCount = ordered.reduce(
      (sum, candidate) => sum + candidate.requests.length,
      0,
    );
    const attachMode = this.state.surface === 'attach';
    const modeLabel = attachMode
      ? attached(' FULL TUI · parent-owned child pipe ')
      : accent(' PEEK · answer overlay ');
    const surfaceTitle = attachMode
      ? 'ATTACHED CHILD SESSION PROTOTYPE'
      : 'INTERACTIVE PEEK PROTOTYPE';
    const lines: Array<string> = [
      this.rule(width, ` ${surfaceTitle} ${modeLabel}`),
    ];

    const queue = ordered
      .map((candidate) => {
        const marker = candidate.id === agent.id ? accent('›') : ' ';
        return `${marker}${candidate.name}${warning(` ⚠${candidate.requests.length}`)} ${dim(this.formatAge(this.oldestRequestTime(candidate)))}`;
      })
      .join('   ');
    lines.push(
      this.fit(
        ` ${bold('Queue oldest-first:')} ${queue || success('no pending input')}`,
        width,
      ),
    );
    lines.push(
      this.fit(
        ` ${dim(
          attachMode
            ? `parent TUI replaced while attached · ${pendingCount} pending requests`
            : `toast backgrounded while peek owns focus · ${pendingCount} pending requests`,
        )}`,
        width,
      ),
    );
    if (this.state.alertNotice)
      lines.push(
        this.fit(` ${warning('NEW')}: ${this.state.alertNotice}`, width),
      );

    lines.push(this.rule(width, ` ${agent.name} · ${agent.model} `));
    const transcriptLines = agent.transcript.slice(
      this.state.transcriptOffset,
      this.state.transcriptOffset + 3,
    );
    if (!transcriptLines.length)
      lines.push(
        this.fit(` ${dim('No transcript at this scroll position.')}`, width),
      );
    for (const text of transcriptLines)
      lines.push(this.fit(` ${dim('│')} ${text}`, width));

    if (!request) {
      lines.push('');
      lines.push(
        this.fit(
          ` ${success('✓')} This subagent has no pending request. Use ←/→ to move to another.`,
          width,
        ),
      );
    } else {
      lines.push(...this.renderRequest(width, agent, request));
    }

    lines.push(...this.renderComposer(width, request));
    lines.push(this.renderWire(width));
    if (attachMode && !this.state.showDebug) {
      const targetHeight = Math.max(
        lines.length + 3,
        this.tui.terminal.rows - 1,
      );
      while (lines.length + 3 < targetHeight) lines.push(' ');
    }
    lines.push(
      this.fit(
        ` ${bold('STATE')} surface=${this.state.surface} focus=${this.state.interaction} selected=${agent.name}/${request?.id ?? 'none'} pending=${pendingCount} deliveries=${this.state.deliveries.length}`,
        width,
      ),
    );
    lines.push(this.fit(` ${dim(`LAST: ${this.state.lastAction}`)}`, width));
    lines.push(this.fit(` ${this.surfaceHelp()}`, width));
    if (this.state.showDebug) lines.push(...this.debugLines(width));
    return lines;
  }

  private renderRequest(
    width: number,
    agent: PrototypeAgent,
    request: NonNullable<ReturnType<typeof selectedRequest>>,
  ): Array<string> {
    const index = agent.requests.findIndex(
      (candidate) => candidate.id === request.id,
    );
    const kind =
      request.kind === 'dialog'
        ? `blocking dialog/${request.method}`
        : 'settled conversation request';
    const lines = [
      this.rule(
        width,
        ` REQUEST ${index + 1}/${agent.requests.length} · ${kind} · ${this.formatAge(request.requestedAt)} `,
      ),
      this.fit(` ${bold(request.title)} ${dim(`[${request.id}]`)}`, width),
    ];
    for (const detailLine of wrapTextWithAnsi(
      request.detail,
      Math.max(20, width - 4),
    ))
      lines.push(this.fit(`   ${detailLine}`, width));

    const rows = optionRows(request);
    if (rows.length) {
      rows.forEach((row, optionIndex) => {
        const selected =
          this.state.interaction === 'select' &&
          optionIndex === this.state.selectedOption;
        lines.push(
          this.fit(
            `   ${selected ? accent('›') : ' '} ${optionIndex + 1}. ${selected ? bold(row) : row}`,
            width,
          ),
        );
      });
    } else {
      lines.push(
        this.fit(
          `   ${accent('⌨')} Free-text answer · Enter opens the direct answer composer`,
          width,
        ),
      );
    }
    return lines;
  }

  private renderComposer(
    width: number,
    request: ReturnType<typeof selectedRequest>,
  ): Array<string> {
    if (this.state.interaction === 'confirm_cancel') {
      return [
        this.fit(
          ` ${error('Cancel this request?')} ${bold('y')} confirm  ${bold('n/Esc')} keep pending`,
          width,
        ),
      ];
    }
    if (this.state.interaction === 'select') {
      return [
        this.fit(
          ` ${accent('ANSWERING OPTIONS')} ↑/↓ or j/k choose · Enter send · Esc back (not cancel)`,
          width,
        ),
      ];
    }
    if (this.state.interaction === 'compose_answer') {
      return [
        this.fit(
          ` ${accent('DIRECT ANSWER')} ${request?.kind === 'conversation' ? 'next child turn' : 'matching RPC response'} · Enter send · Esc back`,
          width,
        ),
        ...this.input
          .render(Math.max(20, width - 3))
          .map((line) => this.fit(` > ${line}`, width)),
      ];
    }
    if (this.state.interaction === 'compose_attach') {
      const behavior =
        request?.kind === 'conversation'
          ? 'answers the selected conversation request'
          : request?.kind === 'dialog'
            ? 'free-form steer; does NOT answer the dialog card'
            : 'starts a direct child turn';
      return [
        this.fit(
          ` ${attached('ATTACH COMPOSER')} ${behavior} · Enter send · Esc browse`,
          width,
        ),
        ...this.input
          .render(Math.max(20, width - 3))
          .map((line) => this.fit(` > ${line}`, width)),
      ];
    }
    const attachHint =
      this.state.surface === 'attach'
        ? `${bold('i')} message  ${bold('a')} back to peek`
        : `${bold('a')} attach`;
    return [
      this.fit(
        ` ${bold('Enter')} answer  ${bold('[/]')} request  ${bold('←/→')} subagent  ${attachHint}  ${bold('x')} cancel`,
        width,
      ),
    ];
  }

  private renderWire(width: number): string {
    const delivery = this.state.deliveries.at(-1);
    if (!delivery)
      return this.fit(
        ` ${bold('SIMULATED CHILD PIPE')}: ${dim('no answer sent yet')}`,
        width,
      );
    return this.fit(
      ` ${bold('SIMULATED CHILD PIPE')} #${delivery.sequence} ${delivery.agentName} ← ${JSON.stringify(delivery.wire)} · ${dim(delivery.note)}`,
      width,
    );
  }

  private surfaceHelp(): string {
    const exitLabel =
      this.state.surface === 'attach' ? 'return to parent' : 'background';
    if (this.state.interaction !== 'browse')
      return `${bold('Esc')} back without cancellation   ${bold('Ctrl+C')} ${exitLabel}`;
    return `${bold('j/k')} scroll   ${bold('q/Esc/Ctrl+C')} ${exitLabel}   ${bold('n')} incoming request   ${bold('v')} state`;
  }

  private debugLines(width: number): Array<string> {
    const pending = needsInputAgents(this.state);
    const snapshot = [
      `surface: ${this.state.surface}`,
      `interaction: ${this.state.interaction}`,
      `selectedAgentId: ${this.state.selectedAgentId}`,
      `selectedRequestIds: ${JSON.stringify(this.state.selectedRequestIds)}`,
      `pendingOrder: ${JSON.stringify(pending.map((agent) => agent.name))}`,
      `pendingCounts: ${JSON.stringify(Object.fromEntries(this.state.agents.map((agent) => [agent.name, agent.requests.length])))}`,
      `alert: ${this.state.surface === 'parent' ? (this.state.alertSnoozed ? 'snoozed' : 'actionable') : 'backgrounded'}`,
      `deliveryOperations: ${JSON.stringify(this.state.deliveries.map((delivery) => delivery.operation))}`,
    ];
    return [
      this.rule(width, ' FULL RELEVANT STATE '),
      ...snapshot.map((line) => this.fit(` ${dim(line)}`, width)),
    ];
  }

  private oldestRequestTime(agent: PrototypeAgent): number {
    return Math.min(...agent.requests.map((request) => request.requestedAt));
  }

  private formatAge(requestedAt: number): string {
    const seconds = Math.max(0, Math.floor((Date.now() - requestedAt) / 1_000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`;
  }

  private rule(width: number, title: string): string {
    const safeTitle = truncateToWidth(title, Math.max(0, width - 2), '');
    return this.fit(
      `${dim('─')} ${safeTitle}${dim(' '.padEnd(Math.max(0, width - visibleWidth(safeTitle) - 3), '─'))}`,
      width,
    );
  }

  private fit(text: string, width: number): string {
    return truncateToWidth(text, width, '', true);
  }
}

const WIDGET_KEY = 'interactive-peek-prototype';

function formatAge(requestedAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - requestedAt) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`;
}

function prototypeWidgetLines(state: PrototypeState): Array<string> {
  const pending = needsInputAgents(state);
  const lines = pending.map((agent) => {
    const oldest = agent.requests.toSorted(
      (left, right) => left.requestedAt - right.requestedAt,
    )[0]!;
    return `⚠ ${agent.name} needs input · ${formatAge(oldest.requestedAt)} · ${agent.requests.length} request${agent.requests.length === 1 ? '' : 's'} · ${oldest.title}`;
  });
  for (const agent of state.agents) {
    if (agent.status === 'running' && !agent.requests.length)
      lines.push(`● ${agent.name} running`);
    if (agent.status === 'interrupted')
      lines.push(`■ ${agent.name} interrupted`);
  }
  return lines.map((line, index) =>
    index === 0 ? `PROTOTYPE · ${line}` : `            ${line}`,
  );
}

class NeedsInputToast implements Component {
  constructor(
    private readonly getState: () => PrototypeState,
    private readonly theme: Theme,
  ) {}

  render(width: number): Array<string> {
    const pending = needsInputAgents(this.getState());
    if (!pending.length) return [];
    const requestCount = pending.reduce(
      (sum, agent) => sum + agent.requests.length,
      0,
    );
    const innerWidth = Math.max(1, width - 2);
    const fit = (text: string) => {
      const clipped = truncateToWidth(text, innerWidth, '', true);
      return (
        clipped + ' '.repeat(Math.max(0, innerWidth - visibleWidth(clipped)))
      );
    };
    const border = (text: string) => this.theme.fg('warning', text);
    return [
      border(`╭${'─'.repeat(innerWidth)}╮`),
      border('│') +
        fit(
          ` ${this.theme.fg('warning', this.theme.bold('Needs your input'))} · ${pending.length} subagents / ${requestCount} requests`,
        ) +
        border('│'),
      border('│') +
        fit(` Oldest: ${pending[0]!.name} · Alt+S show · Alt+X snooze`) +
        border('│'),
      border(`╰${'─'.repeat(innerWidth)}╯`),
    ];
  }

  invalidate(): void {
    // Styling is read from the live theme on every render.
  }
}

export default function (pi: ExtensionAPI) {
  let state = createPrototypeState();
  let overlayOpen = false;
  let toastDone: (() => void) | undefined;
  let toastUnsubscribe: (() => void) | undefined;
  let toastGeneration = 0;

  const refreshWidget = (ctx: ExtensionContext) => {
    const lines = state.surface === 'attach' ? [] : prototypeWidgetLines(state);
    ctx.ui.setWidget(WIDGET_KEY, lines.length ? lines : undefined, {
      placement: 'aboveEditor',
    });
  };

  const closeToast = () => {
    toastGeneration++;
    toastUnsubscribe?.();
    toastUnsubscribe = undefined;
    const done = toastDone;
    toastDone = undefined;
    done?.();
  };

  const showToast = (ctx: ExtensionContext) => {
    closeToast();
    if (
      ctx.mode !== 'tui' ||
      overlayOpen ||
      state.alertSnoozed ||
      !needsInputAgents(state).length
    )
      return;

    const generation = ++toastGeneration;
    const toastPromise = ctx.ui.custom<null>(
      (_tui, theme, _keybindings, done) => {
        toastDone = () => done(null);
        return new NeedsInputToast(() => state, theme);
      },
      {
        overlay: true,
        overlayOptions: {
          nonCapturing: true,
          anchor: 'top-right',
          width: 54,
          maxHeight: 4,
          margin: { top: 1, right: 2 },
        },
      },
    );
    toastPromise
      .finally(() => {
        if (toastGeneration !== generation) return;
        toastDone = undefined;
        toastUnsubscribe?.();
        toastUnsubscribe = undefined;
      })
      .catch(() => undefined);

    toastUnsubscribe = ctx.ui.onTerminalInput((data) => {
      if (matchesKey(data, 'alt+s')) {
        closeToast();
        state = reducePrototype(state, { type: 'open_oldest' });
        refreshWidget(ctx);
        queueMicrotask(() => {
          runOverlay(ctx).catch((cause: unknown) =>
            ctx.ui.notify(
              cause instanceof Error ? cause.message : String(cause),
              'error',
            ),
          );
        });
        return { consume: true };
      }
      if (matchesKey(data, 'alt+x')) {
        state = reducePrototype(state, { type: 'dismiss_alert' });
        refreshWidget(ctx);
        closeToast();
        return { consume: true };
      }
      return undefined;
    });
  };

  async function runOverlay(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== 'tui') {
      ctx.ui.notify('The peek prototype requires Pi TUI mode.', 'warning');
      return;
    }
    if (overlayOpen) {
      ctx.ui.notify('The peek prototype is already open.', 'info');
      return;
    }

    overlayOpen = true;
    closeToast();
    if (state.surface === 'parent')
      state = reducePrototype(state, { type: 'open_oldest' });
    refreshWidget(ctx);

    try {
      while (true) {
        const attachMode = state.surface === 'attach';
        ctx.ui.setFooter(
          attachMode
            ? (_tui, theme) =>
                new Text(
                  theme.fg(
                    'accent',
                    `ATTACHED · ${selectedAgent(state).name} · Esc: browse · a: peek · Ctrl+C: parent`,
                  ),
                  0,
                  0,
                )
            : undefined,
        );

        const surfacePromise = attachMode
          ? ctx.ui.custom<OverlayResult>(
              (tui, _theme, _keybindings, done) =>
                new InteractivePeekPrototype(
                  tui,
                  state,
                  (nextState) => {
                    state = nextState;
                    refreshWidget(ctx);
                  },
                  done,
                ),
            )
          : ctx.ui.custom<OverlayResult>(
              (tui, _theme, _keybindings, done) =>
                new InteractivePeekPrototype(
                  tui,
                  state,
                  (nextState) => {
                    state = nextState;
                    refreshWidget(ctx);
                  },
                  done,
                ),
              {
                overlay: true,
                overlayOptions: {
                  anchor: 'right-center',
                  width: '52%',
                  minWidth: 62,
                  maxHeight: '90%',
                  margin: { top: 1, right: 2, bottom: 1 },
                },
              },
            );
        // Surface replacement is sequential: attach closes peek before taking over the TUI.
        // eslint-disable-next-line no-await-in-loop
        const result = await surfacePromise;
        state = result.state;
        refreshWidget(ctx);
        if (result.action === 'background') break;
      }
    } finally {
      ctx.ui.setFooter(undefined);
      overlayOpen = false;
      refreshWidget(ctx);
      showToast(ctx);
    }
  }

  pi.registerCommand('peek-prototype', {
    description:
      'Open the in-Pi interactive peek prototype; pass reset to restore fixtures',
    handler: async (args, ctx) => {
      if (args.trim() === 'reset') state = createPrototypeState();
      await runOverlay(ctx);
    },
  });

  pi.on('session_start', (_event, ctx) => {
    state = createPrototypeState();
    refreshWidget(ctx);
    if (ctx.mode === 'tui')
      queueMicrotask(() => {
        runOverlay(ctx).catch((cause: unknown) =>
          ctx.ui.notify(
            cause instanceof Error ? cause.message : String(cause),
            'error',
          ),
        );
      });
  });

  pi.on('session_shutdown', (_event, ctx) => {
    closeToast();
    ctx.ui.setWidget(WIDGET_KEY, undefined);
  });
}
