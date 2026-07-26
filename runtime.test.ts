import * as path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

import {
  flushRpc,
  RuntimeHarness,
  spawnParams,
} from './testing/runtime-harness.js';

const harnesses: Array<RuntimeHarness> = [];

function runtime(startTime?: number): RuntimeHarness {
  const harness = new RuntimeHarness(startTime);
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

describe('session-scoped subagent runtime', () => {
  // Spawn must honor Pi's CLI contract and make running work discoverable after a manager reload.
  // Recorded process launch plus public list/read calls cover process and persistence seams, not manager fields.
  test('spawns through the child RPC adapter and persists list/read state', async () => {
    const harness = runtime(10_000);
    const params = spawnParams('review/api', 'Review only the API.');

    await expect(harness.manager.spawnAgent(params)).resolves.toEqual({
      task_name: '/review/api',
      nickname: null,
    });

    expect(harness.adapter.launches).toHaveLength(1);
    const launch = harness.adapter.launches[0]!;
    expect(launch.cwd).toBe(process.cwd());
    expect(launch.args).toEqual(
      expect.arrayContaining([
        '--mode',
        'rpc',
        '--no-extensions',
        '--no-skills',
        '--no-prompt-templates',
        '--provider',
        'test-provider',
        '--model',
        'test-model',
        '--thinking',
        'high',
        '--tools',
        'read,bash',
      ]),
    );
    const sessionArgument = launch.args[launch.args.indexOf('--session') + 1];
    expect(sessionArgument).toBeTypeOf('string');
    expect(
      path
        .dirname(sessionArgument!)
        .startsWith(`${harness.runsDir}${path.sep}`),
    ).toBe(true);

    expect(
      harness.adapter.child().commands.map(({ type, message }) => ({
        type,
        message,
      })),
    ).toEqual([
      { type: 'get_state', message: undefined },
      { type: 'prompt', message: 'Review only the API.' },
    ]);
    expect(harness.adapter.child().rawWrites).toEqual(
      harness.adapter
        .child()
        .rawWrites.map((record) => `${record.trimEnd()}\n`),
    );

    expect(
      harness.manager.listAgents(undefined, params.parentSessionId),
    ).toEqual([
      {
        agent_name: '/review/api',
        agent_status: 'running',
        last_task_message: 'Review only the API.',
      },
    ]);
    expect(
      harness.manager.getAgentInfo('review/api', params.parentSessionId),
    ).toMatchObject({
      createdAt: 10_000,
      updatedAt: 10_000,
      startedAt: 10_000,
      lastActivity: 10_000,
      status: 'running',
    });

    const recoveredView = harness.createManager();
    expect(
      recoveredView.readAgentResponse('review/api', params.parentSessionId),
    ).toEqual({
      agent_name: '/review/api',
      status: 'running',
      last_task_message: 'Review only the API.',
    });
    await recoveredView.shutdown();
    await flushRpc();
  });

  // Pi RPC is LF-delimited JSON; arbitrary chunks or U+2028 content must not split or corrupt a response.
  // Raw adapter I/O and public read status exercise the child-process wire seam, not decoder internals.
  test('preserves strict LF JSONL framing through the runtime adapter', async () => {
    const harness = runtime();
    const params = spawnParams('framing');
    await harness.manager.spawnAgent(params);
    const child = harness.adapter.child();

    expect(
      child.rawWrites.every(
        (record) =>
          record.endsWith('\n') && !record.slice(0, -1).includes('\n'),
      ),
    ).toBe(true);

    const message = JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: 'before\u2028after',
        stopReason: 'stop',
      },
    });
    child.emitChunk(message.slice(0, 11));
    expect(
      harness.manager.readAgentResponse('framing', params.parentSessionId),
    ).toMatchObject({ status: 'running' });
    child.emitChunk(
      `${message.slice(11)}\n${JSON.stringify({ type: 'agent_settled' })}\n`,
    );

    expect(
      harness.manager.readAgentResponse('framing', params.parentSessionId),
    ).toMatchObject({
      status: 'completed',
      finalResponse: 'before\u2028after',
    });
  });

  // Callers need wait, read, and info to agree on final output and time or they can observe impossible states.
  // Scripted child events and fake time verify the visible lifecycle/persistence transition without real I/O.
  test('publishes a completed response to read and wait at fake-clock time', async () => {
    const harness = runtime(20_000);
    const params = spawnParams('complete');
    await harness.manager.spawnAgent(params);
    const waiting = harness.manager.waitAgent(params.parentSessionId, [
      'complete',
    ]);

    harness.clock.advance(5_000);
    harness.adapter.child().emitEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Finished exactly once.' }],
        stopReason: 'stop',
      },
    });
    harness.adapter.child().emitEvent({ type: 'agent_settled' });

    await expect(waiting).resolves.toMatchObject({
      message: 'Wait completed: /complete completed.',
      event: {
        agentName: '/complete',
        status: 'completed',
        finalResponse: 'Finished exactly once.',
        createdAt: 25_000,
      },
    });
    expect(
      harness.manager.readAgentResponse('complete', params.parentSessionId),
    ).toEqual({
      agent_name: '/complete',
      status: 'completed',
      finalResponse: 'Finished exactly once.',
      last_task_message: 'Task for complete',
    });
    expect(
      harness.manager.getAgentInfo('complete', params.parentSessionId),
    ).toMatchObject({
      status: 'completed',
      completedAt: 25_000,
      lastActivity: 25_000,
      updatedAt: 25_000,
    });
  });

  // Active work must be steered while a settled agent needs a fresh prompt; the wrong command changes its turn.
  // Recorded RPC commands and public delivery/read results test that runtime boundary, not branch structure.
  test('steers active work and prompts a new turn after settlement', async () => {
    const harness = runtime();
    const params = spawnParams('follow-up');
    await harness.manager.spawnAgent(params);

    await expect(
      harness.manager.sendMessage(
        params.parentSessionId,
        'follow-up',
        'Consider the edge case.',
      ),
    ).resolves.toEqual({ delivery: 'steer' });

    harness.adapter.child().emitEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: 'Initial response.',
        stopReason: 'stop',
      },
    });
    harness.adapter.child().emitEvent({ type: 'agent_settled' });

    await expect(
      harness.manager.sendMessage(
        params.parentSessionId,
        'follow-up',
        'Begin a second turn.',
      ),
    ).resolves.toEqual({ delivery: 'prompt' });

    expect(
      harness.adapter.child().commands.map(({ type, message }) => ({
        type,
        message,
      })),
    ).toEqual([
      { type: 'get_state', message: undefined },
      { type: 'prompt', message: 'Task for follow-up' },
      { type: 'steer', message: 'Consider the edge case.' },
      { type: 'prompt', message: 'Begin a second turn.' },
    ]);
    expect(
      harness.manager.readAgentResponse('follow-up', params.parentSessionId),
    ).toEqual({
      agent_name: '/follow-up',
      status: 'running',
      last_task_message: 'Begin a second turn.',
    });
  });

  // Interrupt must wake waiters yet allow resume, while close is terminal and must reject future work.
  // Public controls plus recorded abort/prompt commands validate protocol and caller outcomes, not enum changes.
  test('interrupts resumably and closes permanently through one runtime', async () => {
    const harness = runtime();
    const params = spawnParams('controlled');
    await harness.manager.spawnAgent(params);
    const waiting = harness.manager.waitAgent(params.parentSessionId, [
      'controlled',
    ]);

    await expect(
      harness.manager.interruptAgent(params.parentSessionId, 'controlled'),
    ).resolves.toEqual({ previous_status: 'running' });
    await expect(waiting).resolves.toMatchObject({
      event: { agentName: '/controlled', status: 'interrupted' },
    });

    await expect(
      harness.manager.sendMessage(
        params.parentSessionId,
        'controlled',
        'Resume from the saved session.',
      ),
    ).resolves.toEqual({ delivery: 'prompt' });
    await expect(
      harness.manager.closeAgent(params.parentSessionId, 'controlled'),
    ).resolves.toEqual({ previous_status: 'running' });

    expect(
      harness.manager.readAgentResponse('controlled', params.parentSessionId),
    ).toMatchObject({ agent_name: '/controlled', status: 'closed' });
    await expect(
      harness.manager.sendMessage(
        params.parentSessionId,
        'controlled',
        'This must be rejected.',
      ),
    ).rejects.toThrow('Agent is closed: controlled');
    expect(
      harness.adapter.child().commands.map((command) => command.type),
    ).toEqual(['get_state', 'prompt', 'abort', 'prompt', 'abort']);
  });

  // Batch orchestration must wait for every selected agent and surface each persisted final response.
  // Independent child completions and public waitAll output test multi-process coordination, not loop bookkeeping.
  test('waits for every selected subagent and returns persisted responses', async () => {
    const harness = runtime();
    const first = spawnParams('one');
    const second = spawnParams('two');
    await harness.manager.spawnAgent(first);
    await harness.manager.spawnAgent(second);

    for (const [index, text] of ['First result.', 'Second result.'].entries()) {
      const child = harness.adapter.child(index);
      child.emitEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: text,
          stopReason: 'stop',
        },
      });
      child.emitEvent({ type: 'agent_settled' });
    }

    await expect(
      harness.manager.waitAllAgents(first.parentSessionId, ['one', 'two']),
    ).resolves.toEqual({
      message: 'All target agents reached final status.',
      responses: expect.arrayContaining([
        {
          agent_name: '/one',
          status: 'completed',
          finalResponse: 'First result.',
          last_task_message: 'Task for one',
        },
        {
          agent_name: '/two',
          status: 'completed',
          finalResponse: 'Second result.',
          last_task_message: 'Task for two',
        },
      ]),
    });
  });
});
