import { describe, expect, test, vi } from 'vitest';

/* eslint-disable typescript/no-unsafe-type-assertion -- The extension contract test intentionally captures Pi's generic registered tool through a minimal fake API. */

vi.mock('@earendil-works/pi-coding-agent', () => ({
  CONFIG_DIR_NAME: '.pi',
  getAgentDir: () => '/tmp/pi-codex-subagents-tests',
}));

const {
  default: registerSubagentLifecycle,
  AgentManager,
  RpcJsonlDecoder,
  consumeFirstMatchingMailboxEvent,
  parentScopeKey,
  parseAgentDefinitionText,
  taskStorageKey,
} = await import('./core.js');

describe('child lifecycle extension', () => {
  // The child-facing extension contract is one empty-input completion control with locked lifecycle guidance.
  // Invoking the extension factory through its public API catches accidental extra tools or non-terminating results.
  test('registers only the terminating subagent_done control', async () => {
    const registered: Array<Record<string, unknown>> = [];
    registerSubagentLifecycle({
      registerTool: (tool: unknown) => {
        registered.push(tool as Record<string, unknown>);
      },
    } as never);

    expect(registered).toHaveLength(1);
    const tool = registered[0]!;
    expect(tool).toMatchObject({
      name: 'subagent_done',
      parameters: { type: 'object', properties: {} },
      promptGuidelines: [
        expect.stringContaining('question inline'),
        expect.stringContaining('final response'),
        expect.stringContaining('final and sole tool call'),
      ],
    });
    expect(String(tool.description)).toContain('without calling subagent_done');
    const execute = tool.execute as () => Promise<{
      terminate?: boolean;
      details?: unknown;
    }>;
    await expect(execute()).resolves.toMatchObject({
      terminate: true,
      details: {},
    });
  });
});

describe('RPC framing', () => {
  // Valid JSON may contain U+2028, so treating it as a record boundary would corrupt assistant output.
  // Chunking bytes through the decoder asserts the child-process wire contract, not its buffering strategy.
  test('splits only on LF and preserves Unicode line separators', () => {
    const decoder = new RpcJsonlDecoder();
    const payload = JSON.stringify({ text: 'before\u2028after' });
    expect(decoder.push(Buffer.from(payload.slice(0, 7)))).toEqual([]);
    expect(decoder.push(Buffer.from(`${payload.slice(7)}\n`))).toEqual([
      payload,
    ]);
    expect(decoder.end()).toEqual([]);
  });
});

describe('session-scoped identities', () => {
  // Session isolation and collision-free task names prevent agents from leaking or overwriting state.
  // Distinct persistence addresses capture that user-visible lookup contract without fixing their encoding.
  test('separates parent sessions and formerly colliding task names', () => {
    expect(parentScopeKey('parent-a')).not.toBe(parentScopeKey('parent-b'));
    expect(taskStorageKey('review/api')).not.toBe(
      taskStorageKey('review__api'),
    );
  });
});

describe('agent templates', () => {
  // Routing and extension fields determine how a user-authored template configures its spawned Pi child.
  // Parsing definition text checks the accepted file-format boundary, not frontmatter parsing mechanics.
  test('parses optional routing and extension fields', () => {
    const definition = parseAgentDefinitionText(
      `---
name: reviewer
provider: openai-codex
model: gpt-5.6-sol
thinking: high
extensions: @scope/tools, ~/.pi/helper.ts
skills: web-investigate
---
Review the requested files.`,
      'fallback',
    );
    expect(definition).toMatchObject({
      name: 'reviewer',
      provider: 'openai-codex',
      model: 'gpt-5.6-sol',
      thinking: 'high',
      extensions: ['@scope/tools', '~/.pi/helper.ts'],
      skills: ['web-investigate'],
      prompt: 'Review the requested files.',
    });
  });
});

describe('completion mailbox', () => {
  // A wait with no completion must remain pending; returning early would falsely report lifecycle progress.
  // Driving public waitAgent with AbortSignal checks caller-visible wait semantics, not timer internals.
  test('waits until explicitly cancelled when no completion exists', async () => {
    const manager = new AgentManager();
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('cancelled')), 10);
    await expect(
      manager.waitAgent('empty-parent', undefined, controller.signal),
    ).rejects.toThrow('cancelled');
    await manager.shutdown();
  });

  // Concurrent completions must remain available for their intended parent and name waiters.
  // Observing the selected event and retained siblings verifies the mailbox contract, not its search algorithm.
  test('consumes one matching completion without dropping siblings', () => {
    const events = [
      {
        id: '1',
        parentSessionId: 'parent',
        agentName: '/one',
        status: 'completed',
        createdAt: 1,
      },
      {
        id: '2',
        parentSessionId: 'parent',
        agentName: '/two',
        status: 'completed',
        createdAt: 2,
      },
      {
        id: '3',
        parentSessionId: 'other',
        agentName: '/one',
        status: 'completed',
        createdAt: 3,
      },
    ] satisfies Parameters<typeof consumeFirstMatchingMailboxEvent>[0];
    expect(consumeFirstMatchingMailboxEvent(events, 'parent')?.agentName).toBe(
      '/one',
    );
    expect(events.map((event) => event.id)).toEqual(['2', '3']);
    expect(
      consumeFirstMatchingMailboxEvent(events, 'parent', new Set(['/two']))
        ?.agentName,
    ).toBe('/two');
    expect(events.map((event) => event.id)).toEqual(['3']);
  });
});
