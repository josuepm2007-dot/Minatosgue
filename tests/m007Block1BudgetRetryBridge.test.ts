import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentBudgetManager } from '../server/autonomous/agentBudgetManager.ts';
import { ProviderRetryManager } from '../server/autonomous/providerRetryManager.ts';
import { GlobalOrchestrator } from '../server/orchestrator.ts';
import {
  ProviderExecutionBridge,
  isManagedHaltedError,
  type ManagedCallScope,
} from '../server/providerExecutionBridge.ts';
import { HttpProviderError, ProviderRegistry } from '../server/providers.ts';
import type { ChatMessageInput } from '../server/types.ts';
import { StudioStore } from '../server/studioStore.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { WorkspaceManager } from '../server/workspace.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeScope(overrides: Partial<ManagedCallScope> = {}): ManagedCallScope {
  return {
    ownerUid: 'user-a',
    projectId: 'proj-b1',
    sessionId: 'sess-b1',
    runId: 'run-b1',
    executionId: 'run-b1',
    taskId: 'task-b1',
    agentId: 'agent-dev',
    agentName: 'Developer',
    taskType: 'global_developer',
    ...overrides,
  };
}

interface FakeProviderConfig {
  model: string;
  isFree?: boolean;
  healthyKeys?: boolean[];
}

function createFakeRegistry(configs: Record<string, FakeProviderConfig>) {
  const askCalls: Array<{
    provider: string;
    messages: ChatMessageInput[];
    options: Record<string, unknown>;
  }> = [];
  const streamCalls: Array<{
    provider: string;
    messages: ChatMessageInput[];
    options: Record<string, unknown>;
  }> = [];
  const keyCursor = new Map<string, number>();

  let askImpl: (
    messages: ChatMessageInput[],
    preferred: string,
    signal: AbortSignal | undefined,
    options: Record<string, unknown>
  ) => Promise<{
    provider: string;
    model: string;
    response: string;
    usage?: {
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      source: 'provider_reported' | 'minato_estimated';
    };
  }> = async (_messages, preferred, _signal, options) => ({
    provider: preferred,
    model: String(options.modelOverride || configs[preferred]?.model || 'mock-model'),
    response: `ok:${preferred}`,
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, source: 'provider_reported' },
  });

  let streamImpl: (
    messages: ChatMessageInput[],
    preferred: string,
    signal: AbortSignal | undefined,
    options: Record<string, unknown>
  ) => AsyncGenerator<
    | { event: 'start'; provider: string; model: string }
    | { event: 'chunk'; provider: string; model: string; delta: string }
    | {
        event: 'done';
        provider: string;
        model: string;
        response: string;
        usage?: {
          inputTokens: number;
          outputTokens: number;
          totalTokens: number;
          source: 'provider_reported' | 'minato_estimated';
        };
      }
  > = async function* (_messages, preferred, _signal, options) {
    const model = String(options.modelOverride || configs[preferred]?.model || 'mock-model');
    yield { event: 'start', provider: preferred, model };
    yield { event: 'chunk', provider: preferred, model, delta: 'hola ' };
    yield { event: 'chunk', provider: preferred, model, delta: 'mundo' };
    yield {
      event: 'done',
      provider: preferred,
      model,
      response: 'hola mundo',
      usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120, source: 'provider_reported' },
    };
  };

  const registry = {
    availableProviders: () => Object.keys(configs),
    get: (name: string) => {
      const cfg = configs[name];
      if (!cfg) return undefined;
      return { model: cfg.model, enabled: true, url: 'https://example.invalid' };
    },
    hasHealthyKey: (name: string) => {
      const cfg = configs[name];
      if (!cfg) return false;
      if (!cfg.healthyKeys) return false;
      const idx = keyCursor.get(name) ?? 0;
      return Boolean(cfg.healthyKeys[idx]);
    },
    advanceKey: (name: string) => {
      keyCursor.set(name, (keyCursor.get(name) ?? 0) + 1);
    },
    checkFreeModeCompliance: (name: string, _model: string, freeModeOnly: boolean, allowPaid: boolean) => {
      const cfg = configs[name];
      if (freeModeOnly && !allowPaid && cfg?.isFree === false) {
        throw new Error(`Proveedor ${name} requiere plan pago.`);
      }
    },
    ask: async (
      messages: ChatMessageInput[],
      preferred: string,
      signal: AbortSignal | undefined,
      options: Record<string, unknown> = {}
    ) => {
      askCalls.push({ provider: preferred, messages, options });
      return askImpl(messages, preferred, signal, options);
    },
    askStream: async function* (
      messages: ChatMessageInput[],
      preferred: string,
      signal: AbortSignal | undefined,
      options: Record<string, unknown> = {}
    ) {
      streamCalls.push({ provider: preferred, messages, options });
      yield* streamImpl(messages, preferred, signal, options);
    },
  };

  return {
    registry: registry as unknown as ProviderRegistry,
    askCalls,
    streamCalls,
    setAskImpl: (fn: typeof askImpl) => {
      askImpl = fn;
    },
    setStreamImpl: (fn: typeof streamImpl) => {
      streamImpl = fn;
    },
    advanceKey: (name: string) => registry.advanceKey(name),
  };
}

