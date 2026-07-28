import {
  AssistantMessageComponent,
  getMarkdownTheme,
  SessionManager,
  ToolExecutionComponent,
  UserMessageComponent,
} from '@earendil-works/pi-coding-agent';
import {
  Container,
  Editor,
  matchesKey,
  Text,
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type Focusable,
  type TUI,
} from '@earendil-works/pi-tui';
import * as fs from 'node:fs';
import * as net from 'node:net';

import {
  getSocketPath,
  isPeekActive,
  type AgentInfo,
  type AgentInputRequest,
} from './core.js';

import type { AssistantMessage } from '@earendil-works/pi-ai';
/* eslint-disable eslint/no-control-regex, typescript/no-explicit-any -- Pi session events are dynamic and OSC markers contain terminal controls. */
import type { Theme } from '@earendil-works/pi-coding-agent';

const OSC133_PROMPT_MARKER_RE = /\x1b\]133;[ABC]\x07/g;
const AGENT_RUNTIME_STATUSES = new Set([
  'starting',
  'running',
  'needs_input',
  'completed',
  'failed',
  'interrupted',
  'closed',
]);

function isAgentRuntimeStatus(value: unknown): value is AgentInfo['status'] {
  return typeof value === 'string' && AGENT_RUNTIME_STATUSES.has(value);
}

function isAgentInputRequest(value: unknown): value is AgentInputRequest {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'kind' in value &&
    value.kind === 'conversation' &&
    'title' in value &&
    typeof value.title === 'string' &&
    'content' in value &&
    typeof value.content === 'string' &&
    'requestedAt' in value &&
    typeof value.requestedAt === 'number'
  );
}

function stripPromptMarkers(lines: Array<string>): Array<string> {
  return lines.map((line) => line.replace(OSC133_PROMPT_MARKER_RE, ''));
}

export class SubagentPeekOverlay implements Focusable {
  private readonly sessionFile: string;
  private readonly cwd: string;
  private readonly modelName: string;
  private sessionManager: SessionManager | null = null;
  private lastFileSize = 0;
  private readonly chatContainer = new Container();
  private scrollOffset = 0;
  private followMode = true;
  private socket: net.Socket | null = null;
  private socketBuffer = '';
  private status: 'thinking' | 'streaming' | 'tool' | 'needs-input' | 'done' =
    'done';
  private streamingComponent: AssistantMessageComponent | null = null;
  private streamingMessage: AssistantMessage | null = null;
  private readonly pendingTools = new Map<string, ToolExecutionComponent>();
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private lastConnectAttemptAt = 0;
  private cachedLines: Array<string> | null = null;
  private cachedWidth: number | null = null;
  private readonly answerEditor: Editor;
  private submittingAnswer = false;
  private answerError?: string;
  private focusState = false;

  get focused(): boolean {
    return this.focusState;
  }

