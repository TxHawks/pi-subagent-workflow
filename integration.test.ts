import { once } from 'node:events';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test } from 'vitest';

import { RealRuntimeHarness, spawnParams } from './testing/runtime-harness.js';

import type { ChildProcessWithoutNullStreams } from 'node:child_process';

const temporaryDirectories: Array<string> = [];
const realHarnesses: Array<RealRuntimeHarness> = [];

function temporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function sse(chunks: Array<unknown>): string {
  return `${chunks
    .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
    .join('')}data: [DONE]\n\n`;
}

function completionDeclarationResponse(): string {
  const base = {
    id: 'chatcmpl-ticket-25',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'smoke-model',
  };
  return sse([
    {
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            content: 'Lifecycle smoke complete.',
          },
          finish_reason: null,
        },
      ],
    },
    {
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call_done',
                type: 'function',
                function: { name: 'subagent_done', arguments: '' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '{}' } }],
          },
          finish_reason: null,
        },
      ],
    },
    {
      ...base,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: 'tool_calls',
        },
      ],
    },
  ]);
}

function fallbackResponse(): string {
  return sse([
    {
      id: 'chatcmpl-unexpected-follow-up',
      object: 'chat.completion.chunk',
      created: 2,
      model: 'smoke-model',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: 'Unexpected follow-up.' },
          finish_reason: null,
        },
      ],
    },
    {
      id: 'chatcmpl-unexpected-follow-up',
      object: 'chat.completion.chunk',
      created: 2,
      model: 'smoke-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    },
  ]);
}

async function listen(server: http.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Smoke server did not bind a TCP port.');
  return address.port;
}

async function closeServer(server: http.Server): Promise<void> {
  if (!server.listening) return;
  server.close();
  await once(server, 'close');
}

async function waitForExit(
  child: ChildProcessWithoutNullStreams,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null)
    return { code: child.exitCode, signal: child.signalCode };
  return await new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

function toolNames(payload: unknown): Array<string> {
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('tools' in payload) ||
    !Array.isArray(payload.tools)
  )
    return [];
  return payload.tools.flatMap((tool) => {
    if (
      typeof tool !== 'object' ||
      tool === null ||
      !('function' in tool) ||
      typeof tool.function !== 'object' ||
      tool.function === null ||
      !('name' in tool.function) ||
      typeof tool.function.name !== 'string'
    )
      return [];
    return [tool.function.name];
  });
}

function restoreEnvironment(
  previous: ReadonlyMap<string, string | undefined>,
): void {
  for (const [name, value] of previous) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

afterEach(async () => {
  await Promise.all(
    realHarnesses.splice(0).map((harness) => harness.dispose()),
  );
  for (const directory of temporaryDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

// This credential-free contract smoke crosses the actual Pi 0.82.1 CLI, RPC, extension, provider, and tool loop.
// The local provider request proves lifecycle guidance/tool injection; one request plus clean exit proves terminate: true.
test('injects lifecycle guidance and terminates completion in a real Pi RPC child', async () => {
  const requests: Array<unknown> = [];
  const server = http.createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const payload: unknown = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(payload);
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      response.end(
        requests.length === 1
          ? completionDeclarationResponse()
          : fallbackResponse(),
      );
    });
  });
  const port = await listen(server);
  const fixtureDirectory = temporaryDirectory('pi-subagent-lifecycle-smoke-');
  const providerExtension = path.join(fixtureDirectory, 'smoke-provider.ts');
  fs.writeFileSync(
    providerExtension,
    `import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
  pi.registerProvider('smoke', {
    baseUrl: 'http://127.0.0.1:${port}/v1',
    apiKey: 'dummy',
    api: 'openai-completions',
    models: [{
      id: 'smoke-model',
      name: 'Smoke Model',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 4096,
      maxTokens: 128,
    }],
  });
}
`,
  );

  const environmentNames = [
    'PI_SUBAGENT_PI_BIN',
    'PI_CODING_AGENT_DIR',
    'PI_OFFLINE',
  ];
  const previousEnvironment = new Map(
    environmentNames.map((name) => [name, process.env[name]]),
  );
  process.env.PI_SUBAGENT_PI_BIN = path.resolve('node_modules/.bin/pi');
  process.env.PI_CODING_AGENT_DIR = path.join(
    fixtureDirectory,
    'empty-agent-dir',
  );
  process.env.PI_OFFLINE = '1';

  try {
    const harness = new RealRuntimeHarness({
      defaults: { extensions: [providerExtension] },
    });
    realHarnesses.push(harness);
    const params = spawnParams(
      'real-lifecycle-smoke',
      'Return the fixed smoke result and declare completion.',
    );
    params.inheritedProvider = 'smoke';
    params.inheritedModelId = 'smoke-model';
    params.inheritedThinking = 'off';

    await harness.manager.spawnAgent(params);
    const completion = await harness.manager.waitAgent(
      params.parentSessionId,
      ['real-lifecycle-smoke'],
      AbortSignal.timeout(15_000),
    );
    expect(completion).toMatchObject({
      event: {
        agentName: '/real-lifecycle-smoke',
        status: 'completed',
        finalResponse: 'Lifecycle smoke complete.',
      },
    });

    const launch = harness.adapter.launches[0]!;
    const extensionArguments = launch.args.flatMap((argument, index) =>
      argument === '--extension' ? [launch.args[index + 1]] : [],
    );
    expect(launch.args).toContain('--no-extensions');
    expect(path.basename(extensionArguments[0]!)).toBe('core.ts');
    expect(extensionArguments[1]).toBe(providerExtension);

    const exit = await waitForExit(harness.adapter.child());
    expect(exit).toEqual({ code: 0, signal: null });
    expect(requests).toHaveLength(1);
    expect(toolNames(requests[0])).toContain('subagent_done');
    const serializedRequest = JSON.stringify(requests[0]);
    expect(serializedRequest).toContain('Ask any human question inline');
    expect(serializedRequest).toContain('final and sole tool call');
  } finally {
    restoreEnvironment(previousEnvironment);
    await closeServer(server);
  }
}, 20_000);
