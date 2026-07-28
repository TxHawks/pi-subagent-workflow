import { CONFIG_DIR_NAME, getAgentDir } from '@earendil-works/pi-coding-agent';
/* eslint-disable eslint/no-param-reassign, eslint/no-use-before-define, typescript/no-explicit-any -- Pi RPC events and mutable runtime records are intentionally dynamic. */
import {
  spawn as spawnChild,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Type } from 'typebox';

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export const PACKAGE_BASENAME = 'pi-codex-subagents';
export const SUBAGENT_DIR = path.join(getAgentDir(), PACKAGE_BASENAME);
const CONFIG_PATH = path.join(SUBAGENT_DIR, 'config.json');
const AGENTS_DIR = path.join(SUBAGENT_DIR, 'agents');
const SOCKET_DIR = path.join(
  os.tmpdir(),
  PACKAGE_BASENAME,
  os.userInfo().username,
  'sockets',
);

export const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
export const DEFAULT_THINKING = 'high';
export const DEFAULT_TOOLS = 'read,bash,grep,find,ls';

const SUBAGENT_DONE_TOOL_NAME = 'subagent_done';
const SUBAGENT_LIFECYCLE_EXTENSION_PATH = fileURLToPath(import.meta.url);
const CONVERSATION_REQUEST_TITLE = 'Awaiting human response';
const CONVERSATION_ANSWER_ACTIVITY = 'Human answered in peek.';

export default function registerSubagentLifecycle(pi: ExtensionAPI): void {
  pi.registerTool({
    name: SUBAGENT_DONE_TOOL_NAME,
    label: 'Complete Subagent',
    description:
      'Declare that the assigned subagent task is actually complete. Ask human questions inline and end the turn without calling subagent_done. After providing the final response, call subagent_done as the final and sole tool call in its batch.',
    promptSnippet:
      'Explicitly declare completion only after providing the final response',
    promptGuidelines: [
      'Ask any human question inline and end the turn without calling subagent_done.',
      'When the assigned task is actually complete, provide the final response and call subagent_done in that same assistant response.',
      'Call subagent_done as the final and sole tool call in its batch.',
    ],
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [
          { type: 'text' as const, text: 'Subagent completion declared.' },
        ],
        details: {},
        terminate: true,
      };
    },
  });
}

const THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
const FINAL_STATUSES = new Set<AgentRuntimeStatus>([
  'completed',
  'failed',
  'interrupted',
  'closed',
]);

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export type AgentRuntimeStatus =
  | 'starting'
  | 'running'
  | 'needs_input'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'closed';

export interface SubagentConfig {
  storageDir?: string;
  defaults?: {
    skills?: Array<string>;
    extensions?: Array<string>;
  };
}

export interface AgentDefinition {
  name: string;
  description?: string;
  hint?: string;
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
  tools?: string;
  skills?: Array<string>;
  extensions?: Array<string>;
  prompt?: string;
}

export interface AgentInputRequest {
  id: string;
  kind: 'conversation';
  title: string;
  content: string;
  requestedAt: number;
}

export interface AgentInfo {
  id: string;
  taskName: string;
  canonicalName: string;
  parentSessionId: string;
  parentSessionFile?: string;
  agentType?: string;
  provider: string;
  modelId: string;
  model: string;
  thinking?: ThinkingLevel;
  tools?: string;
  skills?: Array<string>;
  skillPaths?: Array<string>;
  extensions?: Array<string>;
  extensionPaths?: Array<string>;
  cwd: string;
  sessionFile: string;
  infoFile: string;
  logFile: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  closedAt?: number;
  lastActivity?: number;
  messageCount: number;
  status: AgentRuntimeStatus;
  inputRequests?: Array<AgentInputRequest>;
  lastTaskMessage?: string;
  finalResponse?: string;
  error?: string;
}

export interface AgentListEntry {
  agent_name: string;
  agent_status: AgentRuntimeStatus;
  last_task_message: string | null;
  parent_session_id?: string;
}

export interface AgentResponseEntry {
  agent_name: string;
  status: AgentRuntimeStatus;
  finalResponse?: string;
  error?: string;
  last_task_message: string | null;
}

export interface SpawnAgentParams {
  task_name: string;
  message: string;
  agent_type?: string;
  skills?: Array<string>;
  loadedSkillPaths?: Record<string, string>;
  cwd: string;
  parentSessionId: string;
  parentSessionFile?: string;
  inheritedProvider: string;
  inheritedModelId: string;
  inheritedThinking?: ThinkingLevel;
  inheritedTools?: string;
}

