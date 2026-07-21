/**
 * PROTOTYPE — interactive peek overlay TUI.
 *
 * This is a throwaway, in-memory reaction surface for one question: can a
 * browse-first keyboard model make direct answers, multiple pending requests,
 * foreground/background behavior, and upgrade-to-attach feel unambiguous?
 *
 * Run: pnpm prototype:peek
 */

import {
  Input,
  matchesKey,
  ProcessTerminal,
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
} from './peek-overlay.prototype-state.ts';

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

class InteractivePeekPrototype implements Component, Focusable {
  private state = createPrototypeState();
  private readonly input = new Input();
  private timer: ReturnType<typeof setInterval> | undefined;
  private hasFocus = false;

  constructor(
    private readonly tui: TUI,
    private readonly onQuit: () => void,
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
      this.onQuit();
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

    if (this.state.surface === 'parent') {
      this.handleParentInput(data);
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

    if (matchesKey(data, 'escape') || data === 'q')
      this.dispatch({ type: 'background' });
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
    const safeWidth = Math.max(1, width);
    return this.state.surface === 'parent'
      ? this.renderParent(safeWidth)
      : this.renderOverlay(safeWidth);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private handleParentInput(data: string): void {
    if (data === 'q') this.onQuit();
    else if (
      data === 'o' ||
      matchesKey(data, 'alt+o') ||
      matchesKey(data, 'return')
    )
      this.dispatch({ type: 'open_oldest' });
    else if (data === 'd' || matchesKey(data, 'alt+x'))
      this.dispatch({ type: 'dismiss_alert' });
    else if (data === 'n')
      this.dispatch({ type: 'inject_request', now: Date.now() });
    else if (data === 'v') this.dispatch({ type: 'toggle_debug' });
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
    this.syncInputFocus();
    this.tui.requestRender();
  }

  private syncInputFocus(): void {
    this.input.focused =
      this.hasFocus &&
      (this.state.interaction === 'compose_answer' ||
        this.state.interaction === 'compose_attach');
  }

  private renderParent(width: number): Array<string> {
    const lines: Array<string> = [];
    lines.push(this.rule(width, ' PARENT SESSION — overlay backgrounded '));
    lines.push(
      this.fit(
        ` ${bold('Assistant:')} I am still working in the parent conversation. No child question or answer was relayed through me.`,
        width,
      ),
    );
    lines.push(
      this.fit(
        ` ${dim('The persistent widget below is driven from canonical subagent state.')}`,
        width,
      ),
    );
    lines.push('');
    lines.push(this.fit(` ${bold('Subagents')}`, width));

    const pending = needsInputAgents(this.state);
    for (const agent of pending)
      lines.push(this.fit(this.widgetRow(agent), width));
    for (const agent of this.state.agents.filter(
      (candidate) =>
        candidate.status === 'running' && !candidate.requests.length,
    )) {
      lines.push(
        this.fit(`  ${success('●')} ${agent.name} ${dim('running')}`, width),
      );
    }
    for (const agent of this.state.agents.filter(
      (candidate) => candidate.status === 'interrupted',
    )) {
      lines.push(
        this.fit(`  ${error('■')} ${agent.name} ${dim('interrupted')}`, width),
      );
    }

    lines.push('');
    if (!pending.length) {
      lines.push(this.boxTop(width, ' all input resolved ', 'success'));
      lines.push(
        this.boxLine(
          width,
          success('No actionable needs-input alert remains.'),
        ),
      );
      lines.push(this.boxBottom(width));
    } else if (this.state.alertSnoozed) {
      lines.push(
        this.fit(
          ` ${dim('Actionable alert snoozed; widget remains visible. A newly observed request will wake it.')}`,
          width,
        ),
      );
    } else {
      const requestCount = pending.reduce(
        (sum, agent) => sum + agent.requests.length,
        0,
      );
      lines.push(this.boxTop(width, ' needs your input ', 'warning'));
      lines.push(
        this.boxLine(
          width,
          `${warning('⚠')} ${pending.length} subagents · ${requestCount} requests · oldest: ${pending[0]!.name}`,
        ),
      );
      lines.push(
        this.boxLine(
          width,
          `${bold('Alt+O')} Open oldest     ${bold('Alt+X')} Snooze`,
        ),
      );
      lines.push(this.boxBottom(width));
    }

    lines.push('');
    lines.push(
      this.fit(
        ` ${bold('o/Alt+O')} open oldest   ${bold('d/Alt+X')} snooze   ${bold('n')} incoming request   ${bold('v')} state   ${bold('q')} quit`,
        width,
      ),
    );
    lines.push(this.fit(` ${dim(`LAST: ${this.state.lastAction}`)}`, width));
    if (this.state.showDebug) lines.push(...this.debugLines(width));
    return lines;
  }

  private renderOverlay(width: number): Array<string> {
    const agent = selectedAgent(this.state);
    const request = selectedRequest(this.state);
    const ordered = needsInputAgents(this.state);
    const pendingCount = ordered.reduce(
      (sum, candidate) => sum + candidate.requests.length,
      0,
    );
    const modeLabel =
      this.state.surface === 'attach'
        ? attached(' ATTACHED · parent pipe ')
        : accent(' PEEK · answer surface ');
    const lines: Array<string> = [
      this.rule(width, ` INTERACTIVE PEEK PROTOTYPE ${modeLabel}`),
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
        ` ${dim(`toast: backgrounded while this overlay owns focus · ${pendingCount} pending requests`)}`,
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
    lines.push(
      this.fit(
        ` ${bold('STATE')} surface=${this.state.surface} focus=${this.state.interaction} selected=${agent.name}/${request?.id ?? 'none'} pending=${pendingCount} deliveries=${this.state.deliveries.length}`,
        width,
      ),
    );
    lines.push(this.fit(` ${dim(`LAST: ${this.state.lastAction}`)}`, width));
    lines.push(this.fit(` ${this.overlayHelp()}`, width));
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
        ` ${bold('CHILD PIPE')}: ${dim('no answer sent yet')}`,
        width,
      );
    return this.fit(
      ` ${bold('CHILD PIPE')} #${delivery.sequence} ${delivery.agentName} ← ${JSON.stringify(delivery.wire)} · ${dim(delivery.note)}`,
      width,
    );
  }

  private overlayHelp(): string {
    if (this.state.interaction !== 'browse')
      return `${bold('Esc')} back without cancellation   ${bold('Ctrl+C')} quit prototype`;
    return `${bold('j/k')} scroll   ${bold('q/Esc')} background   ${bold('n')} incoming request   ${bold('v')} state   ${bold('Ctrl+C')} quit`;
  }

  private widgetRow(agent: PrototypeAgent): string {
    const oldest = agent.requests.toSorted(
      (left, right) => left.requestedAt - right.requestedAt,
    )[0]!;
    return `  ${warning('⚠')} ${agent.name} ${warning('needs input')} · ${this.formatAge(oldest.requestedAt)} · ${agent.requests.length} request${agent.requests.length === 1 ? '' : 's'} · ${oldest.title}`;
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

  private boxTop(
    width: number,
    title: string,
    color: 'warning' | 'success',
  ): string {
    const styledTitle = color === 'warning' ? warning(title) : success(title);
    const remaining = Math.max(0, width - visibleWidth(title) - 2);
    return this.fit(`╭${styledTitle}${'─'.repeat(remaining)}╮`, width);
  }

  private boxLine(width: number, content: string): string {
    const inner = Math.max(1, width - 2);
    return this.fit(`│${this.pad(content, inner)}│`, width);
  }

  private boxBottom(width: number): string {
    return this.fit(`╰${'─'.repeat(Math.max(0, width - 2))}╯`, width);
  }

  private fit(text: string, width: number): string {
    return truncateToWidth(text, width, '', true);
  }

  private pad(text: string, width: number): string {
    const fitted = truncateToWidth(text, width, '', true);
    return fitted + ' '.repeat(Math.max(0, width - visibleWidth(fitted)));
  }
}

function main(): void {
  const terminal = new ProcessTerminal();
  const tui = new TUI(terminal);
  if (process.argv.includes('--snapshot')) {
    const snapshot = new InteractivePeekPrototype(tui, () => undefined);
    process.stdout.write(`${snapshot.render(120).join('\n')}\n`);
    snapshot.dispose();
    return;
  }

  let app: InteractivePeekPrototype;
  let stopped = false;
  const quit = () => {
    if (stopped) return;
    stopped = true;
    app.dispose();
    tui.stop();
  };
  app = new InteractivePeekPrototype(tui, quit);
  tui.addChild(app);
  tui.setFocus(app);
  tui.start();
}

main();
