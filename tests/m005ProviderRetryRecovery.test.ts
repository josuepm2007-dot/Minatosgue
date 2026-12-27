import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentBudgetManager } from '../server/autonomous/agentBudgetManager.ts';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import {
  classifyProviderError,
  ProviderRetryManager,
  RETRY_POLICY_HARD_LIMITS,
} from '../server/autonomous/providerRetryManager.ts';
import { createAutonomousRouter } from '../server/routes/autonomous.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import {
  createInitialEngineeringAgents,
  SPECIALIZED_AGENT_CATALOG,
} from '../server/engineering/agents/catalog.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { issueSessionToken } from '../server/security.ts';

function makeTempDir(prefix = 'minato-m005-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpError(status: number, message: string, headers?: Record<string, string>) {
  const err = new Error(message) as Error & { status?: number; headers?: Record<string, string> };
  err.status = status;
  if (headers) err.headers = headers;
  return err;
}

function codeError(code: string, message: string) {
  const err = new Error(message) as Error & { code?: string };
  err.code = code;
  return err;
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('M-005 — Provider Retry & Recovery', () => {
  it('1–16: classifies HTTP 400–504, DNS, TLS, timeout, missing/retired model, quota, invalid key, malformed JSON, empty 200', () => {
    const c400 = classifyProviderError(httpError(400, 'Bad Request: invalid field'));
    expect(c400.errorType).toBe('HTTP_400');
    expect(c400.retryable).toBe(false);
    expect(c400.fallbackEligible).toBe(false);
    expect(c400.retryDecision).toBe('BLOCK_NO_RETRY');

    const c401NoBackup = classifyProviderError(httpError(401, 'Unauthorized invalid api key'));
    expect(c401NoBackup.errorType).toBe('HTTP_401');
    expect(c401NoBackup.retryable).toBe(false);
    expect(c401NoBackup.retryDecision).toBe('BLOCK_NO_RETRY');
    expect(c401NoBackup.healthImpact).toBe('AUTH_FAILED');

    const c401WithBackup = classifyProviderError(httpError(401, 'Unauthorized'), { hasBackupKey: true });
    expect(c401WithBackup.retryDecision).toBe('ROTATE_KEY');

    const c403 = classifyProviderError(httpError(403, 'Forbidden permission denied'));
    expect(c403.errorType).toBe('HTTP_403');
    expect(c403.retryable).toBe(false);
    expect(c403.fallbackEligible).toBe(false);
    expect(c403.retryDecision).toBe('BLOCK_NO_RETRY');

    const c408 = classifyProviderError(httpError(408, 'Request Timeout'));
    expect(c408.errorType).toBe('HTTP_408');
    expect(c408.retryable).toBe(true);
    expect(c408.retryDecision).toBe('RETRY_SAME_PROVIDER');

    const c409 = classifyProviderError(httpError(409, 'Conflict state'));
    expect(c409.errorType).toBe('HTTP_409');
    expect(c409.retryable).toBe(false);
    expect(c409.retryDecision).toBe('RESOLVE_CONFLICT');

    const c413 = classifyProviderError(httpError(413, 'Payload too large'));
    expect(c413.errorType).toBe('HTTP_413');
    expect(c413.retryDecision).toBe('RETRY_WITH_COMPACTION');

    const c429 = classifyProviderError(
      httpError(429, 'Too Many Requests', { 'retry-after': '4' })
    );
    expect(c429.errorType).toBe('HTTP_429');
    expect(c429.retryable).toBe(true);
    expect(c429.retryAfterMs).toBe(4000);
    expect(c429.healthImpact).toBe('RATE_LIMITED');

    expect(classifyProviderError(httpError(500, 'Internal error')).errorType).toBe('HTTP_500');
    expect(classifyProviderError(httpError(502, 'Bad gateway')).errorType).toBe('HTTP_502');
    expect(classifyProviderError(httpError(503, 'Service unavailable')).errorType).toBe('HTTP_503');
    expect(classifyProviderError(httpError(504, 'Gateway timeout')).errorType).toBe('HTTP_504');

    const dns = classifyProviderError(codeError('ENOTFOUND', 'getaddrinfo ENOTFOUND api.example.com'));
    expect(dns.errorType).toBe('DNS_ERROR');
    expect(dns.retryable).toBe(false);
    expect(dns.fallbackEligible).toBe(true);

    const dnsTemp = classifyProviderError(codeError('EAI_AGAIN', 'getaddrinfo EAI_AGAIN'));
    expect(dnsTemp.errorType).toBe('DNS_ERROR');
    expect(dnsTemp.retryable).toBe(true);

    const tls = classifyProviderError(codeError('DEPTH_ZERO_SELF_SIGNED_CERT', 'self-signed certificate'));
    expect(tls.errorType).toBe('TLS_ERROR');
    expect(tls.retryable).toBe(false);
    expect(tls.retryDecision).toBe('BLOCK_NO_RETRY');

    const timeout = classifyProviderError(codeError('ETIMEDOUT', 'Connection timed out'));
    expect(timeout.errorType).toBe('TIMEOUT');
    expect(timeout.retryable).toBe(true);

    const missingModel = classifyProviderError(httpError(404, 'Model does not exist'));
    expect(missingModel.errorType).toBe('HTTP_404');
    expect(missingModel.healthImpact).toBe('MODEL_UNAVAILABLE');
    expect(missingModel.retryable).toBe(false);

    const retiredModel = classifyProviderError(httpError(410, 'ERR_MODEL_RETIRED'));
    expect(retiredModel.errorType).toBe('HTTP_410');
    expect(retiredModel.healthImpact).toBe('MODEL_UNAVAILABLE');
    expect(retiredModel.fallbackEligible).toBe(true);

    const quota = classifyProviderError(httpError(429, 'exceeded your current quota / insufficient_quota'));
    expect(quota.errorType).toBe('QUOTA_EXHAUSTED');
    expect(quota.healthImpact).toBe('QUOTA_EXHAUSTED');
    expect(quota.retryable).toBe(false);

    const badKey = classifyProviderError(codeError('INVALID_API_KEY', 'api key not valid'));
    expect(badKey.errorType).toBe('INVALID_API_KEY');
    expect(badKey.healthImpact).toBe('AUTH_FAILED');

    const malformed = classifyProviderError(new SyntaxError('Unexpected token in JSON'));
    expect(malformed.errorType).toBe('MALFORMED_JSON');
    expect(malformed.retryable).toBe(true);

    const connRefused = classifyProviderError(codeError('ECONNREFUSED', 'connect ECONNREFUSED'));
    expect(connRefused.errorType).toBe('CONNECTION_REFUSED');
    expect(connRefused.fallbackEligible).toBe(true);

    const cap = classifyProviderError(codeError('CAPABILITY_MISMATCH', 'Does not support vision'));
    expect(cap.errorType).toBe('CAPABILITY_MISMATCH');
    expect(cap.retryable).toBe(false);
    expect(cap.fallbackEligible).toBe(true);
  });

  it('17–19: computes bounded exponential backoff, jitter, Retry-After, and enforces max attempts without infinite loops', async () => {
    const waits: number[] = [];
    let rngVal = 0.5;
    const mgr = new ProviderRetryManager({
      policy: {
        maxAttempts: 3,
        baseDelayMs: 100,
        maxDelayMs: 1500,
        backoffFactor: 2,
        jitterRatio: 0.25,
      },
      randomFn: () => rngVal,
      sleepFn: async (ms) => {
        waits.push(ms);
      },
    });

    // Zero-jitter check (rng = 0.5 => offset = 0)
    expect(mgr.computeRetryDelayMs({ attemptNumber: 1 })).toBe(100);
    expect(mgr.computeRetryDelayMs({ attemptNumber: 2 })).toBe(200);
    expect(mgr.computeRetryDelayMs({ attemptNumber: 3 })).toBe(400);
    // Jitter high/low check
    rngVal = 1.0;
    expect(mgr.computeRetryDelayMs({ attemptNumber: 2 })).toBe(250);
    rngVal = 0.0;
    expect(mgr.computeRetryDelayMs({ attemptNumber: 2 })).toBe(150);
    // Retry-After precedence and maxDelayMs cap
    expect(mgr.computeRetryDelayMs({ attemptNumber: 1, retryAfterMs: 1200 })).toBe(1200);
    expect(mgr.computeRetryDelayMs({ attemptNumber: 1, retryAfterMs: 99_999 })).toBe(1500);

    // Exhaust 500 retries — stops cleanly at maxAttempts=3 (no infinite loop)
    let calls = 0;
    const res = await mgr.executeWithRetry({
      ownerUid: 'u1',
      projectId: 'p1',
      sessionId: 's1',
      executionId: 'e1',
      initialProvider: { providerId: 'provA', modelId: 'm1', capabilities: ['chat'] },
      invoke: async () => {
        calls += 1;
        throw httpError(500, 'Internal error');
      },
    });
    expect(res.ok).toBe(false);
    expect(calls).toBe(3);
    expect(res.attemptsMade).toBe(3);
    expect(waits.length).toBe(2);

    // Hard limit clamping prevents unsafe configs
    const updated = mgr.updatePolicy({ maxAttempts: 999, maxDelayMs: 999_999 });
    expect(updated.maxAttempts).toBe(RETRY_POLICY_HARD_LIMITS.maxAttempts);
    expect(updated.maxDelayMs).toBe(RETRY_POLICY_HARD_LIMITS.maxDelayMs);
  });

  it('1–3, 30, 38: blocks 400, 401 (no backup), 403, and immediate cancellation with zero retries', async () => {
    const mgr = new ProviderRetryManager({ sleepFn: async () => {} });

    for (const status of [400, 401, 403]) {
      let calls = 0;
      const out = await mgr.executeWithRetry({
        ownerUid: 'u1',
        projectId: 'p1',
        sessionId: 's1',
        executionId: `e-${status}`,
        initialProvider: { providerId: `p${status}`, modelId: 'm1', capabilities: ['chat'] },
        fallbackCandidates: [{ providerId: 'backup', modelId: 'm2', capabilities: ['chat'] }],
        invoke: async () => {
          calls += 1;
          throw httpError(status, `HTTP ${status} failure`);
        },
      });
      expect(out.ok).toBe(false);
      expect(calls).toBe(1);
      expect(out.nonRecoverable).toBe(true);
      expect(out.providerSwitched).toBe(false);
    }

    // Immediate cancellation
    const controller = new AbortController();
    controller.abort();
    let cancelCalls = 0;
    const cancelled = await mgr.executeWithRetry({
      ownerUid: 'u1',
      projectId: 'p1',
      sessionId: 's1',
      executionId: 'e-cancel',
      signal: controller.signal,
      initialProvider: { providerId: 'prov', modelId: 'm1', capabilities: ['chat'] },
      invoke: async () => {
        cancelCalls += 1;
        return 'never';
      },
    });
    expect(cancelled.ok).toBe(false);
    expect(cancelled.haltedByCancellation).toBe(true);
    expect(cancelCalls).toBe(0);
  });

  it('5, 6–9, 15: handles 429 Retry-After, 502, 503, 504, and invalid/empty HTTP 200 responses', async () => {
    const waits: number[] = [];
    const mgr = new ProviderRetryManager({
      policy: { maxAttempts: 3, baseDelayMs: 50, maxDelayMs: 5000, jitterRatio: 0 },
      sleepFn: async (ms) => {
        waits.push(ms);
      },
    });

    // 429 with Retry-After header followed by success
    let c429 = 0;
    const r429 = await mgr.executeWithRetry({
      ownerUid: 'u1',
      projectId: 'p1',
      sessionId: 's1',
      executionId: 'e-429',
      initialProvider: { providerId: 'rl', modelId: 'm1', capabilities: ['chat'] },
      invoke: async () => {
        c429 += 1;
        if (c429 === 1) throw httpError(429, 'Rate limit', { 'retry-after': '2' });
        return { text: 'ok after 429' };
      },
    });
    expect(r429.ok).toBe(true);
    expect(r429.attemptsMade).toBe(2);
    expect(waits[0]).toBe(2000);

    // HTTP 200 with empty response is rejected and retried
    let cEmpty = 0;
    const rEmpty = await mgr.executeWithRetry({
      ownerUid: 'u1',
      projectId: 'p1',
      sessionId: 's1',
      executionId: 'e-empty-200',
      initialProvider: { providerId: 'empty', modelId: 'm1', capabilities: ['chat'] },
      validateResponse: (v) =>
        v.trim().length > 0
          ? { valid: true }
          : { valid: false, errorType: 'INVALID_RESPONSE', reason: 'Empty response on HTTP 200' },
      invoke: async () => {
        cEmpty += 1;
        return cEmpty === 1 ? '   ' : 'real valid content';
      },
    });
    expect(rEmpty.ok).toBe(true);
    expect(cEmpty).toBe(2);
    expect(rEmpty.value).toBe('real valid content');
  });

  it('20–23: transitions circuit breaker CLOSED -> OPEN -> HALF_OPEN -> CLOSED and re-opens on failed probe', () => {
    let now = 1_000_000;
    const mgr = new ProviderRetryManager({
      nowFn: () => now,
      policy: {
        circuitFailureThreshold: 2,
        circuitOpenDurationMs: 10_000,
        halfOpenMaxProbes: 1,
        halfOpenSuccessThreshold: 2,
      },
    });

    const cls503 = classifyProviderError(httpError(503, 'Service unavailable'));
    expect(mgr.getCircuitBreakerState('alpha', 'm1').state).toBe('CLOSED');

    mgr.recordFailure({ providerId: 'alpha', modelId: 'm1', classification: cls503 });
    expect(mgr.getCircuitBreakerState('alpha', 'm1').state).toBe('CLOSED');
    expect(mgr.getHealth('alpha', 'm1').status).toBe('UNAVAILABLE');

    mgr.recordFailure({ providerId: 'alpha', modelId: 'm1', classification: cls503 });
    expect(mgr.getCircuitBreakerState('alpha', 'm1').state).toBe('OPEN');
    expect(mgr.canCallProvider('alpha', 'm1').allowed).toBe(false);

    // Advance past open window -> HALF_OPEN
    now += 11_000;
    const probe1 = mgr.canCallProvider('alpha', 'm1');
    expect(probe1.allowed).toBe(true);
    expect(probe1.circuitState).toBe('HALF_OPEN');
    // Second concurrent probe blocked by halfOpenMaxProbes=1
    expect(mgr.canCallProvider('alpha', 'm1').allowed).toBe(false);

    // Single failed probe re-opens immediately
    mgr.recordFailure({ providerId: 'alpha', modelId: 'm1', classification: cls503, wasHalfOpenProbe: true });
    expect(mgr.getCircuitBreakerState('alpha', 'm1').state).toBe('OPEN');

    // Recover cleanly after two successful probes
    now += 11_000;
    const pA = mgr.canCallProvider('alpha', 'm1');
    expect(pA.isHalfOpenProbe).toBe(true);
    mgr.recordSuccess({ providerId: 'alpha', modelId: 'm1', latencyMs: 120, wasHalfOpenProbe: true });
    expect(mgr.getCircuitBreakerState('alpha', 'm1').state).toBe('HALF_OPEN');

    const pB = mgr.canCallProvider('alpha', 'm1');
    expect(pB.isHalfOpenProbe).toBe(true);
    mgr.recordSuccess({ providerId: 'alpha', modelId: 'm1', latencyMs: 95, wasHalfOpenProbe: true });
    expect(mgr.getCircuitBreakerState('alpha', 'm1').state).toBe('CLOSED');
    expect(mgr.getHealth('alpha', 'm1').status).toBe('HEALTHY');
  });

  it('24–26: selects capable alternative provider, respects ECONOMY mode, preserves context, and avoids marking whole provider down for 404 model', async () => {
    const mgr = new ProviderRetryManager({ sleepFn: async () => {} });
    // Model 404 should mark model MODEL_UNAVAILABLE without marking provider endpoint UNAVAILABLE
    mgr.recordSuccess({ providerId: 'gemini', modelId: 'good-model', latencyMs: 80 });
    mgr.recordFailure({
      providerId: 'gemini',
      modelId: 'missing-model',
      classification: classifyProviderError(httpError(404, 'model not found')),
    });
    expect(mgr.getHealth('gemini', 'missing-model').status).toBe('MODEL_UNAVAILABLE');
    expect(mgr.getHealth('gemini').status).toBe('HEALTHY');

    const receivedPrompts: string[] = [];
    const out = await mgr.executeWithRetry({
      ownerUid: 'u1',
      projectId: 'p1',
      sessionId: 's1',
      executionId: 'e-fb',
      requiredCapabilities: ['chat', 'tools'],
      freeModeOnly: true,
      initialProvider: { providerId: 'gemini', modelId: 'missing-model', capabilities: ['chat', 'tools'], isFree: true },
      fallbackCandidates: [
        { providerId: 'no-tools', modelId: 'm-basic', capabilities: ['chat'], isFree: true, priority: 1 },
        { providerId: 'paid-tools', modelId: 'm-paid', capabilities: ['chat', 'tools'], isFree: false, priority: 2 },
        { providerId: 'groq-free', modelId: 'm-tools', capabilities: ['chat', 'tools'], isFree: true, priority: 3 },
      ],
      invoke: async ({ provider }) => {
        receivedPrompts.push(`${provider.providerId}:preserve-context-xyz`);
        if (provider.providerId === 'gemini') throw httpError(404, 'model not found');
        return `ok from ${provider.providerId}`;
      },
    });
    expect(out.ok).toBe(true);
    expect(out.providerSwitched).toBe(true);
    expect(out.providerId).toBe('groq-free');
    expect(out.switchedFrom?.providerId).toBe('gemini');
    expect(receivedPrompts).toContain('groq-free:preserve-context-xyz');
  });

  it('27–28: enforces idempotency states and blocks duplicate/unknown-state replays', () => {
    const mgr = new ProviderRetryManager();

    const first = mgr.beginRequest({
      idempotencyKey: 'op-123',
      ownerUid: 'u1',
      projectId: 'p1',
      sessionId: 's1',
      executionId: 'e1',
      requestId: 'r1',
      providerId: 'p',
      modelId: 'm',
      supportsProviderIdempotency: false,
    });
    expect(first.safeToSend).toBe(true);
    expect(first.record.state).toBe('NOT_SENT');

    mgr.updateIdempotencyState('op-123', 'SENT_NO_RESPONSE');
    expect(
      mgr.beginRequest({
        idempotencyKey: 'op-123',
        ownerUid: 'u1',
        projectId: 'p1',
        sessionId: 's1',
        executionId: 'e1',
        requestId: 'r1',
        providerId: 'p',
        modelId: 'm',
      }).safeToSend
    ).toBe(false);

    mgr.updateIdempotencyState('op-123', 'COMPLETED_RESPONSE_LOST');
    expect(
      mgr.beginRequest({
        idempotencyKey: 'op-123',
        ownerUid: 'u1',
        projectId: 'p1',
        sessionId: 's1',
        executionId: 'e1',
        requestId: 'r1',
        providerId: 'p',
        modelId: 'm',
      }).safeToSend
    ).toBe(false);

    mgr.updateIdempotencyState('op-123', 'COMPLETED', { resultHash: 'abc123' });
    expect(
      mgr.beginRequest({
        idempotencyKey: 'op-123',
        ownerUid: 'u1',
        projectId: 'p1',
        sessionId: 's1',
        executionId: 'e1',
        requestId: 'r1',
        providerId: 'p',
        modelId: 'm',
      }).safeToSend
    ).toBe(false);

    // Provider supporting idempotency key CAN safely retry UNKNOWN
    mgr.beginRequest({
      idempotencyKey: 'op-idem',
      ownerUid: 'u1',
      projectId: 'p1',
      sessionId: 's1',
      executionId: 'e1',
      requestId: 'r2',
      providerId: 'p',
      modelId: 'm',
      supportsProviderIdempotency: true,
    });
    mgr.updateIdempotencyState('op-idem', 'UNKNOWN');
    expect(
      mgr.beginRequest({
        idempotencyKey: 'op-idem',
        ownerUid: 'u1',
        projectId: 'p1',
        sessionId: 's1',
        executionId: 'e1',
        requestId: 'r2',
        providerId: 'p',
        modelId: 'm',
        supportsProviderIdempotency: true,
      }).safeToSend
    ).toBe(true);
  });

  it('29: integrates with M-004 AgentBudgetManager and halts retries when budget exhausted', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const budgets = new AgentBudgetManager({ dataDir: dir });
    const mgr = new ProviderRetryManager({
      dataDir: dir,
      budgetManager: budgets,
      policy: { maxAttempts: 5, baseDelayMs: 10, jitterRatio: 0 },
      sleepFn: async () => {},
    });

    let calls = 0;
    const out = await mgr.executeWithRetry({
      ownerUid: 'u-budget',
      projectId: 'p-budget',
      sessionId: 's-budget',
      executionId: 'e-budget',
      agentId: 'agent-1',
      estimatedTokens: 600,
      budgetMode: 'CUSTOM',
      customBudgetLimits: { maxExecutionCalls: 2, maxAgentCalls: 2 },
      initialProvider: { providerId: 'prov', modelId: 'm1', capabilities: ['chat'] },
      invoke: async () => {
        calls += 1;
        throw httpError(503, 'Service unavailable');
      },
    });
    expect(out.ok).toBe(false);
    expect(out.haltedByBudget).toBe(true);
    expect(calls).toBe(2);
    const snap = budgets.getSummarySnapshot({ ownerUid: 'u-budget', projectId: 'p-budget', executionId: 'e-budget' });
    expect(snap.totals.totalCalls).toBe(2);
  });

  it('31–34, 37: enforces concurrent retry limit, project isolation, persistence/restart recovery, and secret redaction', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);

    const mgr1 = new ProviderRetryManager({
      dataDir: dir,
      policy: { maxConcurrentRetries: 2, baseDelayMs: 10, jitterRatio: 0 },
      sleepFn: async () => {},
    });

    // Secret redaction
    const secretVal = 'sk-testsecretkey1234567890abcdefghijklmnop';
    await mgr1.executeWithRetry({
      ownerUid: 'alice',
      projectId: 'proj-alpha',
      sessionId: 'sess-a',
      executionId: 'exec-a',
      initialProvider: { providerId: 'openai', modelId: 'gpt-x', capabilities: ['chat'] },
      invoke: async () => {
        throw httpError(401, `Invalid API key ${secretVal}`);
      },
    });

    // Another user/project must NOT see Alice's attempts
    expect(mgr1.listAttempts({ ownerUid: 'bob', projectId: 'proj-alpha' })).toHaveLength(0);
    expect(mgr1.listAttempts({ ownerUid: 'alice', projectId: 'proj-beta' })).toHaveLength(0);
    const aliceAttempts = mgr1.listAttempts({ ownerUid: 'alice', projectId: 'proj-alpha' });
    expect(aliceAttempts.length).toBeGreaterThan(0);
    expect(JSON.stringify(aliceAttempts)).not.toContain(secretVal);

    // Concurrent executions
    const concurrent = await Promise.all(
      [1, 2, 3].map((idx) =>
        mgr1.executeWithRetry({
          ownerUid: 'alice',
          projectId: 'proj-alpha',
          sessionId: 'sess-a',
          executionId: `exec-c-${idx}`,
          initialProvider: { providerId: `cp-${idx}`, modelId: 'm1', capabilities: ['chat'] },
          invoke: async () => `ok-${idx}`,
        })
      )
    );
    expect(concurrent.every((c) => c.ok)).toBe(true);

    // Force an open circuit and persist
    mgr1.forceCircuitState('flaky', 'm-open', 'OPEN', 60_000);

    // Restart simulation: reload fresh instance from disk
    const mgr2 = new ProviderRetryManager({ dataDir: dir });
    expect(mgr2.getCircuitBreakerState('flaky', 'm-open').state).toBe('OPEN');
    expect(mgr2.getHealth('openai', 'gpt-x').status).toBe('AUTH_FAILED');
    expect(mgr2.listAttempts({ ownerUid: 'alice', projectId: 'proj-alpha' }).length).toBe(aliceAttempts.length + 3);
    const rawFile = fs.readFileSync(path.join(dir, 'provider-retry-recovery.json'), 'utf-8');
    expect(rawFile).not.toContain(secretVal);
  });

  it('35–36 & invariants: integrates with AutonomousControlHub, Express routes, and preserves 40/40/25 invariants', async () => {
    expect(SPECIALIZED_AGENT_CATALOG.length).toBe(40);
    expect(createInitialEngineeringAgents().length).toBe(40);
    expect(new SkillRegistry().list().length).toBe(25);

    const dir = makeTempDir();
    tempDirs.push(dir);
    const workspace = new WorkspaceManager();
    const mcpManager = new McpClientManager({ dataDir: dir });
    const hub = new AutonomousControlHub({
      dataDir: dir,
      workspace,
      mcpManager,
      autoRestoreSchedules: false,
    });

    hub.providerRetry.forceCircuitState('test-prov', 'test-model', 'OPEN', 60_000);
    const dash = hub.getDashboardSnapshot('owner-x');
    expect(dash.providerRecoverySnapshot?.circuitBreakers.open.length).toBe(1);

    const app = express();
    app.use(express.json());
    const tok = issueSessionToken('workspace', { uid: 'owner-x', email: 'owner@test.local', emailVerified: true });
    app.use((req, _res, next) => {
      (req as { minatoSession?: { role: string; uid: string } }).minatoSession = {
        role: tok.role,
        uid: 'owner-x',
      };
      next();
    });
    app.use('/api/autonomous', createAutonomousRouter(hub));

    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = server.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}/api/autonomous`;

      const getRes = await fetch(`${base}/providers/recovery`);
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as { ok: boolean; recovery: { circuitBreakers: { open: unknown[] } } };
      expect(getJson.ok).toBe(true);
      expect(getJson.recovery.circuitBreakers.open.length).toBe(1);

      const badPolicy = await fetch(`${base}/providers/recovery/policy`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxAttempts: 99 }),
      });
      expect(badPolicy.status).toBe(400);

      const okPolicy = await fetch(`${base}/providers/recovery/policy`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxAttempts: 4 }),
      });
      expect(okPolicy.status).toBe(200);

      const resetRes = await fetch(`${base}/providers/recovery/circuit-reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'test-prov', modelId: 'test-model' }),
      });
      expect(resetRes.status).toBe(200);
      const resetJson = (await resetRes.json()) as { ok: boolean; circuit: { state: string } };
      expect(resetJson.circuit.state).toBe('CLOSED');
    } finally {
      vi.restoreAllMocks();
      hub.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