interface PendingRequest {
  resolve: (data: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ChildRpcLaunch {
  command: string;
  args: Array<string>;
  cwd: string;
  env: NodeJS.ProcessEnv;
  detached: boolean;
}

interface ChildRpcAdapter {
  spawn(launch: ChildRpcLaunch): ChildProcessWithoutNullStreams;
}

interface AgentEventSink {
  start(): void;
  broadcast(event: any): void;
  stop(): void;
}

interface RuntimeClock {
  now(): number;
  setTimeout(
    callback: () => void,
    milliseconds: number,
  ): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
  delay(milliseconds: number, signal?: AbortSignal): Promise<void>;
}

interface AgentManagerOptions {
  childRpcAdapter?: ChildRpcAdapter;
  clock?: RuntimeClock;
  runsDir?: string;
  config?: SubagentConfig;
  eventSinkFactory?: (agentId: string) => AgentEventSink;
}

const PROCESS_CHILD_RPC_ADAPTER: ChildRpcAdapter = {
  spawn: (launch) =>
    spawnChild(launch.command, launch.args, {
      cwd: launch.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: launch.env,
      detached: launch.detached,
    }),
};

const REAL_CLOCK: RuntimeClock = {
  now: () => Date.now(),
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeout: (timer) => clearTimeout(timer),
  delay: async (milliseconds, signal) => {
    await delay(milliseconds, undefined, { signal });
  },
};

interface LiveAgent {
  info: AgentInfo;
  proc: ChildProcessWithoutNullStreams;
  broadcaster: AgentEventSink;
  logger: SessionLogger;
  pending: Map<string, PendingRequest>;
  reqId: number;
  stderr: string;
  closed: boolean;
  processFinished: boolean;
  termination?: Promise<void>;
  finalizedRun: boolean;
  completionDeclared: boolean;
  candidateResponse: string;
  candidateError?: string;
}

interface MailboxEvent {
  id: string;
  parentSessionId: string;
  agentName: string;
  status: AgentRuntimeStatus;
  finalResponse?: string;
  error?: string;
  createdAt: number;
}

interface RemovedMailboxEvent {
  index: number;
  event: MailboxEvent;
}

interface PromptSnapshot {
  info: AgentInfo;
  finalizedRun: boolean;
  completionDeclared: boolean;
  candidateResponse: string;
  candidateError?: string;
  removedMailboxEvents: Array<RemovedMailboxEvent>;
  hadDefaultWaitTargets: boolean;
  wasDefaultWaitTarget: boolean;
}

interface Waiter {
  parentSessionId: string;
  targets?: Set<string>;
  resolve: (event: MailboxEvent) => void;
}

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new Error('Wait canceled.');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

function expandHome(value: string): string {
  return value === '~'
    ? os.homedir()
    : value.startsWith('~/')
      ? path.join(os.homedir(), value.slice(2))
      : value;
}

function stringList(value: unknown): Array<string> | undefined {
  const entries = Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : typeof value === 'string'
      ? value.split(',')
      : [];
  const normalized = entries.map((entry) => entry.trim()).filter(Boolean);
  return normalized.length ? normalized : undefined;
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return (
    typeof value === 'string' &&
    (THINKING_LEVELS as ReadonlyArray<string>).includes(value)
  );
}

function normalizeConfig(value: unknown): SubagentConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const defaultsRaw =
    raw.defaults &&
    typeof raw.defaults === 'object' &&
    !Array.isArray(raw.defaults)
      ? (raw.defaults as Record<string, unknown>)
      : undefined;
  const defaults = defaultsRaw
    ? {
        ...(stringList(defaultsRaw.skills)
          ? { skills: stringList(defaultsRaw.skills) }
          : {}),
        ...(stringList(defaultsRaw.extensions)
          ? { extensions: stringList(defaultsRaw.extensions) }
          : {}),
      }
    : undefined;
  return {
    ...(typeof raw.storageDir === 'string' && raw.storageDir.trim()
      ? { storageDir: raw.storageDir.trim() }
      : {}),
    ...(defaults && Object.keys(defaults).length ? { defaults } : {}),
  };
}

export function loadSubagentConfig(): SubagentConfig {
  try {
    if (fs.existsSync(CONFIG_PATH))
      return normalizeConfig(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
  } catch {}
  return {};
}

export function getRunsDir(): string {
  const configured = loadSubagentConfig().storageDir;
  if (configured) {
    const expanded = expandHome(configured);
    return path.isAbsolute(expanded)
      ? expanded
      : path.resolve(SUBAGENT_DIR, expanded);
  }
  return path.join(
    os.tmpdir(),
    PACKAGE_BASENAME,
    os.userInfo().username,
    'runs',
  );
}

function ensureBaseDirs(runsDir = getRunsDir()): void {
  fs.mkdirSync(AGENTS_DIR, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(SOCKET_DIR, { recursive: true });
}

export function parentScopeKey(parentSessionId: string): string {
  return createHash('sha256')
    .update(parentSessionId)
    .digest('hex')
    .slice(0, 24);
}

export function taskStorageKey(taskName: string): string {
  return createHash('sha256').update(taskName).digest('hex').slice(0, 24);
}

function scopeDir(parentSessionId: string, runsDir = getRunsDir()): string {
  return path.join(runsDir, parentScopeKey(parentSessionId));
}

function normalizeTaskName(name: string): string {
  const normalized = name.trim().replace(/^\/+|\/+$/g, '');
  if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(normalized)) {
    throw new Error(
      'task_name must use letters, digits, underscores, dashes, and optional slash path separators',
    );
  }
  return normalized;
}

function saveInfo(info: AgentInfo, now = Date.now()): void {
  fs.mkdirSync(path.dirname(info.infoFile), { recursive: true });
  info.updatedAt = now;
  const temporary = `${info.infoFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(info, null, 2));
  fs.renameSync(temporary, info.infoFile);
}

function readInfoFile(file: string): AgentInfo | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as AgentInfo;
  } catch {
    return undefined;
  }
}

function readScopeInfos(
  parentSessionId: string,
  runsDir = getRunsDir(),
): Array<AgentInfo> {
  const directory = scopeDir(parentSessionId, runsDir);
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.info.json'))
    .flatMap((name) => {
      const info = readInfoFile(path.join(directory, name));
      return info ? [info] : [];
    })
    .toSorted(
      (a, b) =>
        (b.lastActivity ?? b.updatedAt ?? b.createdAt) -
        (a.lastActivity ?? a.updatedAt ?? a.createdAt),
    );
}

function readAllInfos(runsDir = getRunsDir()): Array<AgentInfo> {
  const root = runsDir;
  if (!fs.existsSync(root)) return [];
  const infos: Array<AgentInfo> = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '_outputs') continue;
    const directory = path.join(root, entry.name);
    for (const name of fs.readdirSync(directory)) {
      if (!name.endsWith('.info.json')) continue;
      const info = readInfoFile(path.join(directory, name));
      if (info) infos.push(info);
    }
  }
  return infos.toSorted(
    (a, b) =>
      (b.lastActivity ?? b.updatedAt ?? b.createdAt) -
      (a.lastActivity ?? a.updatedAt ?? a.createdAt),
  );
}

export function getAgent(
  name: string,
  parentSessionId: string,
): AgentInfo | null {
  const taskName = normalizeTaskName(name);
  return (
    readScopeInfos(parentSessionId).find(
      (info) => info.taskName === taskName,
    ) ?? null
  );
}

export function parseAgentDefinitionText(
  text: string,
  fallbackName: string,
): AgentDefinition {
  const match = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  const attrs: Record<string, string> = {};
  if (match) {
    for (const line of (match[1] ?? '').split(/\r?\n/)) {
      const entry = line.match(/^([A-Za-z0-9_-]+):\s*(.*?)\s*$/);
      if (entry) {
        const [, key, value] = entry;
        if (key !== undefined)
          attrs[key] = (value ?? '').replace(/^['"]|['"]$/g, '');
      }
    }
  }
  return {
    name: attrs.name || fallbackName,
    description: attrs.description,
    hint: attrs.hint || attrs.caller_hint,
    provider: attrs.provider,
    model: attrs.model,
    thinking: isThinkingLevel(attrs.thinking) ? attrs.thinking : undefined,
    tools: attrs.tools,
    skills: stringList(attrs.skills),
    extensions: stringList(attrs.extensions),
    prompt: (match ? text.slice(match[0].length) : text).trim() || undefined,
  };
}

export function listAgentDefinitions(): Array<AgentDefinition> {
  ensureBaseDirs();
  const definitions: Array<AgentDefinition> = [];
  for (const name of fs.readdirSync(AGENTS_DIR)) {
    if (!name.endsWith('.md')) continue;
    try {
      definitions.push(
        parseAgentDefinitionText(
          fs.readFileSync(path.join(AGENTS_DIR, name), 'utf8'),
          name.replace(/\.md$/, ''),
        ),
      );
    } catch {}
  }
  return definitions.toSorted((a, b) => a.name.localeCompare(b.name));
}

export function getAgentDefinition(name?: string): AgentDefinition | undefined {
  return name
    ? listAgentDefinitions().find((definition) => definition.name === name)
    : undefined;
}

export function getAgentDefinitionsDescription(): string {
  const definitions = listAgentDefinitions();
  if (!definitions.length)
    return `No agent templates found. Add markdown files to ${AGENTS_DIR}.`;
  return definitions
    .map((definition) => {
      let line = `- \`${definition.name}\`${definition.description ? ` — ${definition.description}` : ''}`;
      if (definition.provider && definition.model)
        line += ` — model: ${definition.provider}/${definition.model}`;
      if (definition.thinking) line += ` — thinking: ${definition.thinking}`;
      if (definition.extensions?.length)
        line += ` — extensions: ${definition.extensions.join(', ')}`;
      return definition.hint
        ? `${line}\n  Caller hint: ${definition.hint}`
        : line;
    })
    .join('\n');
}

function normalizeTools(tools: string | undefined): string {
  if (tools === undefined) return DEFAULT_TOOLS;
  return tools
    .split(',')
    .map((tool) => tool.trim())
    .filter(Boolean)
    .join(',');
}

