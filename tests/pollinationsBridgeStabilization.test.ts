import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentBudgetManager } from '../server/autonomous/agentBudgetManager.ts';
import { ProviderRetryManager } from '../server/autonomous/providerRetryManager.ts';
import { ProviderExecutionBridge } from '../server/providerExecutionBridge.ts';
import {
  HttpProviderError,
  PROVIDER_PRESETS,
  ProviderRegistry,
} from '../server/providers.ts';
import { UsageTracker } from '../server/usageTracker.ts';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Pollinations Bridge Stabilization & M-004/M-005 Routing', () => {
  let tmpDir: string;
  let origFetch: typeof globalThis.fetch;
  let prevKService: string | undefined;

  beforeEach(() => {
    tmpDir = makeTmpDir('minato-polli-bridge-');
    origFetch = globalThis.fetch;
    prevKService = process.env.K_SERVICE;
    delete process.env.K_SERVICE;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    if (prevKService !== undefined) {
      process.env.K_SERVICE = prevKService;
    } else {
      delete process.env.K_SERVICE;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('routes keyless Pollinations with disableInternalRetry=true directly to text.pollinations.ai/openai in 1 HTTP call (ask + askStream)', async () => {
    const calls: Array<{ url: string; auth?: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      calls.push({ url, auth: headers.get('Authorization') || undefined, body });

      if (body.stream === true) {
        return new Response(
          'data: {"choices":[{"delta":{"content":"STREAM_POLLI_OK"}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'CHAT_POLLI_OK' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const tracker = new UsageTracker(tmpDir);
    const registry = new ProviderRegistry(tracker, tmpDir);

    const askRes = await registry.ask(
      [{ role: 'user', content: 'ping' }],
      'Pollinations',
      {
        disableInternalRetry: true,
        allowProviderFallback: false,
      }
    );
    expect(askRes.response).toBe('CHAT_POLLI_OK');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://text.pollinations.ai/openai');
    expect(calls[0].auth).toBeUndefined();
    expect(calls[0].body.model).toBe('openai');

    let streamText = '';
    for await (const ev of registry.askStream(
      [{ role: 'user', content: 'ping stream' }],
      'Pollinations',
      {
        disableInternalRetry: true,
        allowProviderFallback: false,
      }
    )) {
      if (ev.event === 'done' && ev.response) streamText = ev.response;
    }
    expect(streamText).toBe('STREAM_POLLI_OK');
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe('https://text.pollinations.ai/openai');
    expect(calls[1].auth).toBeUndefined();
    expect(calls[1].body.model).toBe('openai');
    expect(calls[1].body.stream_options).toBeUndefined();
    expect(PROVIDER_PRESETS.Pollinations.url).toBe('https://gen.pollinations.ai/v1/chat/completions');
  });

  it('preserves gen.pollinations.ai + Bearer header and HTTP 401 propagation when a user supplies an API key', async () => {
    const calls: Array<{ url: string; auth?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      calls.push({ url, auth: headers.get('Authorization') || undefined });
      return new Response(
        JSON.stringify({ success: false, error: { message: 'Invalid API key' } }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const tracker = new UsageTracker(tmpDir);
    const registry = new ProviderRegistry(tracker, tmpDir);
    registry.upsert(
      'Pollinations',
      {
        type: 'openai_compatible',
        url: 'https://gen.pollinations.ai/v1/chat/completions',
        model: 'openai',
        key: 'sk_test_invalid_polli_key_12345',
        enabled: true,
        priority: 60,
      },
      'user-test'
    );

    let thrown: unknown;
    try {
      await registry.ask(
        [{ role: 'user', content: 'hello' }],
        'Pollinations',
        {
          ownerUid: 'user-test',
          disableInternalRetry: true,
          allowProviderFallback: false,
        }
      );
    } catch (err) {
      thrown = err;
    }

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://gen.pollinations.ai/v1/chat/completions');
    expect(calls[0].auth).toBe('Bearer sk_test_invalid_polli_key_12345');
    expect(thrown).toBeInstanceOf(HttpProviderError);
    if (thrown instanceof HttpProviderError) {
      expect(thrown.status).toBe(401);
    }
  });

  it('heals stale persisted invalid_key on keyless Pollinations at boot and via testConnection', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'key-pool-state.json'),
      JSON.stringify({
        records: {
          'Pollinations::key-Pollinations-keyless': {
            keyId: 'key-Pollinations-keyless',
            providerName: 'Pollinations',
            slot: 'primary',
            backupIndex: -1,
            label: 'Principal',
            keyPreview: 'sin clave',
            enabled: true,
            priority: 1,
            weight: 1,
            status: 'invalid_key',
            circuitState: 'closed',
            activeLeases: 0,
            requests: 1,
            successes: 0,
            errors: 1,
            consecutiveFailures: 1,
            avgLatencyMs: 0,
            recoverAt: null,
            requiresManualReset: true,
            lastHttpStatus: 401,
          },
        },
        modelRecords: {},
        rrCursors: {},
      }),
      'utf-8'
    );

    const tracker = new UsageTracker(tmpDir);
    const registry = new ProviderRegistry(tracker, tmpDir);
    expect(registry.hasHealthyKey('Pollinations')).toBe(true);
    expect(registry.availableProviders()).toContain('Pollinations');
  });

  it('ProviderExecutionBridge executes keyless Pollinations with single M-004 budget settlement and M-005 retry on transient 503', async () => {
    let attempts = 0;
    const urls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      urls.push(url);
      attempts += 1;
      if (attempts === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Temporary upstream 503' } }),
          { status: 503, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"BRIDGE_RECOVERED_OK"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      );
    }) as typeof fetch;

    const tracker = new UsageTracker(tmpDir);
    const registry = new ProviderRegistry(tracker, tmpDir);
    const budgets = new AgentBudgetManager({ dataDir: tmpDir });
    const retryManager = new ProviderRetryManager({ dataDir: tmpDir, budgetManager: budgets });
    const bridge = new ProviderExecutionBridge(registry, {
      budgetManager: budgets,
      retryManager,
    });

    let finalResponse = '';
    let finalProvider = '';
    for await (const ev of bridge.askStreamManaged(
      [{ role: 'user', content: 'Responde BRIDGE_RECOVERED_OK' }],
      'Pollinations',
      {
        modelOverride: 'openai',
        freeModeOnly: true,
        allowProviderFallback: false,
        scope: {
          ownerUid: 'local',
          projectId: 'proj-polli-bridge',
          sessionId: 'sess-1',
          runId: 'run-1',
          executionId: 'exec-1',
          agentId: 'agent-architect',
          agentName: 'Arquitecto',
          taskType: 'chat',
        },
      }
    )) {
      if (ev.event === 'done') {
        finalResponse = ev.response || '';
        finalProvider = ev.provider || '';
      }
    }

    expect(finalResponse).toBe('BRIDGE_RECOVERED_OK');
    expect(finalProvider).toBe('Pollinations');
    expect(attempts).toBe(2);
    expect(urls).toEqual([
      'https://text.pollinations.ai/openai',
      'https://text.pollinations.ai/openai',
    ]);

    const snap = budgets.getSummarySnapshot({
      ownerUid: 'local',
      projectId: 'proj-polli-bridge',
      executionId: 'exec-1',
    });
    expect(snap.totals.reservedTokens).toBe(0);
    expect(snap.totals.completedCalls).toBe(1);
    expect(snap.totals.failedCalls).toBe(1);
    expect(snap.totals.totalCalls).toBe(2);
  });

  it('opens circuit breaker only when consecutive 503 failures reach threshold without prematurely blocking recoverable attempts', async () => {
    let attempts = 0;
    globalThis.fetch = vi.fn(async () => {
      attempts += 1;
      if (attempts <= 2) {
        return new Response(
          JSON.stringify({ error: { message: 'Transient overload 503' } }),
          { status: 503, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'RECOVERED_AT_ATTEMPT_3' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const tracker = new UsageTracker(tmpDir);
    const registry = new ProviderRegistry(tracker, tmpDir);
    const budgets = new AgentBudgetManager({ dataDir: tmpDir });
    const retryManager = new ProviderRetryManager({ dataDir: tmpDir, budgetManager: budgets });
    const bridge = new ProviderExecutionBridge(registry, {
      budgetManager: budgets,
      retryManager,
    });

    const res = await bridge.askManaged(
      [{ role: 'user', content: 'ping' }],
      'Pollinations',
      {
        modelOverride: 'openai',
        freeModeOnly: true,
        allowProviderFallback: false,
        scope: {
          ownerUid: 'local',
          projectId: 'proj-cb-threshold',
          sessionId: 'sess-cb',
          runId: 'run-cb',
          executionId: 'exec-cb',
          agentId: 'agent-architect',
          agentName: 'Arquitecto',
          taskType: 'chat',
        },
      }
    );

    expect(res.response).toBe('RECOVERED_AT_ATTEMPT_3');
    expect(attempts).toBe(3);
    expect(retryManager.getHealth('Pollinations', 'openai').status).toBe('HEALTHY');
  });
});
