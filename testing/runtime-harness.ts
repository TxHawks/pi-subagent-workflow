import {
  spawn as spawnChild,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
/* eslint-disable typescript/no-unsafe-type-assertion -- The harness intentionally presents scripted event emitters as a Node child process and fake timers as native timer handles. */
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  AgentManager,
  type SpawnAgentParams,
  type SubagentConfig,
} from '../core.js';

export interface RecordedRpcCommand {
  id: string;
  type: string;
  [key: string]: unknown;
}

export interface RecordedChildLaunch {
  command: string;
  args: Array<string>;
  cwd: string;
  env: NodeJS.ProcessEnv;
  detached: boolean;
}

interface ScriptedRpcFailure {
  type: string;
  error: string;
}

class ScriptedRpcProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly commands: Array<RecordedRpcCommand> = [];
  readonly rawWrites: Array<string> = [];
  readonly pid = undefined;
  stdinEnded = false;
  private finished = false;

  constructor(
    private readonly takeFailure: (
      command: RecordedRpcCommand,
    ) => ScriptedRpcFailure | undefined,
  ) {
    super();
  }

  readonly stdin = Object.assign(new EventEmitter(), {
    write: (
      chunk: string | Uint8Array,
      callback?: (error?: Error | null) => void,
    ): boolean => {
      const text = chunk.toString();
      this.rawWrites.push(text);
      const records = text.split('\n').filter(Boolean);
      for (const record of records) {
        const command = JSON.parse(record) as RecordedRpcCommand;
        this.commands.push(command);
        const failure = this.takeFailure(command);
        queueMicrotask(() => {
          this.emitEvent(
            failure
              ? {
                  type: 'response',
                  id: command.id,
                  success: false,
                  error: failure.error,
                }
              : {
                  type: 'response',
                  id: command.id,
                  success: true,
                  data: {},
                },
          );
        });
      }
      callback?.();
      return true;
    },
    end: (): EventEmitter => {
      this.stdinEnded = true;
      queueMicrotask(() => this.finish(0, null));
      return this.stdin;
    },
  });

  emitEvent(event: Record<string, unknown>): void {
    if (this.finished) return;
    this.stdout.emit('data', Buffer.from(`${JSON.stringify(event)}\n`));
  }

  emitChunk(chunk: string | Buffer): void {
    if (this.finished) return;
    this.stdout.emit('data', chunk);
  }

  finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.finished) return;
    this.finished = true;
    this.stdout.emit('end');
    this.emit('exit', code, signal);
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.finish(null, signal);
    return true;
  }
}

export class RealChildRpcAdapter {
  readonly launches: Array<RecordedChildLaunch> = [];
  readonly children: Array<ChildProcessWithoutNullStreams> = [];

  spawn(launch: RecordedChildLaunch): ChildProcessWithoutNullStreams {
    const child = spawnChild(launch.command, launch.args, {
      cwd: launch.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: launch.env,
      detached: launch.detached,
    });
    this.launches.push({ ...launch, args: [...launch.args] });
    this.children.push(child);
    return child;
  }

  child(index = 0): ChildProcessWithoutNullStreams {
    const child = this.children[index];
    if (!child) throw new Error(`No real child at index ${index}.`);
    return child;
  }
}

export class ScriptedChildRpcAdapter {
  readonly launches: Array<RecordedChildLaunch> = [];
  readonly children: Array<ScriptedRpcProcess> = [];
  private readonly failures: Array<ScriptedRpcFailure> = [];

  spawn(launch: RecordedChildLaunch): ChildProcessWithoutNullStreams {
    const child = new ScriptedRpcProcess((command) => {
      const failureIndex = this.failures.findIndex(
        (failure) => failure.type === command.type,
      );
      if (failureIndex === -1) return undefined;
      return this.failures.splice(failureIndex, 1)[0];
    });
    this.launches.push({ ...launch, args: [...launch.args] });
    this.children.push(child);
    return child as unknown as ChildProcessWithoutNullStreams;
  }

  rejectNextCommand(type: string, error: string): void {
    this.failures.push({ type, error });
  }

  child(index = 0): ScriptedRpcProcess {
    const child = this.children[index];
    if (!child) throw new Error(`No scripted child at index ${index}.`);
    return child;
  }
}