function lifecycleToolAllowlist(tools: string): string {
  return Array.from(
    new Set([
      ...tools
        .split(',')
        .map((tool) => tool.trim())
        .filter(Boolean),
      SUBAGENT_DONE_TOOL_NAME,
    ]),
  ).join(',');
}

function normalizeList(values?: Array<string>): Array<string> | undefined {
  const normalized = Array.from(
    new Set((values ?? []).map((value) => value.trim()).filter(Boolean)),
  );
  return normalized.length ? normalized : undefined;
}

function findNearestSkillDirs(cwd: string): Array<string> {
  const directories: Array<string> = [];
  let current = cwd;
  while (true) {
    directories.push(path.join(current, CONFIG_DIR_NAME, 'skills'));
    directories.push(path.join(current, '.agents', 'skills'));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return directories;
}

function parseSkillName(content: string): string | undefined {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---/);
  const frontmatter = match?.[1] ?? content.slice(0, 2048);
  return frontmatter.match(/^name:\s*["']?([^"'\n]+)["']?\s*$/m)?.[1]?.trim();
}

function resolveSkillPath(skill: string, cwd: string): string {
  const expanded = expandHome(skill);
  if (path.isAbsolute(expanded) || expanded.startsWith('.')) {
    const candidate = path.resolve(cwd, expanded);
    if (fs.existsSync(candidate)) return candidate;
    throw new Error(`Skill path not found: ${skill}`);
  }
  const npmRoot = path.join(getAgentDir(), 'npm', 'node_modules');
  const roots = [
    path.join(getAgentDir(), 'skills'),
    path.join(os.homedir(), '.agents', 'skills'),
    ...findNearestSkillDirs(cwd),
    npmRoot,
  ];
  for (const root of roots) {
    const directDirectory = path.join(root, skill);
    if (fs.existsSync(path.join(directDirectory, 'SKILL.md')))
      return directDirectory;
    const directMarkdown = path.join(root, `${skill}.md`);
    if (fs.existsSync(directMarkdown)) return directMarkdown;
  }
  const stack = fs.existsSync(npmRoot) ? [npmRoot] : [];
  while (stack.length) {
    const directory = stack.pop()!;
    let entries: Array<fs.Dirent>;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    const skillFile = path.join(directory, 'SKILL.md');
    if (fs.existsSync(skillFile)) {
      try {
        if (parseSkillName(fs.readFileSync(skillFile, 'utf8')) === skill)
          return directory;
      } catch {}
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'node_modules' && directory !== npmRoot) continue;
      stack.push(path.join(directory, entry.name));
    }
  }
  throw new Error(`Skill not found: ${skill}`);
}

function resolveSkillPaths(
  skills: Array<string> | undefined,
  cwd: string,
  loadedSkillPaths?: Record<string, string>,
): Array<string> | undefined {
  return skills?.map(
    (skill) => loadedSkillPaths?.[skill] ?? resolveSkillPath(skill, cwd),
  );
}

function looksLikePath(value: string): boolean {
  return (
    value === '~' ||
    value.startsWith('~/') ||
    value.startsWith('.') ||
    path.isAbsolute(value)
  );
}

function resolveExtensionPath(extension: string, cwd: string): string {
  if (looksLikePath(extension)) {
    const expanded = expandHome(extension);
    const resolved = path.isAbsolute(expanded)
      ? expanded
      : path.resolve(cwd, expanded);
    if (!fs.existsSync(resolved))
      throw new Error(`Extension path not found: ${extension}`);
    return resolved;
  }
  const candidates = [
    path.join(cwd, CONFIG_DIR_NAME, 'npm', 'node_modules', extension),
    path.join(getAgentDir(), 'npm', 'node_modules', extension),
  ];
  const resolved = candidates.find((candidate) => fs.existsSync(candidate));
  if (!resolved)
    throw new Error(
      `Installed extension package not found: ${extension}. Install it with pi install first.`,
    );
  return resolved;
}

function resolveExtensionPaths(
  extensions: Array<string> | undefined,
  cwd: string,
): Array<string> | undefined {
  return extensions?.map((extension) => resolveExtensionPath(extension, cwd));
}

export interface PeekMarker {
  pid: number;
  startedAt: number;
  token: string;
}

