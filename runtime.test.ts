import * as path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

import {
  flushRpc,
  RuntimeHarness,
  spawnParams,
} from './testing/runtime-harness.js';

import type { SubagentConfig } from './core.js';

const harnesses: Array<RuntimeHarness> = [];

function runtime(startTime?: number, config?: SubagentConfig): RuntimeHarness {
  const harness = new RuntimeHarness(startTime, config);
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
        'read,bash,subagent_done',
      ]),
    );
    const extensionArguments = launch.args.flatMap((argument, index) =>
      argument === '--extension' ? [launch.args[index + 1]] : [],
    );
    expect(extensionArguments).toHaveLength(1);
    expect(path.basename(extensionArguments[0]!)).toBe('core.ts');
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

  // The lifecycle control must survive both ways users restrict built-ins, or explicit completion can become impossible.
  // Recorded CLI arguments exercise Pi's public launch contract rather than extension-loader internals.
  test('keeps subagent_done active with no built-ins and explicit allowlists', async () => {
    const noBuiltinsHarness = runtime();
    const noBuiltins = spawnParams('no-builtins');
    noBuiltins.inheritedTools = '';
    await noBuiltinsHarness.manager.spawnAgent(noBuiltins);
    expect(noBuiltinsHarness.adapter.launches[0]?.args).toEqual(
      expect.arrayContaining(['--no-builtin-tools', '--extension']),
    );

    const allowlistHarness = runtime();
    const allowlisted = spawnParams('allowlisted');
    allowlisted.inheritedTools = 'read,subagent_done';
    await allowlistHarness.manager.spawnAgent(allowlisted);
    const args = allowlistHarness.adapter.launches[0]!.args;
    expect(args[args.indexOf('--tools') + 1]).toBe('read,subagent_done');
  });

  // Automatic discovery stays off while the mandatory lifecycle and configured child extensions load additively.
  // The process launch is the contract Pi consumes, so no extension implementation details are mocked here.
  test('loads configured child extensions after the bundled lifecycle extension', async () => {
    const configuredExtension = path.resolve('runtime.test.ts');
    const harness = runtime(undefined, {
      defaults: { extensions: [configuredExtension] },
    });
    await harness.manager.spawnAgent(spawnParams('extended'));

    const args = harness.adapter.launches[0]!.args;
    const extensionArguments = args.flatMap((argument, index) =>
      argument === '--extension' ? [args[index + 1]] : [],
    );
    expect(args).toContain('--no-extensions');
    expect(extensionArguments).toHaveLength(2);
    expect(path.basename(extensionArguments[0]!)).toBe('core.ts');
    expect(extensionArguments[1]).toBe(configuredExtension);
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
    ).toMatchObject({ status: 'needs_input' });
    const inputRequests = harness.manager.getAgentInfo(
      'framing',
      params.parentSessionId,
    ).inputRequests;
    expect(inputRequests).toEqual([
      expect.objectContaining({
        kind: 'conversation',
        title: 'Awaiting human response',
        content: 'before\u2028after',
      }),
    ]);
    child.emitEvent({ type: 'agent_settled' });
    expect(
      harness.manager.getAgentInfo('framing', params.parentSessionId)
        .inputRequests,
    ).toEqual(inputRequests);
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
        stopReason: 'toolUse',
      },
    });
    harness.adapter.child().emitEvent({
      type: 'tool_execution_end',
      toolCallId: 'done-1',
      toolName: 'subagent_done',
      result: {
        content: [{ type: 'text', text: 'Completion declared.' }],
        details: {},
      },
      isError: false,
    });
    expect(
      harness.manager.readAgentResponse('complete', params.parentSessionId),
    ).toMatchObject({ status: 'running' });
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
      inputRequests: [],
    });
    await flushRpc();
    expect(harness.adapter.child().stdinEnded).toBe(true);
  });

  // A completion waiter can resume before child teardown finishes, so its immediate follow-up must wait and launch a new writer.
  // Public wait/send calls, launch records, session arguments, RPC wire, and persisted reads expose the race without private fields.
  test('starts an immediate post-completion follow-up in a fresh child on the saved session', async () => {
    const harness = runtime(27_000);
    const params = spawnParams('completed-follow-up');
    await harness.manager.spawnAgent(params);
    const firstChild = harness.adapter.child();
    const firstLaunch = harness.adapter.launches[0]!;
    const sessionIndex = firstLaunch.args.indexOf('--session');
    const savedSession = firstLaunch.args[sessionIndex + 1];
    const waiting = harness.manager.waitAgent(params.parentSessionId, [
      'completed-follow-up',
    ]);

    firstChild.emitEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: 'The first turn is complete.',
        stopReason: 'toolUse',
      },
    });
    firstChild.emitEvent({
      type: 'tool_execution_end',
      toolCallId: 'done-follow-up-1',
      toolName: 'subagent_done',
      result: { content: [], details: {} },
      isError: false,
    });
    firstChild.emitEvent({ type: 'agent_settled' });

    const completionResult = await waiting;
    const sending = harness.manager.sendMessage(
      params.parentSessionId,
      'completed-follow-up',
      'Start the next turn now.',
    );
    await expect(sending).resolves.toEqual({ delivery: 'prompt' });

    expect(completionResult).toMatchObject({
      event: {
        agentName: '/completed-follow-up',
        status: 'completed',
        finalResponse: 'The first turn is complete.',
      },
    });
    expect(firstChild.stdinEnded).toBe(true);
    expect(firstChild.commands.map(({ type }) => type)).toEqual([
      'get_state',
      'prompt',
      'abort',
    ]);
    expect(harness.adapter.launches).toHaveLength(2);
    const secondLaunch = harness.adapter.launches[1]!;
    expect(secondLaunch.args[secondLaunch.args.indexOf('--session') + 1]).toBe(
      savedSession,
    );
    expect(
      harness.adapter.child(1).commands.map(({ type, message }) => ({
        type,
        message,
      })),
    ).toEqual([
      { type: 'get_state', message: undefined },
      { type: 'prompt', message: 'Start the next turn now.' },
    ]);
    expect(
      harness.manager.readAgentResponse(
        'completed-follow-up',
        params.parentSessionId,
      ),
    ).toEqual({
      agent_name: '/completed-follow-up',
      status: 'running',
      last_task_message: 'Start the next turn now.',
    });
  });

  // A rejected fresh prompt must restore completion and quarantine that child so a retry cannot reuse an uncertain writer.
  // Public info/waits plus launch, saved-session, and RPC records prove rollback and fresh retry without manager internals.
  test('restores completion and relaunches after fresh follow-up prompt rejection', async () => {
    const harness = runtime(36_000);
    const params = spawnParams('rejected-follow-up');
    await harness.manager.spawnAgent(params);
    const firstLaunch = harness.adapter.launches[0]!;
    const savedSession =
      firstLaunch.args[firstLaunch.args.indexOf('--session') + 1];
    const waiting = harness.manager.waitAgent(params.parentSessionId, [
      'rejected-follow-up',
    ]);
    const firstChild = harness.adapter.child();

    harness.clock.advance(4_000);
    firstChild.emitEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: 'Keep this completed result.',
        stopReason: 'toolUse',
      },
    });
    firstChild.emitEvent({
      type: 'tool_execution_end',
      toolCallId: 'done-rejected-follow-up',
      toolName: 'subagent_done',
      result: { content: [], details: {} },
      isError: false,
    });
    firstChild.emitEvent({ type: 'agent_settled' });
    await waiting;

    const completedInfo = harness.manager.getAgentInfo(
      'rejected-follow-up',
      params.parentSessionId,
    );
    const completedResponse = harness.manager.readAgentResponse(
      'rejected-follow-up',
      params.parentSessionId,
    );
    harness.clock.advance(3_000);
    harness.rejectNextRpcCommand('prompt', 'Next turn was rejected.');

    await expect(
      harness.manager.sendMessage(
        params.parentSessionId,
        'rejected-follow-up',
        'This prompt must roll back.',
      ),
    ).rejects.toThrow('Next turn was rejected.');

    expect(harness.adapter.launches).toHaveLength(2);
    expect(
      harness.adapter.child(1).commands.map(({ type, message }) => ({
        type,
        message,
      })),
    ).toEqual([
      { type: 'get_state', message: undefined },
      { type: 'prompt', message: 'This prompt must roll back.' },
      { type: 'abort', message: undefined },
    ]);
    expect(
      harness.manager.getAgentInfo(
        'rejected-follow-up',
        params.parentSessionId,
      ),
    ).toEqual(completedInfo);
    expect(
      harness.manager.readAgentResponse(
        'rejected-follow-up',
        params.parentSessionId,
      ),
    ).toEqual(completedResponse);

    harness.adapter.child(1).emitEvent({ type: 'agent_settled' });
    expect(
      harness.manager.getAgentInfo(
        'rejected-follow-up',
        params.parentSessionId,
      ),
    ).toEqual(completedInfo);
    await expect(
      harness.manager.waitAllAgents(params.parentSessionId),
    ).resolves.toEqual({
      message: 'All target agents reached final status.',
      responses: [],
    });

    await expect(
      harness.manager.sendMessage(
        params.parentSessionId,
        'rejected-follow-up',
        'Retry on a fresh child.',
      ),
    ).resolves.toEqual({ delivery: 'prompt' });

    expect(harness.adapter.child(1).stdinEnded).toBe(true);
    expect(harness.adapter.child(1).commands.map(({ type }) => type)).toEqual([
      'get_state',
      'prompt',
      'abort',
    ]);
    expect(harness.adapter.launches).toHaveLength(3);
    const retryLaunch = harness.adapter.launches[2]!;
    expect(retryLaunch.args[retryLaunch.args.indexOf('--session') + 1]).toBe(
      savedSession,
    );
    expect(
      harness.adapter.child(2).commands.map(({ type, message }) => ({
        type,
        message,
      })),
    ).toEqual([
      { type: 'get_state', message: undefined },
      { type: 'prompt', message: 'Retry on a fresh child.' },
    ]);
    expect(
      harness.manager.readAgentResponse(
        'rejected-follow-up',
        params.parentSessionId,
      ),
    ).toEqual({
      agent_name: '/rejected-follow-up',
      status: 'running',
      last_task_message: 'Retry on a fresh child.',
    });
  });

  // Prompt staging temporarily removes an unread completion event, so rejection must put that exact event back for waiters.
  // The public wait event's original fake-clock timestamp distinguishes mailbox restoration from a persisted-state fallback.
  test('restores an unread completion mailbox event after prompt rejection', async () => {
    const harness = runtime(48_000);
    const params = spawnParams('mailbox-rollback');
    await harness.manager.spawnAgent(params);
    const firstChild = harness.adapter.child();

    firstChild.emitEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: 'Unread completed result.',
        stopReason: 'toolUse',
      },
    });
    firstChild.emitEvent({
      type: 'tool_execution_end',
      toolCallId: 'done-mailbox-rollback',
      toolName: 'subagent_done',
      result: { content: [], details: {} },
      isError: false,
    });
    firstChild.emitEvent({ type: 'agent_settled' });
    harness.clock.advance(5_000);
    harness.rejectNextRpcCommand('prompt', 'Mailbox prompt rejected.');

    await expect(
      harness.manager.sendMessage(
        params.parentSessionId,
        'mailbox-rollback',
        'Do not consume the old completion.',
      ),
    ).rejects.toThrow('Mailbox prompt rejected.');
    await expect(
      harness.manager.waitAgent(params.parentSessionId, ['mailbox-rollback']),
    ).resolves.toMatchObject({
      event: {
        agentName: '/mailbox-rollback',
        status: 'completed',
        finalResponse: 'Unread completed result.',
        createdAt: 48_000,
      },
    });
  });

  // Active work must be steered while a settled conversation answer must bypass the parent LLM entirely.
  // Recorded RPC commands and public delivery/read results test that runtime boundary, not branch structure.
  test('steers active work and directly prompts a conversational next turn', async () => {
    const harness = runtime(30_000);
    const params = spawnParams('follow-up');
    await harness.manager.spawnAgent(params);
    const waiting = harness.manager.waitAgent(params.parentSessionId, [
      'follow-up',
    ]);
    let waitResolved = false;
    const waitObservation = waiting
      .then(
        (result) => {
          waitResolved = true;
          return result;
        },
        () => undefined,
      )
      .catch(() => undefined);

    await expect(
      harness.manager.sendMessage(
        params.parentSessionId,
        'follow-up',
        'Consider the edge case.',
      ),
    ).resolves.toEqual({ delivery: 'steer' });

    harness.clock.advance(2_000);
    harness.adapter.child().emitEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: 'Would you prefer option A or option B?!',
        stopReason: 'stop',
      },
    });
    harness.adapter.child().emitEvent({ type: 'agent_settled' });
    await flushRpc();

    expect(waitResolved).toBe(false);
    const needsInput = harness.manager.getAgentInfo(
      'follow-up',
      params.parentSessionId,
    );
    expect(needsInput).toMatchObject({
      status: 'needs_input',
      inputRequests: [
        {
          id: expect.any(String),
          kind: 'conversation',
          title: 'Awaiting human response',
          content: 'Would you prefer option A or option B?!',
          requestedAt: 32_000,
        },
      ],
    });
    const requestId = needsInput.inputRequests?.[0]?.id;
    expect(requestId).toBeTypeOf('string');

    await expect(
      harness.manager.answerConversationRequest(
        params.parentSessionId,
        'follow-up',
        requestId!,
        'Option B, because it keeps the API stable.',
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
      {
        type: 'prompt',
        message: 'Option B, because it keeps the API stable.',
      },
    ]);
    expect(
      harness.manager.getAgentInfo('follow-up', params.parentSessionId),
    ).toMatchObject({
      status: 'running',
      inputRequests: [],
      lastTaskMessage: 'Task for follow-up',
    });
    expect(
      harness.manager.readAgentResponse('follow-up', params.parentSessionId),
    ).not.toEqual(
      expect.objectContaining({
        last_task_message: 'Option B, because it keeps the API stable.',
      }),
    );

    harness.adapter.child().emitEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: 'Implemented option B.',
        stopReason: 'toolUse',
      },
    });
    harness.adapter.child().emitEvent({
      type: 'tool_execution_end',
      toolCallId: 'done-2',
      toolName: 'subagent_done',
      result: { content: [], details: {} },
      isError: false,
    });
    harness.adapter.child().emitEvent({ type: 'agent_settled' });

    await expect(waiting).resolves.toMatchObject({
      event: {
        agentName: '/follow-up',
        status: 'completed',
        finalResponse: 'Implemented option B.',
      },
    });
    await waitObservation;
  });

  // Only a successful declaration can complete; a rejected control tool remains a conversational handoff.
  // The public persisted status distinguishes successful execution from merely attempting the named tool.
  test('keeps a failed completion declaration in needs-input', async () => {
    const harness = runtime();
    const params = spawnParams('forgotten');
    await harness.manager.spawnAgent(params);
    const child = harness.adapter.child();

    child.emitEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: 'I still need a human decision.',
        stopReason: 'toolUse',
      },
    });
    child.emitEvent({
      type: 'tool_execution_end',
      toolCallId: 'done-failed',
      toolName: 'subagent_done',
      result: { content: [], details: {} },
      isError: true,
    });
    child.emitEvent({ type: 'agent_settled' });

    expect(
      harness.manager.getAgentInfo('forgotten', params.parentSessionId),
    ).toMatchObject({
      status: 'needs_input',
      inputRequests: [
        expect.objectContaining({
          kind: 'conversation',
          content: 'I still need a human decision.',
        }),
      ],
    });
  });

  // Provider errors remain final failures instead of being converted into conversational input requests.
  // Waiting through the public mailbox proves the pre-existing final meaning and response contract remain intact.
  test('keeps failed settlement final and mailbox-visible', async () => {
    const harness = runtime();
    const params = spawnParams('provider-failure');
    await harness.manager.spawnAgent(params);
    const waiting = harness.manager.waitAgent(params.parentSessionId, [
      'provider-failure',
    ]);

    harness.adapter.child().emitEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: '',
        stopReason: 'error',
        errorMessage: 'Provider rejected the request.',
      },
    });
    harness.adapter.child().emitEvent({ type: 'agent_settled' });

    await expect(waiting).resolves.toMatchObject({
      event: {
        agentName: '/provider-failure',
        status: 'failed',
        error: 'Provider rejected the request.',
      },
    });
    expect(
      harness.manager.getAgentInfo('provider-failure', params.parentSessionId),
    ).toMatchObject({ status: 'failed', inputRequests: [] });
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
          stopReason: 'toolUse',
        },
      });
      child.emitEvent({
        type: 'tool_execution_end',
        toolCallId: `done-${index}`,
        toolName: 'subagent_done',
        result: { content: [], details: {} },
        isError: false,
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