  set focused(value: boolean) {
    this.focusState = value;
    this.answerEditor.focused = value;
  }

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private info: AgentInfo,
    private readonly done: (navigation?: 'previous' | 'next') => void,
    private readonly answerConversation: (
      requestId: string,
      message: string,
    ) => Promise<void>,
  ) {
    this.sessionFile = info.sessionFile;
    this.cwd = info.cwd;
    this.modelName = info.modelId || info.model;
    const editorTheme: EditorTheme = {
      borderColor: (text) => theme.fg('warning', text),
      selectList: {
        selectedPrefix: (text) => theme.fg('accent', text),
        selectedText: (text) => theme.fg('accent', text),
        description: (text) => theme.fg('muted', text),
        scrollInfo: (text) => theme.fg('dim', text),
        noMatch: (text) => theme.fg('warning', text),
      },
    };
    this.answerEditor = new Editor(tui, editorTheme);
    this.answerEditor.onSubmit = (value) => this.submitAnswer(value);
    this.loadInfo();
    this.loadSession();
    this.rebuildChat();
    this.connectSocket();
    this.pollInterval = setInterval(() => this.poll(), 200);
  }

  private loadInfo(): boolean {
    try {
      const parsed: unknown = JSON.parse(
        fs.readFileSync(this.info.infoFile, 'utf8'),
      );
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        !('status' in parsed) ||
        !isAgentRuntimeStatus(parsed.status)
      )
        return false;
      const inputRequests =
        'inputRequests' in parsed &&
        Array.isArray(parsed.inputRequests) &&
        parsed.inputRequests.every(isAgentInputRequest)
          ? parsed.inputRequests
          : [];
      const changed =
        parsed.status !== this.info.status ||
        JSON.stringify(inputRequests) !==
          JSON.stringify(this.info.inputRequests ?? []);
      this.info = {
        ...this.info,
        status: parsed.status,
        inputRequests,
      };
      if (parsed.status === 'needs_input') this.status = 'needs-input';
      else if (
        parsed.status === 'completed' ||
        parsed.status === 'failed' ||
        parsed.status === 'interrupted' ||
        parsed.status === 'closed'
      )
        this.status = 'done';
      return changed;
    } catch {
      return false;
    }
  }

  private conversationRequest(): AgentInputRequest | undefined {
    return this.info.inputRequests?.find(
      (request) => request.kind === 'conversation',
    );
  }

  private loadSession(): void {
    try {
      if (!fs.existsSync(this.sessionFile)) return;
      this.sessionManager = SessionManager.open(this.sessionFile);
      this.lastFileSize = fs.statSync(this.sessionFile).size;
    } catch {
      this.sessionManager = null;
    }
  }

  private rebuildChat(): void {
    this.invalidateCache();
    this.chatContainer.clear();
    this.pendingTools.clear();
    if (!this.sessionManager) return;
    const context = this.sessionManager.buildSessionContext();
    for (const message of context.messages) {
      if (message.role === 'user') {
        const text = this.getUserText(message);
        if (text)
          this.chatContainer.addChild(
            new UserMessageComponent(text, getMarkdownTheme()),
          );
        continue;
      }
      if (message.role === 'assistant') {
        this.chatContainer.addChild(
          new AssistantMessageComponent(message, true, getMarkdownTheme()),
        );
        for (const content of message.content) {
          if (content.type !== 'toolCall') continue;
          const component = this.createToolComponent(
            content.name,
            content.id,
            content.arguments,
          );
          this.chatContainer.addChild(component);
          if (
            message.stopReason === 'aborted' ||
            message.stopReason === 'error'
          ) {
            component.updateResult({
              content: [
                {
                  type: 'text',
                  text:
                    message.errorMessage ||
                    (message.stopReason === 'aborted'
                      ? 'Operation aborted'
                      : 'Error'),
                },
              ],
              isError: true,
            });
          } else {
            this.pendingTools.set(content.id, component);
          }
        }
        continue;
      }
      if (message.role === 'toolResult') {
        const component = this.pendingTools.get(message.toolCallId);
        if (component) {
          component.updateResult(message);
          this.pendingTools.delete(message.toolCallId);
        }
      }
    }
    const request = this.conversationRequest();
    if (request) {
      this.chatContainer.addChild(
        new Text(
          `${this.theme.fg('warning', this.theme.bold(request.title))}\n${request.content}`,
          1,
          1,
        ),
      );
    }
  }

  private createToolComponent(
    name: string,
    id: string,
    args: any,
  ): ToolExecutionComponent {
    return new ToolExecutionComponent(
      name,
      id,
      args,
      {},
      undefined,
      this.tui,
      this.cwd,
    );
  }

  private getUserText(message: any): string {
    if (typeof message.content === 'string') return message.content;
    if (!Array.isArray(message.content)) return '';
    return message.content
      .filter((part: any) => part.type === 'text' && part.text)
      .map((part: any) => part.text)
      .join('\n');
  }

  private connectSocket(): void {
    this.lastConnectAttemptAt = Date.now();
    try {
      const socket = net.connect(getSocketPath(this.info.id));
      this.socket = socket;
      this.socketBuffer = '';
      socket.on('error', () => {
        if (this.socket === socket) this.socket = null;
      });
      socket.on('close', () => {
        if (this.socket === socket) this.socket = null;
        this.cleanupStreaming();
        this.loadInfo();
        this.status =
          this.info.status === 'needs_input' ? 'needs-input' : 'done';
        this.loadSession();
        this.rebuildChat();
        this.tui.requestRender();
      });
      socket.on('data', (data) => {
        this.socketBuffer += data.toString();
        const lines = this.socketBuffer.split('\n');
        this.socketBuffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            this.handleEvent(JSON.parse(line));
          } catch {}
        }
      });
    } catch {
      this.socket = null;
    }
  }

  private handleEvent(event: any): void {
    if (event.type === 'sync') {
      this.loadInfo();
      this.loadSession();
      this.rebuildChat();
      const syncStatus = event.status || 'done';
      this.status =
        syncStatus === 'done' && this.info.status === 'needs_input'
          ? 'needs-input'
          : syncStatus;
      if (event.userMessage) {
        const text = this.getUserText(event.userMessage);
        if (text)
          this.chatContainer.addChild(
            new UserMessageComponent(text, getMarkdownTheme()),
          );
      }
      if (event.partialMessage) {
        this.streamingMessage = event.partialMessage;
        this.streamingComponent = new AssistantMessageComponent(
          undefined,
          true,
          getMarkdownTheme(),
        );
        this.chatContainer.addChild(this.streamingComponent);
        this.streamingComponent.updateContent(this.streamingMessage!);
        this.syncToolComponentsFromMessage();
      }
      for (const activeTool of event.activeTools ?? []) {
        let component = this.pendingTools.get(activeTool.toolCallId);
        if (!component) {
          component = this.createToolComponent(
            activeTool.toolName,
            activeTool.toolCallId,
            activeTool.args,
          );
          this.chatContainer.addChild(component);
          this.pendingTools.set(activeTool.toolCallId, component);
        }
        if (activeTool.result) {
          component.updateResult({
            ...activeTool.result,
            isError: activeTool.isError ?? false,
          });
          this.pendingTools.delete(activeTool.toolCallId);
        } else if (activeTool.partialResult) {
          component.updateResult(
            { ...activeTool.partialResult, isError: false },
            true,
          );
        }
      }
    } else if (event.type === 'message_start') {
      if (event.message?.role === 'user') {
        const text = this.getUserText(event.message);
        if (text)
          this.chatContainer.addChild(
            new UserMessageComponent(text, getMarkdownTheme()),
          );
      } else if (event.message?.role === 'assistant') {
        this.cleanupStreaming();
        this.streamingMessage = event.message;
        this.streamingComponent = new AssistantMessageComponent(
          undefined,
          true,
          getMarkdownTheme(),
        );
        this.chatContainer.addChild(this.streamingComponent);
        this.streamingComponent.updateContent(this.streamingMessage!);
        this.status = 'thinking';
      }
    } else if (
      event.type === 'message_update' &&
      event.message?.role === 'assistant'
    ) {
      this.ensureStreamingComponent();
      this.streamingMessage = event.message;
      this.streamingComponent!.updateContent(this.streamingMessage!);
      const delta = event.assistantMessageEvent;
      if (delta?.type === 'thinking_delta') this.status = 'thinking';
      if (delta?.type === 'text_delta') this.status = 'streaming';
      this.syncToolComponentsFromMessage();
    } else if (event.type === 'message_end') {
      if (this.streamingComponent && event.message?.role === 'assistant') {
        this.streamingMessage = event.message;
        this.streamingComponent.updateContent(this.streamingMessage!);
        if (
          event.message.stopReason === 'aborted' ||
          event.message.stopReason === 'error'
        ) {
          const errorMessage = event.message.errorMessage || 'Error';
          for (const component of this.pendingTools.values()) {
            component.updateResult({
              content: [{ type: 'text', text: errorMessage }],
              isError: true,
            });
          }
          this.pendingTools.clear();
        } else {
          for (const component of this.pendingTools.values())
            component.setArgsComplete();
        }
        this.streamingComponent = null;
        this.streamingMessage = null;
      }
    } else if (event.type === 'tool_execution_start') {
      this.status = 'tool';
      if (event.toolCallId && !this.pendingTools.has(event.toolCallId)) {
        const component = this.createToolComponent(
          event.toolName,
          event.toolCallId,
          event.args,
        );
        this.chatContainer.addChild(component);
        this.pendingTools.set(event.toolCallId, component);
      }
    } else if (event.type === 'tool_execution_update' && event.toolCallId) {
      const component = this.pendingTools.get(event.toolCallId);
      if (component && event.partialResult)
        component.updateResult(
          { ...event.partialResult, isError: false },
          true,
        );
    } else if (event.type === 'tool_execution_end' && event.toolCallId) {
      const component = this.pendingTools.get(event.toolCallId);
      if (component) {
        component.updateResult({
          ...event.result,
          isError: event.isError ?? false,
        });
        this.pendingTools.delete(event.toolCallId);
      }
    } else if (event.type === 'agent_settled') {
      this.cleanupStreaming();
      this.loadInfo();
      this.loadSession();
      this.rebuildChat();
      this.status = this.info.status === 'needs_input' ? 'needs-input' : 'done';
    }
    this.invalidateCache();
    if (this.followMode) this.scrollOffset = Number.MAX_SAFE_INTEGER;
    this.tui.requestRender();
  }

  private syncToolComponentsFromMessage(): void {
    if (!this.streamingMessage) return;
    for (const content of this.streamingMessage.content) {
      if (content.type !== 'toolCall') continue;
      const existing = this.pendingTools.get(content.id);
      if (existing) {
        existing.updateArgs(content.arguments);
      } else {
        const component = this.createToolComponent(
          content.name,
          content.id,
          content.arguments,
        );
        this.chatContainer.addChild(component);
        this.pendingTools.set(content.id, component);
      }
    }
  }

  private ensureStreamingComponent(): void {
    if (this.streamingComponent) return;
    this.streamingMessage = {
      role: 'assistant',
      content: [],
      api: '',
      provider: '',
      model: '',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    this.streamingComponent = new AssistantMessageComponent(
      undefined,
      true,
      getMarkdownTheme(),
    );
    this.chatContainer.addChild(this.streamingComponent);
    this.streamingComponent.updateContent(this.streamingMessage);
  }

  private cleanupStreaming(): void {
    if (this.streamingComponent)
      this.chatContainer.removeChild(this.streamingComponent);
    this.streamingComponent = null;
    this.streamingMessage = null;
    this.pendingTools.clear();
  }

  private poll(): void {
    if (
      !this.socket &&
      isPeekActive(this.info.id) &&
      Date.now() - this.lastConnectAttemptAt >= 2000
    )
      this.connectSocket();
    const infoChanged = this.loadInfo();
    let sessionChanged = false;
    try {
      sessionChanged = fs.statSync(this.sessionFile).size !== this.lastFileSize;
      if (sessionChanged) this.loadSession();
    } catch {}
    if (!infoChanged && !sessionChanged) return;
    if (!this.streamingComponent) this.rebuildChat();
    this.invalidateCache();
    if (this.followMode) this.scrollOffset = Number.MAX_SAFE_INTEGER;
    this.tui.requestRender();
  }

  private submitAnswer(value: string): void {
    const request = this.conversationRequest();
    if (!request || this.submittingAnswer || !value.trim()) return;
    this.submittingAnswer = true;
    this.answerError = undefined;
    this.invalidateCache();
    this.tui.requestRender();
    this.answerConversation(request.id, value)
      .then(() => {
        this.submittingAnswer = false;
        this.answerEditor.setText('');
        this.loadInfo();
        this.loadSession();
        this.rebuildChat();
        this.invalidateCache();
        this.tui.requestRender();
        return undefined;
      })
      .catch((error: unknown) => {
        this.submittingAnswer = false;
        this.answerError =
          error instanceof Error ? error.message : String(error);
        this.invalidateCache();
        this.tui.requestRender();
      });
  }

  handleInput(data: string): void {
    if (this.conversationRequest()) {
      if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
        this.dispose();
        this.done();
      } else if (matchesKey(data, 'alt+left')) {
        this.dispose();
        this.done('previous');
      } else if (matchesKey(data, 'alt+right')) {
        this.dispose();
        this.done('next');
      } else if (matchesKey(data, 'pageUp') || matchesKey(data, 'ctrl+u')) {
        this.followMode = false;
        this.scrollOffset = Math.max(0, this.scrollOffset - 15);
        this.tui.requestRender();
      } else if (matchesKey(data, 'pageDown') || matchesKey(data, 'ctrl+d')) {
        this.scrollOffset += 15;
        this.tui.requestRender();
      } else if (!this.submittingAnswer) {
        this.answerEditor.handleInput(data);
        this.invalidateCache();
        this.tui.requestRender();
      }
      return;
    }

    if (
      matchesKey(data, 'escape') ||
      matchesKey(data, 'ctrl+c') ||
      data === 'q'
    ) {
      this.dispose();
      this.done();
    } else if (matchesKey(data, 'left')) {
      this.dispose();
      this.done('previous');
    } else if (matchesKey(data, 'right')) {
      this.dispose();
      this.done('next');
    } else if (matchesKey(data, 'up') || data === 'k') {
      this.followMode = false;
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.tui.requestRender();
    } else if (matchesKey(data, 'down') || data === 'j') {
      this.scrollOffset++;
      this.tui.requestRender();
    } else if (matchesKey(data, 'pageUp') || matchesKey(data, 'ctrl+u')) {
      this.followMode = false;
      this.scrollOffset = Math.max(0, this.scrollOffset - 15);
      this.tui.requestRender();
    } else if (matchesKey(data, 'pageDown') || matchesKey(data, 'ctrl+d')) {
      this.scrollOffset += 15;
      this.tui.requestRender();
    } else if (data === 'g') {
      this.followMode = false;
      this.scrollOffset = 0;
      this.tui.requestRender();
    } else if (data === 'G' || matchesKey(data, 'shift+g')) {
      this.followMode = true;
      this.scrollOffset = Number.MAX_SAFE_INTEGER;
      this.tui.requestRender();
    }
  }

  private invalidateCache(): void {
    this.cachedLines = null;
    this.cachedWidth = null;
  }

  invalidate(): void {
    this.chatContainer.invalidate();
    this.invalidateCache();
  }

  render(width: number): Array<string> {
    const innerWidth = Math.max(20, width - 2);
    const title = ` ${this.info.taskName} `;
    const modelTag = this.modelName
      ? `[${truncateToWidth(this.modelName, 18)}] `
      : '';
    const statusIcon = {
      thinking: '◐',
      streaming: '●',
      tool: '◑',
      'needs-input': '?',
      done: '✓',
    }[this.status];
    const statusColor = {
      thinking: 'warning',
      streaming: 'success',
      tool: 'accent',
      'needs-input': 'warning',
      done: 'success',
    }[this.status];
    const statusText = ` ${statusIcon} ${this.status} `;
    const headerWidth =
      visibleWidth(title) + visibleWidth(modelTag) + visibleWidth(statusText);
    const lines = [
      this.theme.fg('border', '╭') +
        this.theme.fg('accent', title) +
        this.theme.fg('dim', modelTag) +
        this.theme.fg(
          'border',
          '─'.repeat(Math.max(0, innerWidth - headerWidth)),
        ) +
        this.theme.fg(statusColor as any, statusText) +
        this.theme.fg('border', '╮'),
    ];
    const addFramedLine = (line: string) => {
      const clipped = truncateToWidth(line, innerWidth);
      lines.push(
        this.theme.fg('border', '│') +
          clipped +
          ' '.repeat(Math.max(0, innerWidth - visibleWidth(clipped))) +
          this.theme.fg('border', '│'),
      );
    };

    let contentLines: Array<string>;
    if (this.cachedLines && this.cachedWidth === innerWidth)
      contentLines = this.cachedLines;
    else {
      contentLines = stripPromptMarkers(this.chatContainer.render(innerWidth));
      this.cachedLines = contentLines;
      this.cachedWidth = innerWidth;
    }

    const request = this.conversationRequest();
    const composerLines = request
      ? this.answerEditor.render(innerWidth).slice(-5)
      : [];
    const errorLines = this.answerError ? 1 : 0;
    const maxHeight = Math.min(60, Math.max(8, this.tui.terminal.rows - 4));
    const reservedLines = request ? 5 + composerLines.length + errorLines : 4;
    const maxVisible = Math.max(2, maxHeight - reservedLines);
    const maxScroll = Math.max(0, contentLines.length - maxVisible);
    this.scrollOffset = Math.min(this.scrollOffset, maxScroll);
    const visible = contentLines.slice(
      this.scrollOffset,
      this.scrollOffset + maxVisible,
    );
    for (const line of visible) addFramedLine(line);
    for (let index = visible.length; index < maxVisible; index++)
      addFramedLine('');

    const scrollInfo =
      contentLines.length > maxVisible
        ? `${this.scrollOffset + 1}-${Math.min(this.scrollOffset + maxVisible, contentLines.length)}/${contentLines.length}`
        : `${contentLines.length}L`;
    const followIcon = this.followMode
      ? this.theme.fg('success', '●')
      : this.theme.fg('dim', '○');
    lines.push(this.theme.fg('border', '├' + '─'.repeat(innerWidth) + '┤'));
    if (request) {
      addFramedLine(
        ` ${this.theme.fg('warning', this.submittingAnswer ? 'Sending answer…' : 'Answer directly (Enter to send):')}`,
      );
      for (const line of composerLines) addFramedLine(line);
      if (this.answerError)
        addFramedLine(` ${this.theme.fg('error', this.answerError)}`);
    }
    const footer = request
      ? ` ${scrollInfo} ${followIcon} │ Enter answer │ PgUp/PgDn scroll │ Alt+←/→ agent │ Esc close `
      : ` ${scrollInfo} ${followIcon} │ ←/→ agent │ j/k scroll │ g/G top/end │ q close `;
    addFramedLine(this.theme.fg('dim', footer));
    lines.push(this.theme.fg('border', '╰' + '─'.repeat(innerWidth) + '╯'));
    return lines;
  }

  dispose(): void {
    if (this.pollInterval) clearInterval(this.pollInterval);
    this.pollInterval = null;
    this.socket?.end();
    this.socket = null;
  }
}