export function getSocketPath(agentId: string): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\${PACKAGE_BASENAME}-${os.userInfo().username}-${agentId}`
    : path.join(SOCKET_DIR, `${agentId}.sock`);
}

function markerPath(agentId: string): string {
  return path.join(SOCKET_DIR, `${agentId}.peek.json`);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === 'EPERM';
  }
}

function markPeekActive(agentId: string, marker: PeekMarker): void {
  fs.mkdirSync(SOCKET_DIR, { recursive: true });
  fs.writeFileSync(markerPath(agentId), JSON.stringify(marker, null, 2));
}

function clearPeekActive(
  agentId: string,
  owner?: Pick<PeekMarker, 'pid' | 'token'>,
): void {
  try {
    if (owner && fs.existsSync(markerPath(agentId))) {
      const current = JSON.parse(fs.readFileSync(markerPath(agentId), 'utf8'));
      if (current.pid !== owner.pid || current.token !== owner.token) return;
    }
    fs.unlinkSync(markerPath(agentId));
  } catch {}
}

export function isPeekActive(agentId: string): boolean {
  try {
    if (!fs.existsSync(markerPath(agentId))) return false;
    const marker = JSON.parse(
      fs.readFileSync(markerPath(agentId), 'utf8'),
    ) as PeekMarker;
    if (processAlive(marker.pid)) return true;
    clearPeekActive(agentId, marker);
  } catch {}
  return false;
}

class SessionLogger {
  private stream: fs.WriteStream | null = null;
  constructor(private readonly file: string) {}
  write(level: string, category: string, message: string, data?: any): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    if (!this.stream)
      this.stream = fs.createWriteStream(this.file, { flags: 'a' });
    this.stream.write(
      JSON.stringify({
        ts: new Date().toISOString(),
        level,
        category,
        message,
        ...(data !== undefined ? { data } : {}),
      }) + '\n',
    );
    if (process.env.PI_SUBAGENT_DEBUG)
      console.error(`[${level}] ${category}: ${message}`, data ?? '');
  }
  info(category: string, message: string, data?: any): void {
    this.write('INFO', category, message, data);
  }
  stderr(chunk: string): void {
    this.write('STDERR', 'pi-process', chunk.trim());
  }
  close(): void {
    this.stream?.end();
    this.stream = null;
  }
}

class EventBroadcaster {
  private server: net.Server | null = null;
  private connections: Array<net.Socket> = [];
  private readonly marker: PeekMarker = {
    pid: process.pid,
    startedAt: Date.now(),
    token: randomUUID(),
  };
  private status: 'thinking' | 'streaming' | 'tool' | 'done' = 'thinking';
  private toolName?: string;
  private partialMessage: any = null;
  private userMessage: any = null;
  private readonly activeTools = new Map<
    string,
    {
      toolCallId: string;
      toolName: string;
      args: any;
      partialResult?: any;
      result?: any;
      isError?: boolean;
    }
  >();

  constructor(private readonly agentId: string) {}

  start(): void {
    fs.mkdirSync(SOCKET_DIR, { recursive: true });
    const socketPath = getSocketPath(this.agentId);
    if (process.platform !== 'win32') {
      try {
        if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
      } catch {}
    }
    this.server = net.createServer((connection) => {
      this.connections.push(connection);
      try {
        connection.write(
          JSON.stringify({
            type: 'sync',
            status: this.status,
            toolName: this.toolName,
            partialMessage: this.partialMessage,
            userMessage: this.userMessage,
            activeTools: [...this.activeTools.values()],
          }) + '\n',
        );
      } catch {}
      const remove = () => {
        this.connections = this.connections.filter(
          (candidate) => candidate !== connection,
        );
      };
      connection.on('close', remove);
      connection.on('error', remove);
    });
    this.server.on('listening', () =>
      markPeekActive(this.agentId, this.marker),
    );
    this.server.on('error', () => this.stop());
    try {
      this.server.listen(socketPath);
    } catch {
      this.stop();
    }
  }

  broadcast(event: any): void {
    if (event.type === 'message_start' && event.message?.role === 'user') {
      this.userMessage = event.message;
    } else if (
      event.type === 'message_start' &&
      event.message?.role === 'assistant'
    ) {
      this.partialMessage = event.message;
      this.status = 'thinking';
    } else if (
      event.type === 'message_update' &&
      event.message?.role === 'assistant'
    ) {
      this.partialMessage = event.message;
      const delta = event.assistantMessageEvent;
      if (delta?.type === 'thinking_delta') this.status = 'thinking';
      if (delta?.type === 'text_delta') this.status = 'streaming';
    } else if (event.type === 'tool_execution_start') {
      this.status = 'tool';
      this.toolName = event.toolName;
      if (event.toolCallId) {
        this.activeTools.set(event.toolCallId, {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        });
      }
    } else if (event.type === 'tool_execution_update' && event.toolCallId) {
      const active = this.activeTools.get(event.toolCallId);
      if (active) active.partialResult = event.partialResult;
    } else if (event.type === 'tool_execution_end' && event.toolCallId) {
      const active = this.activeTools.get(event.toolCallId);
      if (active) {
        active.result = event.result;
        active.isError = event.isError ?? false;
      }
    } else if (event.type === 'message_end') {
      if (event.message?.role === 'toolResult' && event.message.toolCallId) {
        this.activeTools.delete(event.message.toolCallId);
      }
      this.partialMessage = null;
      this.userMessage = null;
    } else if (event.type === 'agent_settled') {
      this.partialMessage = null;
      this.userMessage = null;
      this.activeTools.clear();
      this.status = 'done';
      this.toolName = undefined;
    }
    const line = JSON.stringify(event) + '\n';
    for (const connection of this.connections) {
      try {
        connection.write(line);
      } catch {}
    }
  }

  stop(): void {
    clearPeekActive(this.agentId, this.marker);
    for (const connection of this.connections) {
      try {
        connection.end();
      } catch {}
    }
    this.connections = [];
    try {
      this.server?.close();
    } catch {}
    this.server = null;
    if (process.platform !== 'win32') {
      try {
        if (fs.existsSync(getSocketPath(this.agentId)))
          fs.unlinkSync(getSocketPath(this.agentId));
      } catch {}
    }
  }
}

export class RpcJsonlDecoder {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';

  push(chunk: Buffer | string): Array<string> {
    this.buffer +=
      typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    const lines: Array<string> = [];
    while (true) {
      const index = this.buffer.indexOf('\n');
      if (index === -1) break;
      let line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      lines.push(line);
    }
    return lines;
  }

  end(): Array<string> {
    this.buffer += this.decoder.end();
    if (!this.buffer) return [];
    const line = this.buffer.endsWith('\r')
      ? this.buffer.slice(0, -1)
      : this.buffer;
    this.buffer = '';
    return [line];
  }
}

function extractTextFromMessage(message: any): string {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n\n');
}

function previewText(text: string | undefined, maxLength = 180): string | null {
  if (!text) return null;
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length <= maxLength
    ? normalized
    : `${normalized.slice(0, Math.max(0, maxLength - 1))}…`;
}

function getPiCommand(): { command: string; prefixArgs: Array<string> } {
  if (process.env.PI_SUBAGENT_PI_BIN)
    return { command: process.env.PI_SUBAGENT_PI_BIN, prefixArgs: [] };
  const currentEntry = process.argv[1];
  if (currentEntry && fs.existsSync(currentEntry))
    return { command: process.execPath, prefixArgs: [currentEntry] };
  return { command: process.execPath, prefixArgs: [] };
}

function canonicalAgentName(target: string): string {
  return target.startsWith('/') ? target : `/${target}`;
}

function targetMatches(event: MailboxEvent, targets?: Set<string>): boolean {
  return !targets || targets.has(event.agentName);
}

export function consumeFirstMatchingMailboxEvent(
  events: Array<MailboxEvent>,
  parentSessionId: string,
  targets?: Set<string>,
): MailboxEvent | undefined {
  const index = events.findIndex(
    (event) =>
      event.parentSessionId === parentSessionId &&
      targetMatches(event, targets),
  );
  if (index === -1) return undefined;
  return events.splice(index, 1)[0];
}

export class AgentManager {
  private readonly live = new Map<string, LiveAgent>();
  private readonly retirements = new Map<string, Promise<void>>();
  private readonly mailbox: Array<MailboxEvent> = [];
  private waiters: Array<Waiter> = [];
  private readonly defaultWaitAllTargets = new Map<string, Set<string>>();
  private readonly shutdownController = new AbortController();
  private readonly childRpcAdapter: ChildRpcAdapter;
  private readonly clock: RuntimeClock;
  private readonly runsDir: string;
  private readonly config: SubagentConfig | undefined;
  private readonly eventSinkFactory: (agentId: string) => AgentEventSink;

  // Keep dependency injection out of the production-facing constructor signature.
  constructor();
  constructor(options: AgentManagerOptions = {}) {
    this.childRpcAdapter = options.childRpcAdapter ?? PROCESS_CHILD_RPC_ADAPTER;
    this.clock = options.clock ?? REAL_CLOCK;
    this.runsDir = options.runsDir ?? getRunsDir();
    this.config = options.config;
    this.eventSinkFactory =
      options.eventSinkFactory ?? ((agentId) => new EventBroadcaster(agentId));
    if (options.runsDir === undefined) ensureBaseDirs(this.runsDir);
    else fs.mkdirSync(this.runsDir, { recursive: true });
  }

  private persistInfo(info: AgentInfo, updatedAt = this.clock.now()): void {
    saveInfo(info, updatedAt);
  }

  private scopeInfos(parentSessionId: string): Array<AgentInfo> {
    return readScopeInfos(parentSessionId, this.runsDir);
  }

  private allInfos(): Array<AgentInfo> {
    return readAllInfos(this.runsDir);
  }

  async spawnAgent(
    params: SpawnAgentParams,
  ): Promise<{ task_name: string; nickname: null }> {
    const taskName = normalizeTaskName(params.task_name);
    const definition = getAgentDefinition(params.agent_type);
    if (params.agent_type && !definition)
      throw new Error(`Agent template not found: ${params.agent_type}`);
    const provider =
      definition?.provider && definition.model
        ? definition.provider
        : params.inheritedProvider;
    const modelId =
      definition?.provider && definition.model
        ? definition.model
        : params.inheritedModelId;
    const config = this.config ?? loadSubagentConfig();
    const configuredSkills = definition?.skills ?? config.defaults?.skills;
    const skills = normalizeList([
      ...(configuredSkills ?? []),
      ...(params.skills ?? []),
    ]);
    const extensions = normalizeList(
      definition?.extensions ?? config.defaults?.extensions,
    );
    const tools =
      definition?.tools !== undefined
        ? normalizeTools(definition.tools)
        : extensions?.length
          ? undefined
          : normalizeTools(params.inheritedTools);
    const thinking =
      definition?.thinking ?? params.inheritedThinking ?? DEFAULT_THINKING;
    const cwd = path.resolve(params.cwd);
    const directory = scopeDir(params.parentSessionId, this.runsDir);
    fs.mkdirSync(directory, { recursive: true });

    const lockFile = path.join(
      directory,
      `.task-${taskStorageKey(taskName)}.lock`,
    );
    let lock: number | undefined;
    try {
      try {
        lock = fs.openSync(lockFile, 'wx');
      } catch (error: any) {
        if (error?.code === 'EEXIST')
          throw new Error(`Agent ${taskName} is already being created.`, {
            cause: error,
          });
        throw error;
      }
      if (
        this.scopeInfos(params.parentSessionId).some(
          (info) => info.taskName === taskName,
        )
      ) {
        throw new Error(
          `Agent ${taskName} already exists in this parent session. Use a new task_name.`,
        );
      }
      const id = randomUUID();
      const info: AgentInfo = {
        id,
        taskName,
        canonicalName: `/${taskName}`,
        parentSessionId: params.parentSessionId,
        parentSessionFile: params.parentSessionFile,
        agentType: params.agent_type,
        provider,
        modelId,
        model: `${provider}:${modelId}`,
        thinking,
        tools,
        skills,
        skillPaths: resolveSkillPaths(skills, cwd, params.loadedSkillPaths),
        extensions,
        extensionPaths: resolveExtensionPaths(extensions, cwd),
        cwd,
        sessionFile: path.join(directory, `${id}.jsonl`),
        infoFile: path.join(directory, `${id}.info.json`),
        logFile: path.join(directory, `${id}.log`),
        createdAt: this.clock.now(),
        updatedAt: this.clock.now(),
        startedAt: this.clock.now(),
        lastActivity: this.clock.now(),
        messageCount: 0,
        status: 'starting',
        inputRequests: [],
        lastTaskMessage: params.message,
      };
      this.persistInfo(info);
      const targets =
        this.defaultWaitAllTargets.get(params.parentSessionId) ??
        new Set<string>();
      targets.add(info.canonicalName);
      this.defaultWaitAllTargets.set(params.parentSessionId, targets);
      const prompt = [definition?.prompt, params.message]
        .filter(Boolean)
        .join('\n\n');
      await this.startLiveAgent(info, prompt, params.message);
      return { task_name: info.canonicalName, nickname: null };
    } finally {
      if (lock !== undefined) {
        fs.closeSync(lock);
        try {
          fs.unlinkSync(lockFile);
        } catch {}
      }
    }
  }

  private async startLiveAgent(
    info: AgentInfo,
    initialMessage?: string,
    displayMessage?: string,
  ): Promise<LiveAgent> {
    const retirement = this.retirements.get(info.id);
    if (retirement) await retirement;
    const logger = new SessionLogger(info.logFile);
    const broadcaster = this.eventSinkFactory(info.id);
    broadcaster.start();
    const launch = getPiCommand();
    const args = [
      ...launch.prefixArgs,
      '--mode',
      'rpc',
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '--provider',
      info.provider,
      '--model',
      info.modelId,
      '--session',
      info.sessionFile,
    ];
    if (info.thinking) args.push('--thinking', info.thinking);
    if (info.tools !== undefined) {
      if (info.tools) args.push('--tools', lifecycleToolAllowlist(info.tools));
      else args.push('--no-builtin-tools');
    }
    args.push('--extension', SUBAGENT_LIFECYCLE_EXTENSION_PATH);
    for (const extensionPath of info.extensionPaths ?? [])
      args.push('--extension', extensionPath);
    for (const skillPath of info.skillPaths ?? [])
      args.push('--skill', skillPath);
    logger.info('spawn', 'starting child pi', {
      command: launch.command,
      args,
      cwd: info.cwd,
    });
    const proc = this.childRpcAdapter.spawn({
      command: launch.command,
      args,
      cwd: info.cwd,
      env: { ...process.env },
      detached: process.platform !== 'win32',
    });
    const live: LiveAgent = {
      info,
      proc,
      broadcaster,
      logger,
      pending: new Map(),
      reqId: 0,
      stderr: '',
      closed: false,
      processFinished: false,
      finalizedRun: FINAL_STATUSES.has(info.status),
      completionDeclared: info.status === 'completed',
      candidateResponse: info.finalResponse ?? '',
      candidateError: info.error,
    };
    this.live.set(info.id, live);
    const decoder = new RpcJsonlDecoder();
    const finishProcess = (error?: Error) => {
      if (live.processFinished) return;
      live.processFinished = true;
      for (const [requestId, pending] of live.pending) {
        this.clock.clearTimeout(pending.timer);
        pending.reject(
          error ?? new Error('Child Pi process exited before responding.'),
        );
        live.pending.delete(requestId);
      }
      if (
        !live.closed &&
        !live.finalizedRun &&
        !FINAL_STATUSES.has(live.info.status)
      ) {
        this.markFailed(
          live,
          error?.message ?? 'Child Pi process exited unexpectedly.',
        );
      }
      if (this.live.get(info.id) === live) this.live.delete(info.id);
      broadcaster.stop();
      logger.close();
    };
    proc.stdout.on('data', (chunk) => {
      for (const line of decoder.push(chunk)) this.handleLine(live, line);
    });
    proc.stdout.on('end', () => {
      for (const line of decoder.end()) this.handleLine(live, line);
    });
    proc.stderr.on('data', (data) => {
      const chunk = data.toString();
      live.stderr = `${live.stderr}${chunk}`.slice(-64 * 1024);
      logger.stderr(chunk);
    });
    proc.stdin.on('error', (error) => finishProcess(error));
    proc.on('error', (error) => finishProcess(error));
    proc.on('exit', (code, signal) => {
      logger.info('exit', 'child exited', { code, signal });
      const suffix = live.stderr.trim()
        ? `: ${live.stderr.trim().slice(-1000)}`
        : '';
      finishProcess(
        live.closed
          ? undefined
          : new Error(
              `Child Pi exited (code=${code}, signal=${signal})${suffix}`,
            ),
      );
    });

    try {
      await this.sendCommand(
        live,
        { type: 'get_state' },
        DEFAULT_STARTUP_TIMEOUT_MS,
      );
      if (initialMessage)
        await this.prompt(live, initialMessage, displayMessage);
      return live;
    } catch (error) {
      if (!live.finalizedRun)
        this.markFailed(
          live,
          error instanceof Error ? error.message : String(error),
        );
      await this.retireLiveAgent(live);
      throw error;
    }
  }

  private sendCommand(
    live: LiveAgent,
    command: Record<string, unknown>,
    timeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
  ): Promise<any> {
    if (live.processFinished || live.closed)
      return Promise.reject(
        new Error(`Agent ${live.info.taskName} process is not available.`),
      );
    const id = `req-${++live.reqId}`;
    const commandType =
      typeof command.type === 'string' ? command.type : 'unknown';
    return new Promise((resolve, reject) => {
      const timer = this.clock.setTimeout(() => {
        live.pending.delete(id);
        reject(
          new Error(
            `Timed out waiting for child Pi RPC command: ${commandType}`,
          ),
        );
      }, timeoutMs);
      live.pending.set(id, { resolve, reject, timer });
      live.proc.stdin.write(
        JSON.stringify({ id, ...command }) + '\n',
        (error) => {
          if (!error) return;
          const pending = live.pending.get(id);
          if (!pending) return;
          this.clock.clearTimeout(pending.timer);
          live.pending.delete(id);
          pending.reject(error);
        },
      );
    });
  }

  private async prompt(
    live: LiveAgent,
    message: string,
    displayMessage?: string,
    resolvedConversationRequestId?: string,
  ): Promise<void> {
    const infoSnapshot = structuredClone(live.info);
    const existingTargets = this.defaultWaitAllTargets.get(
      live.info.parentSessionId,
    );
    const snapshot: PromptSnapshot = {
      info: infoSnapshot,
      finalizedRun: live.finalizedRun,
      completionDeclared: live.completionDeclared,
      candidateResponse: live.candidateResponse,
      candidateError: live.candidateError,
      removedMailboxEvents: this.removeMailboxEvents(
        live.info.parentSessionId,
        live.info.canonicalName,
      ),
      hadDefaultWaitTargets: existingTargets !== undefined,
      wasDefaultWaitTarget:
        existingTargets?.has(live.info.canonicalName) ?? false,
    };
    if (resolvedConversationRequestId) {
      live.info.inputRequests = (live.info.inputRequests ?? []).filter(
        (request) => request.id !== resolvedConversationRequestId,
      );
    }
    const targets = existingTargets ?? new Set<string>();
    targets.add(live.info.canonicalName);
    this.defaultWaitAllTargets.set(live.info.parentSessionId, targets);
    live.info.status = live.info.inputRequests?.length
      ? 'needs_input'
      : 'running';
    live.info.lastTaskMessage = displayMessage ?? message;
    live.info.lastActivity = this.clock.now();
    live.info.messageCount += 1;
    live.finalizedRun = false;
    live.completionDeclared = false;
    live.candidateResponse = '';
    live.candidateError = undefined;
    delete live.info.finalResponse;
    delete live.info.error;
    delete live.info.completedAt;
    this.persistInfo(live.info);
    try {
      await this.sendCommand(live, { type: 'prompt', message });
    } catch (error) {
      live.info = snapshot.info;
      live.finalizedRun = snapshot.finalizedRun;
      live.completionDeclared = snapshot.completionDeclared;
      live.candidateResponse = snapshot.candidateResponse;
      live.candidateError = snapshot.candidateError;
      this.restoreMailboxEvents(snapshot.removedMailboxEvents);
      const currentTargets = this.defaultWaitAllTargets.get(
        live.info.parentSessionId,
      );
      if (!snapshot.wasDefaultWaitTarget)
        currentTargets?.delete(live.info.canonicalName);
      if (!snapshot.hadDefaultWaitTargets && currentTargets?.size === 0)
        this.defaultWaitAllTargets.delete(live.info.parentSessionId);
      this.persistInfo(live.info, snapshot.info.updatedAt);
      throw error;
    }
  }

  private handleLine(live: LiveAgent, line: string): void {
    if (!line.trim()) return;
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      live.logger.info('rpc', 'ignored invalid JSON line', {
        line: line.slice(0, 1000),
      });
      return;
    }
    live.broadcaster.broadcast(event);
    if (event.type === 'response') {
      const pending = event.id ? live.pending.get(event.id) : undefined;
      if (!pending) return;
      this.clock.clearTimeout(pending.timer);
      live.pending.delete(event.id);
      if (event.success) pending.resolve(event.data);
      else pending.reject(new Error(event.error || 'RPC command failed'));
      return;
    }
    if (event.type === 'agent_start') {
      live.info.status = live.info.inputRequests?.length
        ? 'needs_input'
        : 'running';
      live.info.lastActivity = this.clock.now();
      live.completionDeclared = false;
      live.candidateResponse = '';
      live.candidateError = undefined;
      this.persistInfo(live.info);
      return;
    }
    if (
      event.type === 'message_update' ||
      event.type === 'tool_execution_start' ||
      event.type === 'tool_execution_update' ||
      event.type === 'tool_execution_end'
    ) {
      live.info.status = live.info.inputRequests?.length
        ? 'needs_input'
        : 'running';
      live.info.lastActivity = this.clock.now();
      if (
        event.type === 'tool_execution_end' &&
        event.toolName === SUBAGENT_DONE_TOOL_NAME &&
        event.isError === false
      )
        live.completionDeclared = true;
      this.persistInfo(live.info);
      return;
    }
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      live.candidateResponse = extractTextFromMessage(event.message).trim();
      live.candidateError =
        event.message.stopReason === 'error' ||
        event.message.stopReason === 'aborted'
          ? event.message.errorMessage ||
            `Agent ended with ${event.message.stopReason}.`
          : undefined;
      return;
    }
    if (event.type === 'agent_end') {
      const lastAssistant = [...(event.messages ?? [])]
        .toReversed()
        .find((message: any) => message?.role === 'assistant');
      if (lastAssistant) {
        live.candidateResponse = extractTextFromMessage(lastAssistant).trim();
        live.candidateError =
          lastAssistant.stopReason === 'error' ||
          lastAssistant.stopReason === 'aborted'
            ? lastAssistant.errorMessage ||
              `Agent ended with ${lastAssistant.stopReason}.`
            : undefined;
      }
      return;
    }
    if (
      event.type === 'auto_retry_end' &&
      event.success === false &&
      event.finalError
    ) {
      live.candidateError = event.finalError;
      return;
    }
    if (event.type === 'agent_settled') {
      if (
        live.info.status === 'interrupted' ||
        live.info.status === 'closed' ||
        live.finalizedRun
      )
        return;
      if (live.candidateError) this.markFailed(live, live.candidateError);
      else if (live.completionDeclared) this.markCompleted(live);
      else this.markNeedsInput(live);
    }
  }

  private markNeedsInput(live: LiveAgent): void {
    if (live.finalizedRun) return;
    if (!live.info.inputRequests?.length) {
      live.info.inputRequests = [
        {
          id: randomUUID(),
          kind: 'conversation',
          title: CONVERSATION_REQUEST_TITLE,
          content: live.candidateResponse,
          requestedAt: this.clock.now(),
        },
      ];
    }
    live.info.status = 'needs_input';
    live.info.lastActivity = this.clock.now();
    this.persistInfo(live.info);
  }

  private markCompleted(live: LiveAgent): void {
    if (live.finalizedRun) return;
    live.finalizedRun = true;
    live.info.status = 'completed';
    live.info.inputRequests = [];
    live.info.finalResponse = live.candidateResponse;
    delete live.info.error;
    live.info.completedAt = this.clock.now();
    live.info.lastActivity = this.clock.now();
    this.persistInfo(live.info);
    const retirement = this.retireLiveAgent(live);
    this.pushMailbox({
      id: randomUUID(),
      parentSessionId: live.info.parentSessionId,
      agentName: live.info.canonicalName,
      status: 'completed',
      finalResponse: live.info.finalResponse,
      createdAt: this.clock.now(),
    });
    retirement.catch((error: unknown) => {
      live.logger.info('shutdown', 'failed to stop completed child pi', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private markFailed(live: LiveAgent, error: string): void {
    if (live.finalizedRun) return;
    live.finalizedRun = true;
    live.info.status = 'failed';
    live.info.inputRequests = [];
    live.info.error = error;
    delete live.info.finalResponse;
    live.info.completedAt = this.clock.now();
    live.info.lastActivity = this.clock.now();
    this.persistInfo(live.info);
    this.pushMailbox({
      id: randomUUID(),
      parentSessionId: live.info.parentSessionId,
      agentName: live.info.canonicalName,
      status: 'failed',
      error,
      createdAt: this.clock.now(),
    });
  }

  private removeMailboxEvents(
    parentSessionId: string,
    agentName: string,
  ): Array<RemovedMailboxEvent> {
    const removed: Array<RemovedMailboxEvent> = [];
    for (let index = this.mailbox.length - 1; index >= 0; index--) {
      const event = this.mailbox[index];
      if (!event) continue;
      if (
        event.parentSessionId === parentSessionId &&
        event.agentName === agentName
      ) {
        removed.push({ index, event });
        this.mailbox.splice(index, 1);
      }
    }
    return removed;
  }

  private restoreMailboxEvents(events: Array<RemovedMailboxEvent>): void {
    for (const { index, event } of events.toSorted(
      (left, right) => left.index - right.index,
    ))
      this.mailbox.splice(Math.min(index, this.mailbox.length), 0, event);
  }

  private pushMailbox(event: MailboxEvent): void {
    this.removeMailboxEvents(event.parentSessionId, event.agentName);
    const waiterIndex = this.waiters.findIndex(
      (waiter) =>
        waiter.parentSessionId === event.parentSessionId &&
        targetMatches(event, waiter.targets),
    );
    if (waiterIndex !== -1) {
      const [waiter] = this.waiters.splice(waiterIndex, 1);
      if (waiter) {
        waiter.resolve(event);
        return;
      }
    }
    this.mailbox.push(event);
  }

  listAgents(
    pathPrefix: string | undefined,
    parentSessionId: string,
    includeAll = false,
  ): Array<AgentListEntry> {
    const prefix = pathPrefix?.trim().replace(/^\/+/, '');
    const infos = includeAll
      ? this.allInfos()
      : this.scopeInfos(parentSessionId);
    return infos
      .filter((info) => !prefix || info.taskName.startsWith(prefix))
      .map((info) => ({
        agent_name: info.canonicalName,
        agent_status: info.status,
        last_task_message: previewText(info.lastTaskMessage),
        ...(includeAll ? { parent_session_id: info.parentSessionId } : {}),
      }));
  }

  getAgentInfo(target: string, parentSessionId: string): AgentInfo {
    const taskName = normalizeTaskName(target);
    const info =
      this.scopeInfos(parentSessionId).find(
        (candidate) => candidate.taskName === taskName,
      ) ?? null;
    if (!info)
      throw new Error(`Agent not found in this parent session: ${target}`);
    return info;
  }

  readAgentResponse(
    target: string,
    parentSessionId: string,
  ): AgentResponseEntry {
    return this.agentResponse(this.getAgentInfo(target, parentSessionId));
  }

  private agentResponse(info: AgentInfo): AgentResponseEntry {
    return {
      agent_name: info.canonicalName,
      status: info.status,
      ...(info.finalResponse !== undefined
        ? { finalResponse: info.finalResponse }
        : {}),
      ...(info.error ? { error: info.error } : {}),
      last_task_message: previewText(info.lastTaskMessage),
    };
  }

  private finishWaitTarget(parentSessionId: string, agentName: string): void {
    this.defaultWaitAllTargets
      .get(parentSessionId)
      ?.delete(canonicalAgentName(agentName));
  }

  async waitAgent(
    parentSessionId: string,
    targets?: Array<string>,
    signal?: AbortSignal,
  ): Promise<{ message: string; event?: MailboxEvent }> {
    const waitSignal = signal
      ? AbortSignal.any([signal, this.shutdownController.signal])
      : this.shutdownController.signal;
    throwIfAborted(waitSignal);
    const normalizedTargets = targets?.length
      ? new Set(targets.map(canonicalAgentName))
      : undefined;
    const existing = consumeFirstMatchingMailboxEvent(
      this.mailbox,
      parentSessionId,
      normalizedTargets,
    );
    if (existing) {
      this.finishWaitTarget(parentSessionId, existing.agentName);
      return {
        message: `Wait completed: ${existing.agentName} ${existing.status}.`,
        event: existing,
      };
    }
    if (normalizedTargets) {
      const targetInfos = this.scopeInfos(parentSessionId).filter((info) =>
        normalizedTargets.has(info.canonicalName),
      );
      if (!targetInfos.length)
        throw new Error(
          `Agent not found in this parent session: ${Array.from(normalizedTargets).join(', ')}`,
        );
      const finalInfo = targetInfos.find((info) =>
        FINAL_STATUSES.has(info.status),
      );
      if (finalInfo) {
        this.finishWaitTarget(parentSessionId, finalInfo.canonicalName);
        return {
          message: `Wait completed: ${finalInfo.canonicalName} ${finalInfo.status}.`,
          event: {
            id: randomUUID(),
            parentSessionId,
            agentName: finalInfo.canonicalName,
            status: finalInfo.status,
            finalResponse: finalInfo.finalResponse,
            error: finalInfo.error,
            createdAt: this.clock.now(),
          },
        };
      }
    }
    return await new Promise((resolve, reject) => {
      let waiter: Waiter;
      let settled = false;
      const settle = (callback: () => void) => {
        if (settled) return;
        settled = true;
        waitSignal.removeEventListener('abort', onAbort);
        this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
        callback();
      };
      const onAbort = () => settle(() => reject(abortError(waitSignal)));
      waiter = {
        parentSessionId,
        targets: normalizedTargets,
        resolve: (event) =>
          settle(() => {
            this.finishWaitTarget(parentSessionId, event.agentName);
            resolve({
              message: `Wait completed: ${event.agentName} ${event.status}.`,
              event,
            });
          }),
      };
      this.waiters.push(waiter);
      waitSignal.addEventListener('abort', onAbort, { once: true });
      if (waitSignal.aborted) onAbort();
    });
  }

  async waitAllAgents(
    parentSessionId: string,
    targets?: Array<string>,
    signal?: AbortSignal,
  ): Promise<{ message: string; responses: Array<AgentResponseEntry> }> {
    const waitSignal = signal
      ? AbortSignal.any([signal, this.shutdownController.signal])
      : this.shutdownController.signal;
    throwIfAborted(waitSignal);
    const explicitTargets = targets?.length
      ? new Set(targets.map(canonicalAgentName))
      : undefined;
    const defaultTargets =
      this.defaultWaitAllTargets.get(parentSessionId) ?? new Set<string>();
    const targetSet = explicitTargets ?? new Set(defaultTargets);
    if (explicitTargets) {
      const infos = this.scopeInfos(parentSessionId);
      const missing = [...explicitTargets].filter(
        (target) => !infos.some((info) => target === info.canonicalName),
      );
      if (missing.length)
        throw new Error(
          `Agent not found in this parent session: ${missing.join(', ')}`,
        );
    }
    const matchingInfos = () =>
      this.scopeInfos(parentSessionId).filter((info) =>
        targetSet.has(info.canonicalName),
      );
    const pendingNames = () =>
      matchingInfos()
        .filter((info) => !FINAL_STATUSES.has(info.status))
        .map((info) => info.canonicalName);
    const finalize = () => {
      const responses = matchingInfos()
        .filter((info) => FINAL_STATUSES.has(info.status))
        .map((info) => this.agentResponse(info));
      for (const response of responses)
        this.finishWaitTarget(parentSessionId, response.agent_name);
      for (let index = this.mailbox.length - 1; index >= 0; index--) {
        const event = this.mailbox[index];
        if (!event) continue;
        if (
          event.parentSessionId === parentSessionId &&
          targetSet.has(event.agentName)
        )
          this.mailbox.splice(index, 1);
      }
      return {
        message: 'All target agents reached final status.',
        responses,
      };
    };
    while (true) {
      throwIfAborted(waitSignal);
      if (!pendingNames().length) return finalize();
      await this.clock.delay(250, waitSignal);
    }
  }

  async answerConversationRequest(
    parentSessionId: string,
    target: string,
    requestId: string,
    message: string,
  ): Promise<{ delivery: 'prompt' }> {
    if (!message.trim())
      throw new Error('Conversation answer cannot be empty.');
    const persistedInfo = this.getAgentInfo(target, parentSessionId);
    let live = this.live.get(persistedInfo.id);
    const info = live?.info ?? persistedInfo;
    const request = info.inputRequests?.find(
      (candidate) => candidate.id === requestId,
    );
    if (!request || request.kind !== 'conversation')
      throw new Error(
        `Conversation request not found for ${info.canonicalName}: ${requestId}`,
      );
    if (!live) live = await this.startLiveAgent(info);
    await this.prompt(
      live,
      message,
      persistedInfo.lastTaskMessage ?? CONVERSATION_ANSWER_ACTIVITY,
      requestId,
    );
    return { delivery: 'prompt' };
  }

  async sendMessage(
    parentSessionId: string,
    target: string,
    message: string,
  ): Promise<{ delivery: 'steer' | 'prompt' }> {
    const info = this.getAgentInfo(target, parentSessionId);
    if (info.status === 'closed') throw new Error(`Agent is closed: ${target}`);
    let live = this.live.get(info.id);
    const wasLive = Boolean(live);
    if (!live) {
      if (info.status === 'starting' || info.status === 'running') {
        info.status = 'interrupted';
        this.persistInfo(info);
      }
      if (info.status === 'completed') {
        await this.startLiveAgent(info, message, message);
        return { delivery: 'prompt' };
      }
      live = await this.startLiveAgent(info);
    }
    if (wasLive && (info.status === 'starting' || info.status === 'running')) {
      await this.sendCommand(live, { type: 'steer', message });
      info.lastTaskMessage = message;
      info.lastActivity = this.clock.now();
      this.persistInfo(info);
      return { delivery: 'steer' };
    }
    await this.prompt(live, message, message);
    return { delivery: 'prompt' };
  }

  async interruptAgent(
    parentSessionId: string,
    target: string,
  ): Promise<{ previous_status: AgentRuntimeStatus }> {
    const info = this.getAgentInfo(target, parentSessionId);
    const previous = info.status;
    if (previous !== 'starting' && previous !== 'running')
      return { previous_status: previous };
    const live = this.live.get(info.id);
    if (live) await this.sendCommand(live, { type: 'abort' });
    info.status = 'interrupted';
    info.lastActivity = this.clock.now();
    this.persistInfo(info);
    if (live) live.finalizedRun = true;
    this.finishWaitTarget(parentSessionId, info.canonicalName);
    this.pushMailbox({
      id: randomUUID(),
      parentSessionId,
      agentName: info.canonicalName,
      status: 'interrupted',
      createdAt: this.clock.now(),
    });
    return { previous_status: previous };
  }

  async closeAgent(
    parentSessionId: string,
    target: string,
  ): Promise<{ previous_status: AgentRuntimeStatus }> {
    const info = this.getAgentInfo(target, parentSessionId);
    const previous = info.status;
    if (previous === 'closed') return { previous_status: previous };
    const live = this.live.get(info.id);
    info.status = 'closed';
    info.closedAt = this.clock.now();
    info.lastActivity = this.clock.now();
    this.persistInfo(info);
    this.finishWaitTarget(parentSessionId, info.canonicalName);
    this.pushMailbox({
      id: randomUUID(),
      parentSessionId,
      agentName: info.canonicalName,
      status: 'closed',
      createdAt: this.clock.now(),
    });
    if (live) await this.stopProcess(live);
    return { previous_status: previous };
  }

  private signalProcessTree(live: LiveAgent, signal: NodeJS.Signals): void {
    try {
      if (process.platform !== 'win32' && live.proc.pid)
        process.kill(-live.proc.pid, signal);
      else live.proc.kill(signal);
    } catch {
      try {
        live.proc.kill(signal);
      } catch {}
    }
  }

  private async forceKillWindowsTree(live: LiveAgent): Promise<void> {
    if (process.platform !== 'win32' || !live.proc.pid) return;
    await new Promise<void>((resolve) => {
      const killer = spawnChild(
        'taskkill',
        ['/pid', String(live.proc.pid), '/T', '/F'],
        { stdio: 'ignore' },
      );
      killer.once('error', () => resolve());
      killer.once('exit', () => resolve());
    });
  }

  private retireLiveAgent(live: LiveAgent): Promise<void> {
    if (this.live.get(live.info.id) === live) this.live.delete(live.info.id);
    const existing = this.retirements.get(live.info.id);
    if (existing) return existing;
    const retirement = this.stopProcess(live);
    this.retirements.set(live.info.id, retirement);
    retirement
      .then(() => {
        if (this.retirements.get(live.info.id) === retirement)
          this.retirements.delete(live.info.id);
        return undefined;
      })
      .catch(() => undefined);
    return retirement;
  }

  private stopProcess(live: LiveAgent): Promise<void> {
    live.termination ??= this.terminateProcess(live);
    return live.termination;
  }

  private async terminateProcess(live: LiveAgent): Promise<void> {
    if (live.processFinished) return;
    try {
      await this.sendCommand(live, { type: 'abort' }, 1000);
    } catch {}
    live.closed = true;
    try {
      live.proc.stdin.end();
    } catch {}
    const exited = new Promise<void>((resolve) =>
      live.proc.once('exit', () => resolve()),
    );
    await Promise.race([exited, this.clock.delay(500)]);
    if (!live.processFinished) {
      this.signalProcessTree(live, 'SIGTERM');
      await Promise.race([exited, this.clock.delay(1000)]);
    }
    if (!live.processFinished) {
      if (process.platform === 'win32') await this.forceKillWindowsTree(live);
      else this.signalProcessTree(live, 'SIGKILL');
      await Promise.race([exited, this.clock.delay(1000)]);
    }
    if (!live.processFinished)
      throw new Error(
        `Unable to terminate child Pi process for ${live.info.canonicalName}.`,
      );
  }

  async shutdown(): Promise<void> {
    this.shutdownController.abort(new Error('Agent manager shut down.'));
    const terminations: Array<Promise<void>> = [];
    for (const live of this.live.values()) {
      if (live.info.status === 'starting' || live.info.status === 'running') {
        live.info.status = 'interrupted';
        live.info.lastActivity = this.clock.now();
        this.persistInfo(live.info);
      }
      terminations.push(this.stopProcess(live));
    }
    await Promise.allSettled(terminations);
  }
}

export function writeFullToolOutput(content: string): string {
  const directory = path.join(getRunsDir(), '_outputs');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${Date.now()}-${randomUUID()}.txt`);
  fs.writeFileSync(file, content);
  return file;
}