describe('M-007 Bloque 1 — ProviderExecutionBridge (M-004 + M-005 integration)', () => {
  let tmpDir: string;
  let budgets: AgentBudgetManager;
  let retryManager: ProviderRetryManager;

  beforeEach(() => {
    tmpDir = makeTempDir('minato-m007-b1-');
    budgets = new AgentBudgetManager({ dataDir: tmpDir });
    retryManager = new ProviderRetryManager({
      dataDir: tmpDir,
      budgetManager: budgets,
      sleepFn: async () => undefined,
      randomFn: () => 0.5,
      policy: {
        maxAttempts: 2,
        baseDelayMs: 50,
        maxDelayMs: 250,
        circuitFailureThreshold: 2,
        circuitOpenDurationMs: 60_000,
      },
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('1 & 13: successful response settles M-004 budget exactly once with zero double accounting', async () => {
    const fake = createFakeRegistry({
      Groq: { model: 'llama-3.3-70b-versatile', isFree: true },
    });
    const bridge = new ProviderExecutionBridge(fake.registry, {
      budgetManager: budgets,
      retryManager,
    });

    const res = await bridge.askManaged([{ role: 'user', content: 'Hola' }], 'Groq', {
      allowProviderFallback: true,
      freeModeOnly: true,
      scope: makeScope({ requestId: 'req-ok-1' }),
    });

    expect(res.response).toBe('ok:Groq');
    expect(fake.askCalls).toHaveLength(1);
    expect(fake.askCalls[0].options.disableInternalRetry).toBe(true);
    expect(fake.askCalls[0].options.allowProviderFallback).toBe(false);

    const snap = budgets.getSummarySnapshot({
      ownerUid: 'user-a',
      projectId: 'proj-b1',
      executionId: 'run-b1',
    });
    expect(snap.totals.entriesCount).toBe(1);
    expect(snap.totals.completedCalls).toBe(1);
    expect(snap.totals.confirmedTokens).toBe(150);
    expect(snap.totals.reservedTokens).toBe(0);
  });

  it('2: HTTP 429 records RATE_LIMITED cooldown, retries cleanly, and falls back to healthy provider', async () => {
    const fake = createFakeRegistry({
      Groq: { model: 'groq-primary', isFree: true },
      Gemini: { model: 'gemini-fallback', isFree: true },
    });
    fake.setAskImpl(async (_msgs, provider) => {
      if (provider === 'Groq') {
        throw new HttpProviderError('Rate limit exceeded', 429, { 'retry-after': '1' });
      }
      return {
        provider: 'Gemini',
        model: 'gemini-fallback',
        response: 'recovered-from-429',
        usage: { inputTokens: 60, outputTokens: 30, totalTokens: 90, source: 'provider_reported' },
      };
    });

    const bridge = new ProviderExecutionBridge(fake.registry, {
      budgetManager: budgets,
      retryManager,
    });

    const res = await bridge.askManaged([{ role: 'user', content: 'Test 429' }], 'Groq', {
      allowProviderFallback: true,
      freeModeOnly: true,
      scope: makeScope({ requestId: 'req-429' }),
    });

    expect(res.provider).toBe('Gemini');
    expect(res.response).toBe('recovered-from-429');
    expect(res.managedMeta?.providerSwitched).toBe(true);
    expect(retryManager.getHealth('Groq', 'groq-primary').status).toBe('RATE_LIMITED');
    expect(fake.askCalls.filter((c) => c.provider === 'Groq').length).toBeLessThanOrEqual(2);
  });

  it('3: HTTP 401 without backup key blocks immediately with zero pointless retries', async () => {
    const fake = createFakeRegistry({
      OpenAI: { model: 'gpt-4o-mini', isFree: false, healthyKeys: [false] },
    });
    const secret = 'sk-proj-SUPER_SECRET_KEY_1234567890';
    fake.setAskImpl(async () => {
      throw new HttpProviderError(`Unauthorized invalid api key ${secret}`, 401);
    });

    const bridge = new ProviderExecutionBridge(fake.registry, {
      budgetManager: budgets,
      retryManager,
    });

    let caught: unknown;
    try {
      await bridge.askManaged([{ role: 'user', content: 'Auth fail' }], 'OpenAI', {
        allowProviderFallback: true,
        freeModeOnly: false,
        allowPaid: true,
        scope: makeScope({ requestId: 'req-401-no-bak' }),
      });
    } catch (err) {
      caught = err;
    }

    expect(isManagedHaltedError(caught)).toBe(true);
    if (isManagedHaltedError(caught)) {
      expect(caught.nonRecoverable).toBe(true);
      expect(caught.attemptsMade).toBe(1);
      expect(caught.message).not.toContain(secret);
    }
    expect(fake.askCalls).toHaveLength(1);
    expect(retryManager.getHealth('OpenAI', 'gpt-4o-mini').status).toBe('AUTH_FAILED');
  });

  it('4: HTTP 503 retries transiently with backoff and succeeds when provider recovers', async () => {
    const fake = createFakeRegistry({
      Groq: { model: 'groq-503', isFree: true },
      Gemini: { model: 'gemini-ok', isFree: true },
    });
    let groqCount = 0;
    fake.setAskImpl(async (_msgs, provider) => {
      if (provider === 'Groq') {
        groqCount += 1;
        if (groqCount === 1) {
          throw new HttpProviderError('Service temporarily unavailable', 503);
        }
      }
      return {
        provider,
        model: 'groq-503',
        response: 'recovered-after-503',
        usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60, source: 'provider_reported' },
      };
    });

    const bridge = new ProviderExecutionBridge(fake.registry, {
      budgetManager: budgets,
      retryManager,
    });

    const res = await bridge.askManaged([{ role: 'user', content: 'Test 503' }], 'Groq', {
      allowProviderFallback: true,
      freeModeOnly: true,
      scope: makeScope({ requestId: 'req-503' }),
    });

    expect(res.provider).toBe('Groq');
    expect(res.response).toBe('recovered-after-503');
    expect(groqCount).toBe(2);
    expect(res.managedMeta?.retriesMade).toBe(1);
  });

  it('5: timeout is classified accurately and falls back cleanly', async () => {
    const fake = createFakeRegistry({
      Groq: { model: 'groq-slow', isFree: true },
      Gemini: { model: 'gemini-fast', isFree: true },
    });
    fake.setAskImpl(async (_msgs, provider) => {
      if (provider === 'Groq') {
        const err = new Error('Tiempo de espera agotado (timeout) tras 30s');
        err.name = 'TimeoutError';
        throw err;
      }
      return {
        provider: 'Gemini',
        model: 'gemini-fast',
        response: 'fallback-after-timeout',
        usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45, source: 'provider_reported' },
      };
    });

    const bridge = new ProviderExecutionBridge(fake.registry, {
      budgetManager: budgets,
      retryManager,
    });

    const res = await bridge.askManaged([{ role: 'user', content: 'Timeout test' }], 'Groq', {
      allowProviderFallback: true,
      freeModeOnly: true,
      scope: makeScope({ requestId: 'req-timeout' }),
    });

    expect(res.provider).toBe('Gemini');
    expect(res.response).toBe('fallback-after-timeout');
    const attempts = retryManager.listAttempts({ ownerUid: 'user-a', projectId: 'proj-b1' });
    expect(attempts.some((a) => a.errorType === 'TIMEOUT')).toBe(true);
  });

  it('6: unavailable provider (circuit breaker OPEN) skips straight to healthy fallback', async () => {
    const fake = createFakeRegistry({
      Groq: { model: 'groq-dead', isFree: true },
      Gemini: { model: 'gemini-alive', isFree: true },
    });
    retryManager.forceCircuitState('Groq', 'groq-dead', 'OPEN', 60_000);

    const bridge = new ProviderExecutionBridge(fake.registry, {
      budgetManager: budgets,
      retryManager,
    });

    const res = await bridge.askManaged([{ role: 'user', content: 'CB test' }], 'Groq', {
      allowProviderFallback: true,
      freeModeOnly: true,
      scope: makeScope({ requestId: 'req-cb-open' }),
    });

    expect(res.provider).toBe('Gemini');
    expect(fake.askCalls.filter((c) => c.provider === 'Groq')).toHaveLength(0);
    expect(fake.askCalls.filter((c) => c.provider === 'Gemini')).toHaveLength(1);
  });

  it('7: rotates backup key cleanly on 401/429 when healthy backup key exists', async () => {
    const fake = createFakeRegistry({
      Groq: { model: 'groq-rot', isFree: true, healthyKeys: [true, true] },
    });
    let attempt = 0;
    fake.setAskImpl(async (_msgs, provider) => {
      attempt += 1;
      if (attempt === 1) {
        // Simulates keyPool marking key #1 invalid while key #2 remains healthy
        throw new HttpProviderError('Unauthorized invalid api key', 401);
      }
      return {
        provider,
        model: 'groq-rot',
        response: 'ok-with-backup-key',
        usage: { inputTokens: 25, outputTokens: 25, totalTokens: 50, source: 'provider_reported' },
      };
    });

    const bridge = new ProviderExecutionBridge(fake.registry, {
      budgetManager: budgets,
      retryManager,
    });

    const res = await bridge.askManaged([{ role: 'user', content: 'Rotate key' }], 'Groq', {
      allowProviderFallback: false,
      freeModeOnly: true,
      scope: makeScope({ requestId: 'req-key-rot' }),
    });

    expect(res.response).toBe('ok-with-backup-key');
    expect(attempt).toBe(2);
    expect(res.managedMeta?.retriesMade).toBe(1);
  });

  it('8 & 9: fallback switches provider while preserving full message context and respecting freeModeOnly', async () => {
    const fake = createFakeRegistry({
      Groq: { model: 'groq-down', isFree: true },
      OpenAI: { model: 'gpt-4o-paid', isFree: false },
      Gemini: { model: 'gemini-free', isFree: true },
    });
    fake.setAskImpl(async (_msgs, provider) => {
      if (provider === 'Groq') {
        throw new HttpProviderError('Service unavailable', 503);
      }
      return {
        provider,
        model: provider === 'Gemini' ? 'gemini-free' : 'gpt-4o-paid',
        response: `answered-by-${provider}`,
        usage: { inputTokens: 50, outputTokens: 25, totalTokens: 75, source: 'provider_reported' },
      };
    });

    const originalMessages: ChatMessageInput[] = [
      { role: 'system', content: 'SYSTEM_RULE_CTX_991' },
      { role: 'user', content: 'FIRST_TURN_CTX_882' },
      { role: 'assistant', content: 'ACK_CTX_773' },
      { role: 'user', content: 'FINAL_QUESTION_CTX_664' },
    ];

    const bridge = new ProviderExecutionBridge(fake.registry, {
      budgetManager: budgets,
      retryManager,
    });

    const res = await bridge.askManaged(originalMessages, 'Groq', {
      allowProviderFallback: true,
      freeModeOnly: true,
      allowPaid: false,
      scope: makeScope({ requestId: 'req-ctx-fb' }),
    });

    // Must skip paid OpenAI and land on free Gemini
    expect(res.provider).toBe('Gemini');
    expect(fake.askCalls.some((c) => c.provider === 'OpenAI')).toBe(false);
    const geminiCall = fake.askCalls.find((c) => c.provider === 'Gemini');
    expect(geminiCall?.messages).toEqual(originalMessages);
  });

  it('10: budget exhaustion blocks LLM calls AND halts autonomous repair loop', async () => {
    budgets.setMode('user-a', 'CUSTOM', {
      maxExecutionTokens: 512,
      maxExecutionCalls: 1,
      maxAgentTokens: 512,
      maxAgentCalls: 1,
      maxProjectTokens: 512,
      maxProjectCalls: 1,
    }, 'proj-budget-cap');

    const fake = createFakeRegistry({
      Groq: { model: 'groq-b', isFree: true },
    });
    const bridge = new ProviderExecutionBridge(fake.registry, {
      budgetManager: budgets,
      retryManager,
    });

    // First call consumes the single allowed call
    await bridge.askManaged([{ role: 'user', content: 'Call 1' }], 'Groq', {
      freeModeOnly: true,
      scope: makeScope({ projectId: 'proj-budget-cap', runId: 'run-cap', executionId: 'run-cap', requestId: 'cap-1' }),
    });

    // Second call must be blocked BEFORE touching the provider
    let caught: unknown;
    try {
      await bridge.askManaged([{ role: 'user', content: 'Call 2' }], 'Groq', {
        freeModeOnly: true,
        scope: makeScope({ projectId: 'proj-budget-cap', runId: 'run-cap', executionId: 'run-cap', requestId: 'cap-2' }),
      });
    } catch (err) {
      caught = err;
    }
    expect(isManagedHaltedError(caught)).toBe(true);
    if (isManagedHaltedError(caught)) {
      expect(caught.haltedByBudget).toBe(true);
    }
    expect(fake.askCalls).toHaveLength(1);

    // Repair loop guard must also halt immediately
    const repairCheck = bridge.checkRepairBudget({
      attemptNumber: 1,
      scope: makeScope({ projectId: 'proj-budget-cap', runId: 'run-cap', executionId: 'run-cap' }),
    });
    expect(repairCheck.allowed).toBe(false);
  });

  it('11: streaming supports pre-chunk failover cleanly and blocks blind replay after mid-stream cut', async () => {
    // 11a: Pre-chunk 503 failover to healthy Gemini
    const fakePre = createFakeRegistry({
      Groq: { model: 'groq-s1', isFree: true },
      Gemini: { model: 'gemini-s1', isFree: true },
    });
    fakePre.setStreamImpl(async function* (_msgs, provider) {
      if (provider === 'Groq') {
        throw new HttpProviderError('503 before first chunk', 503);
      }
      yield { event: 'start', provider: 'Gemini', model: 'gemini-s1' };
      yield { event: 'chunk', provider: 'Gemini', model: 'gemini-s1', delta: 'stream-' };
      yield { event: 'chunk', provider: 'Gemini', model: 'gemini-s1', delta: 'ok' };
      yield {
        event: 'done',
        provider: 'Gemini',
        model: 'gemini-s1',
        response: 'stream-ok',
        usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40, source: 'provider_reported' },
      };
    });

    const bridgePre = new ProviderExecutionBridge(fakePre.registry, {
      budgetManager: budgets,
      retryManager,
    });
    const eventsPre: string[] = [];
    let outPre = '';
    for await (const ev of bridgePre.askStreamManaged([{ role: 'user', content: 'Stream pre' }], 'Groq', {
      allowProviderFallback: true,
      freeModeOnly: true,
      scope: makeScope({ requestId: 'req-stream-pre' }),
    })) {
      eventsPre.push(ev.event);
      if (ev.event === 'chunk') outPre += ev.delta;
    }
    expect(outPre).toBe('stream-ok');
    expect(eventsPre).toContain('provider_fallback');
    expect(eventsPre).toContain('done');

    // 11b: Mid-stream error after chunk emission must NOT replay duplicate chunks and MUST record failure
    const fakeMid = createFakeRegistry({
      Groq: { model: 'groq-mid', isFree: true },
      Gemini: { model: 'gemini-mid', isFree: true },
    });
    fakeMid.setStreamImpl(async function* (_msgs, provider) {
      yield { event: 'start', provider, model: 'groq-mid' };
      yield { event: 'chunk', provider, model: 'groq-mid', delta: 'PARTIAL_' };
      throw new HttpProviderError('Upstream connection reset', 503);
    });

    const bridgeMid = new ProviderExecutionBridge(fakeMid.registry, {
      budgetManager: budgets,
      retryManager,
    });
    let partialText = '';
    let midErr: unknown;
    try {
      for await (const ev of bridgeMid.askStreamManaged([{ role: 'user', content: 'Stream mid' }], 'Groq', {
        allowProviderFallback: true,
        freeModeOnly: true,
        scope: makeScope({ requestId: 'req-stream-mid' }),
      })) {
        if (ev.event === 'chunk') partialText += ev.delta;
      }
    } catch (err) {
      midErr = err;
    }
    expect(partialText).toBe('PARTIAL_');
    expect(fakeMid.streamCalls).toHaveLength(1);
    expect(isManagedHaltedError(midErr)).toBe(true);
    if (isManagedHaltedError(midErr)) {
      expect(midErr.midStreamInterrupted).toBe(true);
    }
    expect(retryManager.getHealth('Groq', 'groq-mid').totalFailures).toBeGreaterThanOrEqual(1);
  });

  it('12: run cancellation aborts immediately without retrying and releases M-004 reservation', async () => {
    const fake = createFakeRegistry({
      Groq: { model: 'groq-cancel', isFree: true },
      Gemini: { model: 'gemini-cancel', isFree: true },
    });
    const controller = new AbortController();
    controller.abort(new DOMException('Cancelada por el usuario', 'AbortError'));

    const bridge = new ProviderExecutionBridge(fake.registry, {
      budgetManager: budgets,
      retryManager,
    });

    let caught: unknown;
    try {
      await bridge.askManaged([{ role: 'user', content: 'Cancel me' }], 'Groq', {
        allowProviderFallback: true,
        freeModeOnly: true,
        signal: controller.signal,
        scope: makeScope({ runId: 'run-cancel', executionId: 'run-cancel', requestId: 'req-cancel' }),
      });
    } catch (err) {
      caught = err;
    }

    expect(isManagedHaltedError(caught)).toBe(true);
    if (isManagedHaltedError(caught)) {
      expect(caught.haltedByCancellation).toBe(true);
    }
    expect(fake.askCalls).toHaveLength(0);
    const snap = budgets.getSummarySnapshot({
      ownerUid: 'user-a',
      projectId: 'proj-b1',
      executionId: 'run-cancel',
    });
    expect(snap.totals.reservedTokens).toBe(0);
  });

  it('14: real ProviderRegistry.ask with disableInternalRetry makes exactly 1 HTTP request and preserves HTTP status', async () => {
    const prevKService = process.env.K_SERVICE;
    let requestHits = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      requestHits += 1;
      return new Response(JSON.stringify({ error: { message: 'Temporary overload' } }), {
        status: 503,
        headers: { 'Content-Type': 'application/json', 'retry-after': '2' },
      });
    });

    try {
      delete process.env.K_SERVICE;
      const reg = new ProviderRegistry(undefined, tmpDir);
      reg.upsert(
        'Groq',
        {
          type: 'openai',
          url: 'https://api.groq.com/openai/v1/chat/completions',
          model: 'llama-3.3-70b-versatile',
          key: 'test-primary-key-placeholder-not-real-123456',
          backupKeys: [
            {
              id: 'bak-1',
              label: 'Backup 1',
              key: 'test-backup-key-placeholder-not-real-987654',
              enabled: true,
            },
          ],
          enabled: true,
          priority: 1,
        },
        'user-local'
      );

      let thrown: unknown;
      try {
        await reg.ask([{ role: 'user', content: 'ping' }], 'Groq', undefined, {
          ownerUid: 'user-local',
          allowProviderFallback: false,
          disableInternalRetry: true,
        });
      } catch (err) {
        thrown = err;
      }

      expect(requestHits).toBe(1);
      expect(thrown).toBeInstanceOf(HttpProviderError);
      if (thrown instanceof HttpProviderError) {
        expect(thrown.status).toBe(503);
        expect(thrown.headers?.['retry-after']).toBe('2');
      }
    } finally {
      if (prevKService !== undefined) process.env.K_SERVICE = prevKService;
      fetchSpy.mockRestore();
    }
  });

  it('GlobalOrchestrator attaches and exposes shared M-004 and M-005 instances without duplication', () => {
    const store = new StudioStore(tmpDir);
    const workspace = new WorkspaceManager(tmpDir);
    const uploads = new UploadAnalyzerStore(tmpDir);
    const reg = new ProviderRegistry(undefined, tmpDir);
    const orchestrator = new GlobalOrchestrator(reg, store, workspace, uploads);

    orchestrator.setAutonomousControls({
      budgetManager: budgets,
      retryManager,
    });

    const controls = orchestrator.getAutonomousControls();
    expect(controls.budgetManager).toBe(budgets);
    expect(controls.retryManager).toBe(retryManager);
  });
});
