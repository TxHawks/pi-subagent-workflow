import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { getSocketPath, type AgentInfo } from './core.js';
import { SubagentPeekOverlay } from './peek.js';

/* eslint-disable typescript/no-unsafe-type-assertion -- The behavioral test supplies only the public TUI and theme capabilities exercised by Peek rendering. */

const overlays: Array<SubagentPeekOverlay> = [];
const servers: Array<net.Server> = [];
const socketPaths: Array<string> = [];
const tempDirs: Array<string> = [];

function persistedNeedsInputAgent(): AgentInfo {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peek-test-'));
  tempDirs.push(tempDir);
  const id = `peek-${process.pid}-${tempDirs.length}`;
  const info: AgentInfo = {
    id,
    taskName: 'review-api',
    canonicalName: '/review-api',
    parentSessionId: 'parent-session',
    provider: 'test-provider',
    modelId: 'test-model',
    model: 'test-model',
    cwd: tempDir,
    sessionFile: path.join(tempDir, 'session.jsonl'),
    infoFile: path.join(tempDir, 'info.json'),
    logFile: path.join(tempDir, 'agent.log'),
    createdAt: 1,
    updatedAt: 2,
    messageCount: 2,
    status: 'needs_input',
    inputRequests: [
      {
        id: 'conversation-1',
        kind: 'conversation',
        title: 'Awaiting human response',
        content: 'Which API shape should I use?',
        requestedAt: 2,
      },
    ],
  };
  fs.writeFileSync(info.infoFile, JSON.stringify(info));
  return info;
}

async function serveDoneSync(agentId: string): Promise<void> {
  const socketPath = getSocketPath(agentId);
  socketPaths.push(socketPath);
  if (process.platform !== 'win32') {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true });
    fs.rmSync(socketPath, { force: true });
  }
  const server = net.createServer((connection) => {
    connection.write(
      `${JSON.stringify({
        type: 'sync',
        status: 'done',
        partialMessage: null,
        userMessage: null,
        activeTools: [],
      })}\n`,
    );
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

afterEach(async () => {
  for (const overlay of overlays.splice(0)) overlay.dispose();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          if (!server.listening) resolve();
          else server.close(() => resolve());
        }),
    ),
  );
  for (const socketPath of socketPaths.splice(0))
    if (process.platform !== 'win32') fs.rmSync(socketPath, { force: true });
  for (const tempDir of tempDirs.splice(0))
    fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Peek status rendering', () => {
  // Persisted needs-input is the user-actionable truth, so a settled broadcaster sync must not replace it with done.
  // Delivering the real sync wire shape and observing public render output reproduces the visible regression.
  // The focused status assertion avoids private state, handler calls, branch structure, and incidental full snapshots.
  test('keeps persisted needs-input visible after a done sync', async () => {
    const info = persistedNeedsInputAgent();
    await serveDoneSync(info.id);
    const requestRender = vi.fn<() => void>();
    const overlay = new SubagentPeekOverlay(
      { terminal: { rows: 24 }, requestRender } as never,
      {
        fg: (_color: string, text: string) => text,
        bold: (text: string) => text,
      } as never,
      info,
      () => undefined,
      () => Promise.resolve(),
    );
    overlays.push(overlay);

    await vi.waitFor(() => expect(requestRender).toHaveBeenCalled());

    const visibleOutput = overlay.render(80).join('\n');
    expect(visibleOutput).toContain('? needs-input');
    expect(visibleOutput).not.toContain('✓ done');
  });
});