interface FakeTimer {
  callback: () => void;
  dueAt: number;
  canceled: boolean;
}

export class FakeRuntimeClock {
  private currentTime: number;
  private readonly timers = new Set<FakeTimer>();

  constructor(startTime = 1_700_000_000_000) {
    this.currentTime = startTime;
  }

  now(): number {
    return this.currentTime;
  }

  setTimeout(
    callback: () => void,
    milliseconds: number,
  ): ReturnType<typeof setTimeout> {
    const timer: FakeTimer = {
      callback,
      dueAt: this.currentTime + milliseconds,
      canceled: false,
    };
    this.timers.add(timer);
    return timer as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(timer: ReturnType<typeof setTimeout>): void {
    const fakeTimer = timer as unknown as FakeTimer;
    fakeTimer.canceled = true;
    this.timers.delete(fakeTimer);
  }

  delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      let timer: ReturnType<typeof setTimeout>;
      const onAbort = () => {
        this.clearTimeout(timer);
        reject(signal?.reason);
      };
      timer = this.setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, milliseconds);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  advance(milliseconds: number): void {
    this.currentTime += milliseconds;
    while (true) {
      const due = [...this.timers]
        .filter((timer) => !timer.canceled && timer.dueAt <= this.currentTime)
        .toSorted((a, b) => a.dueAt - b.dueAt)[0];
      if (!due) return;
      this.timers.delete(due);
      due.callback();
    }
  }
}

const NOOP_EVENT_SINK = {
  start: () => undefined,
  broadcast: (_event: unknown) => undefined,
  stop: () => undefined,
};

export class RealRuntimeHarness {
  readonly runsDir: string;
  readonly adapter = new RealChildRpcAdapter();
  readonly manager: AgentManager;

  constructor(config: SubagentConfig = {}) {
    this.runsDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'pi-subagent-real-runtime-test-'),
    );
    this.manager = Reflect.construct(AgentManager, [
      {
        childRpcAdapter: this.adapter,
        runsDir: this.runsDir,
        config,
        eventSinkFactory: () => NOOP_EVENT_SINK,
      },
    ]) as AgentManager;
  }

  async dispose(): Promise<void> {
    await this.manager.shutdown();
    fs.rmSync(this.runsDir, { recursive: true, force: true });
  }
}

export class RuntimeHarness {
  readonly runsDir: string;
  readonly adapter = new ScriptedChildRpcAdapter();
  readonly clock: FakeRuntimeClock;
  readonly manager: AgentManager;

  constructor(
    startTime?: number,
    private readonly config: SubagentConfig = {},
  ) {
    this.runsDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'pi-subagent-runtime-test-'),
    );
    this.clock = new FakeRuntimeClock(startTime);
    this.manager = this.createManager();
  }

  rejectNextRpcCommand(type: string, error: string): void {
    this.adapter.rejectNextCommand(type, error);
  }

  createManager(): AgentManager {
    // This package-excluded harness reaches the implementation-only options
    // without widening AgentManager's production constructor signature.
    return Reflect.construct(AgentManager, [
      {
        childRpcAdapter: this.adapter,
        clock: this.clock,
        runsDir: this.runsDir,
        config: this.config,
        eventSinkFactory: () => NOOP_EVENT_SINK,
      },
    ]) as AgentManager;
  }

  async dispose(): Promise<void> {
    await this.manager.shutdown();
    await new Promise<void>((resolve) => setImmediate(resolve));
    fs.rmSync(this.runsDir, { recursive: true, force: true });
  }
}

export function spawnParams(
  taskName: string,
  message = `Task for ${taskName}`,
): SpawnAgentParams {
  return {
    task_name: taskName,
    message,
    cwd: process.cwd(),
    parentSessionId: 'parent-session',
    parentSessionFile: '/tmp/parent-session.jsonl',
    inheritedProvider: 'test-provider',
    inheritedModelId: 'test-model',
    inheritedThinking: 'high',
    inheritedTools: 'read,bash',
  };
}

export async function flushRpc(): Promise<void> {
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  await new Promise<void>((resolve) => queueMicrotask(resolve));
}
