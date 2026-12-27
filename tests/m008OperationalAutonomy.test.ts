import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentBudgetManager } from '../server/autonomous/agentBudgetManager.ts';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import {
  IntelligentProviderManager,
  type ProviderAvailabilityState,
} from '../server/autonomous/intelligentProviderManager.ts';
import { AGENT_SPECIALIZATION_ROUTING } from '../server/autonomous/multiAgentCoordinator.ts';
import { ProviderRetryManager } from '../server/autonomous/providerRetryManager.ts';
import { SPECIALIZED_AGENT_CATALOG } from '../server/engineering/agents/catalog.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { ErrorIntelligenceVault } from '../server/errorIntelligenceVault.ts';
import { ExecutionHistoryStore } from '../server/executionHistory.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { LiveStudioJournalStore } from '../server/liveStudioJournal.ts';
import { LiveStudioSyncCoordinator } from '../server/liveStudioSync.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import { evaluateMidRunAdaptation, selectAutonomousTeam } from '../server/orchestrator/autonomousDirector.ts';
import { ExecutionCertificationBridge } from '../server/orchestrator/executionCertificationBridge.ts';
import { ProjectContinuityMemoryManager } from '../server/orchestrator/projectContinuityMemory.ts';
import { ProviderExecutionBridge } from '../server/providerExecutionBridge.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { SmartModelRouter } from '../server/router.ts';
import { createAutonomousRouter } from '../server/routes/autonomous.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import {
  CSRF_COOKIE_NAME,
  issueSessionToken,
  requireApiSession,
  SESSION_COOKIE_NAME,
} from '../server/security.ts';
import { StudioStore } from '../server/studioStore.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import type {
  AgentProfile,
  AgentToolExecutionLog,
  GlobalAgentExecution,
  ModelCatalogEntry,
} from '../server/types.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const cleanupFns: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn) {
      await fn();
    }
  }
});

function createTempDir(prefix = 'minato-m008-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupFns.push(() => {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return dir;
}

function makeAuthHeaders(uid: string): Record<string, string> {
  const sess = issueSessionToken('workspace', {
    uid,
    email: `${uid}@minato.local`,
    emailVerified: true,
  });
  return {
    'Content-Type': 'application/json',
    'X-Requested-With': 'MinatoStudio',
    'X-Minato-Session': sess.token,
    'X-Minato-CSRF': sess.csrfToken,
    Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(sess.token)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(sess.csrfToken)}`,
  };
}

function httpError(status: number, message: string, headers?: Record<string, string>) {
  const err = new Error(message) as Error & { status?: number; headers?: Record<string, string> };
  err.status = status;
  if (headers) err.headers = headers;
  return err;
}

async function createOrchestratorHarness(options?: {
  askStreamImpl?: ProviderRegistry['askStream'];
}) {
  const dataDir = createTempDir('m008-orch-');
  const prevDataDir = process.env.MINATO_DATA_DIR;
  process.env.MINATO_DATA_DIR = dataDir;
  cleanupFns.push(() => {
    if (prevDataDir === undefined) delete process.env.MINATO_DATA_DIR;
    else process.env.MINATO_DATA_DIR = prevDataDir;
  });

  const workspace = new WorkspaceManager();
  const studioStore = new StudioStore(dataDir);
  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker);
  const uploadStore = new UploadAnalyzerStore();
  const engineering = new MinatoEngineeringCore(dataDir);
  const continuity = new TaskContinuityManager(dataDir);
  const continuityMemory = new ProjectContinuityMemoryManager(dataDir);
  const executionHistory = new ExecutionHistoryStore(dataDir);
  const journal = new LiveStudioJournalStore(dataDir);
  const errorVault = new ErrorIntelligenceVault(dataDir);
  const mcpManager = new McpClientManager(dataDir);
  const syncCoordinator = new LiveStudioSyncCoordinator({
    dataDir,
    workspace,
    journal,
    errorVault,
    previewDebounceMs: 15,
  });

  if (options?.askStreamImpl) {
    providers.askStream = options.askStreamImpl;
  }

  const orchestrator = new GlobalOrchestrator(
    providers,
    studioStore,
    workspace,
    uploadStore,
    tracker,
    undefined,
    {
      continuity,
      engineering,
      executionHistory,
      continuityMemory,
      mcpManager,
    }
  );
  orchestrator.setSyncCoordinator(syncCoordinator);
  workspace.setSyncCoordinator(syncCoordinator);

  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager,
    errorVault,
    messageBus: orchestrator.getMessageBus(),
    toolRegistry: engineering.capabilities,
    skillRegistry: engineering.skills,
    providers,
  });
  orchestrator.setAutonomousControls({
    budgetManager: hub.budgets,
    retryManager: hub.providerRetry,
    providerManager: hub.providerManager,
    skillEngine: hub.skillEngine,
    dispatcher: hub.dispatcher,
    verifier: hub.verifier,
  });

  return {
    dataDir,
    workspace,
    studioStore,
    tracker,
    providers,
    engineering,
    continuity,
    continuityMemory,
    executionHistory,
    hub,
    orchestrator,
  };
}

function makeDeveloperAgent(id: string, providerName: string, modelId: string): AgentProfile {
  return {
    id,
    name: `Dev ${id}`,
    role: 'developer',
    specializedRole: 'frontend_developer',
    domain: 'frontend',
    specialty: 'React, TypeScript y CSS',
    providerName,
    modelId,
    systemInstructions: 'Escribe código limpio.',
    allowedTools: ['workspace_read', 'diff_propose', 'code_diagnostics'],
    canWriteFiles: true,
    color: '#38bdf8',
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

describe('M-008 — Autonomía Operativa y Disponibilidad Inteligente', () => {
  it('1 [REAL_PROVIDER]: Verificación real de disponibilidad distingue REGISTERED/CONFIGURED vs AVAILABLE verificable (Pollinations & socket local Ollama)', async () => {
    const retry = new ProviderRetryManager({ dataDir: createTempDir('m008-t1-') });
    const manager = new IntelligentProviderManager({ retryManager: retry });

    // Registered / configured must NEVER be marked AVAILABLE prior to real probe evidence
    const regPollinations = manager.registerProvider({
      providerId: 'Pollinations',
      isFree: true,
      authRequired: false,
      configured: true,
      baseUrl: 'https://text.pollinations.ai/openai',
      capabilities: ['chat', 'code', 'image_generation'],
      models: [
        {
          id: 'openai',
          providerName: 'Pollinations',
          displayName: 'Pollinations OpenAI',
          capabilities: ['chat', 'code'],
          tier: 'free_keyless',
          freeModeAllowed: true,
          source: 'preset',
        },
      ],
    });
    expect(regPollinations.state).toBe('CONFIGURED');
    expect(regPollinations.verification.verified).toBe(false);

    const regOllama = manager.registerProvider({
      providerId: 'Ollama',
      isLocal: true,
      isFree: true,
      authRequired: false,
      configured: false,
      baseUrl: 'http://127.0.0.1:11434/api/chat',
    });
    expect(regOllama.state).toBe('REGISTERED');

    // Execute real HTTP probe against free public endpoint & local Ollama socket
    const pollinationsResult = await manager.probeProvider({
      providerId: 'Pollinations',
      probeFn: async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        try {
          const resp = await fetch('https://gen.pollinations.ai/v1/models', {
            method: 'GET',
            signal: controller.signal,
          });
          if (resp.ok) {
            return { ok: true, httpStatus: resp.status, detail: `HTTP ${resp.status} live models` };
          }
          return {
            ok: false,
            httpStatus: resp.status,
            error: httpError(resp.status, `Real endpoint returned HTTP ${resp.status}`),
          };
        } catch (err) {
          return { ok: false, error: err };
        } finally {
          clearTimeout(timer);
        }
      },
    });

    const allowedStates: ProviderAvailabilityState[] = [
      'AVAILABLE',
      'AUTH_REQUIRED',
      'QUOTA_EXHAUSTED',
      'RATE_LIMITED',
      'UNAVAILABLE',
    ];
    expect(allowedStates).toContain(pollinationsResult.state);
    expect(pollinationsResult.verification.lastCheckedAt).toBeTruthy();

    // Real probe against localhost Ollama (11434) — honest status whether running or not
    const ollamaResult = await manager.probeProvider({
      providerId: 'Ollama',
      probeFn: async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1500);
        try {
          const resp = await fetch('http://127.0.0.1:11434/api/tags', {
            method: 'GET',
            signal: controller.signal,
          });
          if (resp.ok) {
            return { ok: true, httpStatus: resp.status, detail: 'Local Ollama socket active' };
          }
          return { ok: false, httpStatus: resp.status, error: httpError(resp.status, 'Ollama error') };
        } catch (err) {
          return { ok: false, error: err };
        } finally {
          clearTimeout(timer);
        }
      },
    });
    expect(['AVAILABLE', 'UNAVAILABLE']).toContain(ollamaResult.state);
    if (ollamaResult.state === 'AVAILABLE') {
      expect(ollamaResult.verification.verified).toBe(true);
    } else {
      expect(ollamaResult.verification.verified).toBe(false);
    }
  });

  it('2 [SIMULATED_PROVIDER]: Cambio automático por HTTP 429 respetando Retry-After/cooldown y conservando identidad', async () => {
    const dataDir = createTempDir('m008-t2-');
    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);
    const budgets = new AgentBudgetManager({ dataDir });
    const retryManager = new ProviderRetryManager({
      dataDir,
      budgetManager: budgets,
      policy: { baseDelayMs: 5, maxDelayMs: 30, maxAttempts: 2, circuitFailureThreshold: 5 },
    });
    const providerManager = new IntelligentProviderManager({ retryManager });

    providers.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_test_groq_key_123456',
      enabled: true,
      priority: 1,
    }, 'user-t2');
    providers.upsert('OpenRouter', {
      type: 'openai_compatible',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'openrouter/free',
      key: 'sk-or-v1-test_openrouter_key_123456',
      enabled: true,
      priority: 2,
    }, 'user-t2');
    // Disable keyless Pollinations in this unit test so fallback deterministically targets OpenRouter
    providers.upsert('Pollinations', {
      type: 'openai_compatible',
      url: 'https://gen.pollinations.ai/v1/chat/completions',
      model: 'openai',
      key: '',
      enabled: false,
      priority: 99,
    }, 'user-t2');

    providerManager.syncFromRegistry(providers, 'user-t2', tracker);
    await providerManager.probeProvider({
      ownerUid: 'user-t2',
      providerId: 'Groq',
      probeFn: async () => ({ ok: true }),
    });
    await providerManager.probeProvider({
      ownerUid: 'user-t2',
      providerId: 'OpenRouter',
      probeFn: async () => ({ ok: true }),
    });

    let groqCalls = 0;
    let routerCalls = 0;
    providers.ask = async (_messages, preferred, _signal, opts) => {
      if (preferred === 'Groq') {
        groqCalls += 1;
        throw httpError(429, 'Rate limit exceeded for Groq', { 'retry-after': '8' });
      }
      routerCalls += 1;
      return {
        provider: preferred,
        model: opts?.modelOverride || 'openrouter/free',
        response: 'Respuesta completada tras failover 429',
        usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60, source: 'provider_reported' },
      };
    };

    const bridge = new ProviderExecutionBridge(providers, {
      budgetManager: budgets,
      retryManager,
      providerManager,
    });

    const out = await bridge.askManaged(
      [{ role: 'user', content: 'Implementar controlador API' }],
      'Groq',
      {
        freeModeOnly: true,
        allowProviderFallback: true,
        candidateOrder: [
          { providerName: 'Groq', modelId: 'openai/gpt-oss-120b' },
          { providerName: 'OpenRouter', modelId: 'openrouter/free' },
        ],
        scope: {
          ownerUid: 'user-t2',
          projectId: 'proj-429',
          sessionId: 'sess-429',
          runId: 'run-429',
          executionId: 'exec-429',
          agentId: 'agent-dev',
          agentName: 'Dev',
          taskType: 'backend',
          role: 'developer',
        },
      }
    );

    expect(out.provider).toBe('OpenRouter');
    expect(out.managedMeta?.providerSwitched).toBe(true);
    expect(groqCalls).toBeGreaterThanOrEqual(1);
    expect(routerCalls).toBe(1);

    const groqEntry = providerManager.getProviderEntry('Groq', 'user-t2');
    expect(groqEntry?.state).toBe('RATE_LIMITED');
    expect(groqEntry?.cooldownUntil).toBeTruthy();

    const snap = providerManager.getObservabilitySnapshot('user-t2', { projectId: 'proj-429' });
    expect(snap.recentSwitches.length).toBeGreaterThanOrEqual(1);
    expect(snap.recentSwitches[0].fromProvider).toBe('Groq');
    expect(snap.recentSwitches[0].toProvider).toBe('OpenRouter');
    expect(snap.recentSwitches[0].projectId).toBe('proj-429');
    expect(snap.recentSwitches[0].runId).toBe('run-429');
    expect(snap.recentSwitches[0].executionId).toBe('exec-429');
  });

  it('3 [SIMULATED_PROVIDER]: Cambio automático por HTTP 401/402/403 sin reintentar claves inválidas ni loop infinito', async () => {
    for (const statusCode of [401, 402, 403] as const) {
      const dataDir = createTempDir(`m008-t3-${statusCode}-`);
      const tracker = new UsageTracker(dataDir);
      const providers = new ProviderRegistry(tracker);
      const budgets = new AgentBudgetManager({ dataDir });
      const retryManager = new ProviderRetryManager({
        dataDir,
        budgetManager: budgets,
        policy: { baseDelayMs: 5, maxDelayMs: 20 },
      });
      const providerManager = new IntelligentProviderManager({ retryManager });

      providers.upsert('PrimaryBad', {
        type: 'openai_compatible',
        url: 'https://api.example.com/v1/chat/completions',
        model: 'bad-model',
        key: 'sk-invalid-primary-secret-1234',
        enabled: true,
        priority: 1,
      }, 'u-auth');
      providers.upsert('HealthyBackup', {
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1/chat/completions',
        model: 'openai/gpt-oss-120b',
        key: 'gsk_healthy_backup_secret_5678',
        enabled: true,
        priority: 2,
      }, 'u-auth');
      providers.upsert('Pollinations', {
        type: 'openai_compatible',
        url: 'https://gen.pollinations.ai/v1/chat/completions',
        model: 'openai',
        key: '',
        enabled: false,
        priority: 99,
      }, 'u-auth');

      let badCalls = 0;
      providers.ask = async (_msgs, preferred, _sig, opts) => {
        if (preferred === 'PrimaryBad') {
          badCalls += 1;
          throw httpError(
            statusCode,
            statusCode === 401
              ? 'Unauthorized invalid api key sk-invalid-primary-secret-1234'
              : statusCode === 402
                ? 'Payment Required / quota exhausted'
                : 'Forbidden permission denied'
          );
        }
        return {
          provider: preferred,
          model: opts?.modelOverride || 'openai/gpt-oss-120b',
          response: `OK fallback from ${statusCode}`,
        };
      };

      providerManager.syncFromRegistry(providers, 'u-auth', tracker);

      const bridge = new ProviderExecutionBridge(providers, {
        budgetManager: budgets,
        retryManager,
        providerManager,
      });

      const res = await bridge.askManaged([{ role: 'user', content: 'Genera servicio TS' }], 'PrimaryBad', {
        freeModeOnly: true,
        allowProviderFallback: true,
        candidateOrder: [
          { providerName: 'PrimaryBad', modelId: 'bad-model' },
          { providerName: 'HealthyBackup', modelId: 'openai/gpt-oss-120b' },
        ],
        scope: {
          ownerUid: 'u-auth',
          projectId: `p-${statusCode}`,
          sessionId: `s-${statusCode}`,
          runId: `r-${statusCode}`,
          executionId: `e-${statusCode}`,
          agentId: 'dev',
          agentName: 'Dev',
          taskType: 'backend',
        },
      });

      expect(res.provider).toBe('HealthyBackup');
      expect(badCalls).toBe(1); // NEVER repeated invalid key on PrimaryBad
      const badEntry = providerManager.getProviderEntry('PrimaryBad', 'u-auth');
      expect(badEntry?.state).toBe(statusCode === 402 ? 'QUOTA_EXHAUSTED' : 'AUTH_REQUIRED');
      // Secrets must never leak in recentErrors or switches
      const errMsg = badEntry?.recentErrors[0]?.message || '';
      expect(errMsg).not.toContain('sk-invalid-primary-secret-1234');
    }
  });

  it('4 [SIMULATED_PROVIDER]: Respuesta determinista ante HTTP 400 sin reintentos ciegos y conservando error original', async () => {
    const dataDir = createTempDir('m008-t4-');
    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);
    const budgets = new AgentBudgetManager({ dataDir });
    const retryManager = new ProviderRetryManager({ dataDir, budgetManager: budgets });
    const providerManager = new IntelligentProviderManager({ retryManager });

    providers.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_valid_key_123456',
      enabled: true,
      priority: 1,
    });
    providers.upsert('Backup', {
      type: 'openai_compatible',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'openrouter/free',
      key: 'sk-or-v1-backup_key_123456',
      enabled: true,
      priority: 2,
    });

    let calls = 0;
    providers.ask = async () => {
      calls += 1;
      throw httpError(400, 'Bad Request: invalid schema parameter temperature=99');
    };

    const bridge = new ProviderExecutionBridge(providers, {
      budgetManager: budgets,
      retryManager,
      providerManager,
    });

    await expect(
      bridge.askManaged([{ role: 'user', content: 'test' }], 'Groq', {
        freeModeOnly: true,
        allowProviderFallback: true,
        candidateOrder: [
          { providerName: 'Groq', modelId: 'openai/gpt-oss-120b' },
          { providerName: 'Backup', modelId: 'openrouter/free' },
        ],
        scope: {
          ownerUid: 'u-400',
          projectId: 'p-400',
          sessionId: 's-400',
          runId: 'r-400',
          executionId: 'e-400',
          agentId: 'dev',
          agentName: 'Dev',
          taskType: 'code',
        },
      })
    ).rejects.toThrow(/invalid schema parameter/i);

    expect(calls).toBe(1); // Zero blind retries or blind provider replay on HTTP 400
    const groqCb = retryManager.getCircuitBreakerState('Groq', 'openai/gpt-oss-120b');
    expect(groqCb.state).toBe('CLOSED');
  });

  it('5 [SIMULATED_PROVIDER]: Interrupción mid-task guarda checkpoint interrupted y reanuda sin duplicar trabajo', async () => {
    let providerHealthy = false;
    let callsAttempted = 0;

    const h = await createOrchestratorHarness({
      askStreamImpl: async function* (_messages, preferred, _signal, opts) {
        callsAttempted += 1;
        if (!providerHealthy) {
          throw httpError(503, 'Service Unavailable: provider outage mid-task');
        }
        const content = `Módulo finalizado tras recuperación de proveedor.\n\`\`\`minato-actions\n${JSON.stringify({
          folders: [],
          files: [
            {
              path: 'src/resumed-widget.ts',
              action: 'create',
              content: 'export const widgetReady = true;\n',
              reason: 'Archivo pendiente completado al reanudar',
            },
          ],
        })}\n\`\`\``;
        yield { event: 'start', provider: preferred, model: opts?.modelOverride || 'openai/gpt-oss-120b' };
        yield { event: 'chunk', provider: preferred, model: opts?.modelOverride || 'openai/gpt-oss-120b', delta: content };
        yield {
          event: 'done',
          provider: preferred,
          model: opts?.modelOverride || 'openai/gpt-oss-120b',
          response: content,
          usage: { inputTokens: 80, outputTokens: 60, totalTokens: 140, source: 'provider_reported' },
        };
      },
    });

    const ownerUid = 'user-m008-5';
    const proj = h.workspace.createStructuredProject(
      {
        name: 'ContinuityApp',
        initialFiles: [
          { path: 'tsconfig.json', content: JSON.stringify({ compilerOptions: { target: 'ES2020', module: 'ESNext', strict: true, noEmit: true }, include: ['src/**/*.ts'] }, null, 2) },
          { path: 'src/already-built.ts', content: 'export const existing = 1;\n' },
        ],
      },
      ownerUid
    );

    h.providers.upsert(
      'Groq',
      {
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1/chat/completions',
        model: 'openai/gpt-oss-120b',
        key: 'gsk_key_continuity_test_1234',
        enabled: true,
        priority: 1,
      },
      ownerUid
    );

    const session = h.studioStore.upsertGlobalSession({
      id: 'sess-cont-5',
      title: 'Continuity Test',
      projectId: proj.id,
      projectPath: proj.path,
      ownerUid,
      runs: [],
    });

    const devAgent = makeDeveloperAgent('agent-dev-5', 'Groq', 'openai/gpt-oss-120b');
    h.studioStore.upsertAgent(devAgent, ownerUid);
    const eventsRun1: GlobalChatEvent[] = [];
    for await (const ev of h.orchestrator.runStream({
      sessionId: session.id,
      instruction: 'Crear componente src/resumed-widget.ts para continuar el módulo',
      mode: 'agent_team',
      coordinationMode: 'manual',
      agentIds: [devAgent.id],
      allowWorkspaceWrite: true,
      maxRounds: 1,
      freeModeOnly: true,
      orchestratorProvider: 'Groq',
      projectId: proj.id,
      projectPath: proj.path,
      ownerUid,
      alreadyCompletedFiles: ['src/already-built.ts'],
    })) {
      eventsRun1.push(ev);
    }

    const interruptedEv = eventsRun1.find((e) => e.event === 'task_interrupted');
    const runDone1 = eventsRun1.find((e) => e.event === 'run_done');
    expect(interruptedEv).toBeTruthy();
    expect(runDone1?.event === 'run_done' && runDone1.run.status).not.toBe('completed');
    expect(callsAttempted).toBeGreaterThanOrEqual(1);

    const origRunId = runDone1?.event === 'run_done' ? runDone1.run.id : '';
    const cp = h.continuity.getCheckpointByRunId(origRunId, { ownerUid, projectId: proj.id });
    expect(cp).toBeTruthy();
    expect(cp?.status).toBe('interrupted');
    expect(cp?.completedFiles).toContain('src/already-built.ts');
    expect(cp?.interruptionReason).toBeTruthy();

    // Now restore healthy provider and resume from checkpoint
    providerHealthy = true;
    await h.hub.providerManager.probeProvider({
      ownerUid,
      providerId: 'Groq',
      probeFn: async () => ({ ok: true }),
    });

    const eventsResume: GlobalChatEvent[] = [];
    for await (const ev of h.orchestrator.resumeFromCheckpoint(origRunId, {
      ownerUid,
      projectId: proj.id,
      projectPath: proj.path,
      forceManualResume: true,
    })) {
      eventsResume.push(ev);
    }

    const resumeDone = eventsResume.find((e) => e.event === 'run_done');
    expect(resumeDone?.event === 'run_done' && resumeDone.run.status).toBe('completed');
    expect(fs.existsSync(path.join(proj.path, 'src/already-built.ts'))).toBe(true);
    expect(fs.existsSync(path.join(proj.path, 'src/resumed-widget.ts'))).toBe(true);
    const updatedCp = h.continuity.getCheckpointByRunId(origRunId, { ownerUid, projectId: proj.id });
    expect(updatedCp?.status).toBe('completed');
  });

  it('6 [SIMULATED_PROVIDER]: Ningún proveedor disponible evita marcar completado y guarda requisitos exactos faltantes', async () => {
    const h = await createOrchestratorHarness({
      askStreamImpl: async function* () {
        throw httpError(503, 'All providers unavailable');
      },
    });
    const ownerUid = 'user-m008-6';
    const proj = h.workspace.createStructuredProject({ name: 'NoProviderApp' }, ownerUid);
    h.providers.upsert(
      'Groq',
      {
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1/chat/completions',
        model: 'openai/gpt-oss-120b',
        key: 'gsk_dead_key_test_1234',
        enabled: true,
        priority: 1,
      },
      ownerUid
    );
    h.hub.providerManager.syncFromRegistry(h.providers, ownerUid, h.tracker);
    h.hub.providerManager.recordExecutionFailure({
      ownerUid,
      providerId: 'Groq',
      modelId: 'openai/gpt-oss-120b',
      error: httpError(401, 'Invalid key'),
      httpStatus: 401,
    });

    const devAgent = makeDeveloperAgent('agent-dev-6', 'Groq', 'openai/gpt-oss-120b');
    h.studioStore.upsertAgent(devAgent, ownerUid);
    const router = new SmartModelRouter(h.providers, h.tracker, {
      providerManager: h.hub.providerManager,
      budgetManager: h.hub.budgets,
    });
    const strictRank = router.rankCandidatesForTask({
      candidates: h.providers.listModelCatalog(true, ownerUid),
      role: 'developer',
      requiredCapabilities: ['code', 'chat'],
      estimatedContextChars: 4000,
      freeModeOnly: true,
      ownerUid,
      strictAvailabilityOnly: true,
    });
    expect(strictRank.length).toBe(0);

    const session = h.studioStore.upsertGlobalSession({
      id: 'sess-noprov-6',
      title: 'No Provider Test',
      projectId: proj.id,
      projectPath: proj.path,
      ownerUid,
      runs: [],
    });

    const events: GlobalChatEvent[] = [];
    for await (const ev of h.orchestrator.runStream({
      sessionId: session.id,
      instruction: 'Construir módulo de autenticación seguro en Node.js',
      mode: 'agent_team',
      coordinationMode: 'manual',
      agentIds: [devAgent.id],
      allowWorkspaceWrite: true,
      maxRounds: 1,
      freeModeOnly: true,
      orchestratorProvider: 'Groq',
      projectId: proj.id,
      projectPath: proj.path,
      ownerUid,
    })) {
      events.push(ev);
    }

    const interrupted = events.find((e) => e.event === 'task_interrupted');
    const runDone = events.find((e) => e.event === 'run_done');
    expect(interrupted).toBeTruthy();
    expect(runDone?.event === 'run_done' && runDone.run.status).not.toBe('completed');
    if (interrupted?.event === 'task_interrupted') {
      expect(interrupted.missingCapabilities.length).toBeGreaterThan(0);
      expect(interrupted.unavailableProviders).toContain('Groq');
    }
  });

  it('7 [SIMULATED_PROVIDER]: Fallo de servicio auxiliar (image_gen HTTP 402) no bloquea ni falla builds HTML/TS válidos', async () => {
    const h = await createOrchestratorHarness();
    const ownerUid = 'user-m008-7';
    const proj = h.workspace.createStructuredProject({ name: 'HeroLanding' }, ownerUid);
    h.providers.upsert(
      'Pollinations',
      {
        type: 'openai_compatible',
        url: 'https://gen.pollinations.ai/v1/chat/completions',
        model: 'openai',
        key: '',
        enabled: true,
        priority: 1,
      },
      ownerUid
    );

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('Payment required for image model', { status: 402 })) as typeof fetch;
    cleanupFns.push(() => {
      globalThis.fetch = origFetch;
    });

    const designer: AgentProfile = {
      id: 'agent-designer-7',
      name: 'Designer UI',
      role: 'designer',
      specializedRole: 'ui_ux_designer',
      domain: 'frontend',
      specialty: 'HTML, CSS, Tailwind y UI',
      providerName: 'Pollinations',
      modelId: 'openai',
      systemInstructions: 'Diseña interfaces limpias.',
      allowedTools: ['workspace_read', 'diff_propose', 'image_gen'],
      canWriteFiles: true,
      color: '#f472b6',
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    // (a) Plain frontend build mentioning hero/portada/logo: image_gen degrades non-blockingly
    const result = await (
      h.orchestrator as unknown as {
        runDesignerToolchain: (
          instruction: string,
          projectPath: string,
          agent: AgentProfile,
          freeModeOnly: boolean,
          allowPaid: boolean,
          cache: undefined,
          ownerUid: string
        ) => Promise<{ contextReport: string; logs: AgentToolExecutionLog[]; assetUrls: string[] }>;
      }
    ).runDesignerToolchain(
      'Crear página web HTML + CSS con sección hero y banner moderno sin imágenes obligatorias',
      proj.path,
      designer,
      true,
      false,
      undefined,
      ownerUid
    );

    const imgLog = result.logs.find((l) => l.tool === 'image_gen');
    expect(imgLog).toBeTruthy();
    expect(imgLog?.status).toBe('ok');
    expect(imgLog?.auxiliary).toBe(true);
    expect(imgLog?.nonBlocking).toBe(true);
    expect(imgLog?.degraded).toBe(true);

    // Mid-run adaptation must NOT trigger agent-build-fixer over degraded auxiliary image_gen
    const execRecord: GlobalAgentExecution = {
      agentId: designer.id,
      agentName: designer.name,
      role: designer.role,
      specialty: designer.specialty,
      providerName: 'Pollinations',
      modelId: 'openai',
      status: 'completed',
      task: 'Diseñar landing HTML',
      round: 1,
      progress: 100,
      output: 'Landing HTML lista',
      touchedFiles: ['index.html'],
      toolLogs: result.logs,
    };
    const allCatalogAgents: AgentProfile[] = [
      designer,
      ...SPECIALIZED_AGENT_CATALOG.map((c) => ({
        ...makeDeveloperAgent(c.id, 'Pollinations', 'openai'),
        name: c.name,
        specializedRole: c.specializedRole,
        domain: c.domain,
      })),
    ];
    const adaptation = evaluateMidRunAdaptation({
      allAgents: allCatalogAgents,
      activeAgentIds: new Set([designer.id]),
      completedExecutions: [execRecord],
      pendingAgents: [],
      liveNotes: [],
      roundNumber: 1,
      currentWaveIndex: 0,
      hadAuditorErrors: false,
      contradictions: [],
      allowWorkspaceWrite: true,
    });
    expect(adaptation.recruit.some((a) => a.agent.id === 'agent-build-fixer')).toBe(false);

    // Certification must pass cleanly with zero failedTools
    fs.writeFileSync(path.join(proj.path, 'index.html'), '<!doctype html><html><body><h1>Hero</h1></body></html>', 'utf-8');
    const cert = h.orchestrator.getAutonomousControls().certificationBridge.certifyRun({
      ownerUid,
      sessionId: 'sess-cert-7',
      runId: 'run-cert-7',
      executionId: 'exec-cert-7',
      projectId: proj.id,
      projectPath: proj.path,
      instruction: 'Diseñar landing HTML',
      allowWorkspaceWrite: true,
      executions: [execRecord],
      touchedFiles: ['index.html'],
      validationSummary: {
        executed: true,
        ok: true,
        command: 'static',
        errorsCount: 0,
        diagnosticsCount: 0,
        filesChecked: ['index.html'],
        durationMs: 5,
        summary: 'HTML válido sin errores',
      },
      durationMs: 120,
    });
    expect(cert.recommendedRunStatus).toBe('completed');
    expect(cert.certification.tools.failed).toEqual([]);

    // (b) Explicit mandatory image generation prompt DOES surface image_gen error
    const mandatoryRes = await (
      h.orchestrator as unknown as {
        runDesignerToolchain: (
          instruction: string,
          projectPath: string,
          agent: AgentProfile,
          freeModeOnly: boolean,
          allowPaid: boolean,
          cache: undefined,
          ownerUid: string
        ) => Promise<{ contextReport: string; logs: AgentToolExecutionLog[]; assetUrls: string[] }>;
      }
    ).runDesignerToolchain(
      'Genera una imagen ilustración PNG exclusiva',
      proj.path,
      designer,
      true,
      false,
      undefined,
      ownerUid
    );
    const mandatoryLog = mandatoryRes.logs.find((l) => l.tool === 'image_gen');
    expect(mandatoryLog?.status).toBe('error');
    expect(mandatoryLog?.nonBlocking).toBe(false);
  });

  it('8 [SIMULATED_PROVIDER]: Router prioriza modelos locales/gratuitos saludables sobre proveedores de pago', async () => {
    const dataDir = createTempDir('m008-t8-');
    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);
    const manager = new IntelligentProviderManager();
    const router = new SmartModelRouter(providers, tracker, { providerManager: manager });

    const candidates: ModelCatalogEntry[] = [
      {
        id: 'gpt-4o',
        providerName: 'OpenAI',
        displayName: 'OpenAI GPT-4o',
        capabilities: ['chat', 'code', 'reasoning'],
        tier: 'paid',
        freeModeAllowed: false,
        contextWindow: 128_000,
        source: 'preset',
      },
      {
        id: 'openai/gpt-oss-120b',
        providerName: 'Groq',
        displayName: 'Groq OSS 120B',
        capabilities: ['chat', 'code', 'reasoning'],
        tier: 'free',
        freeModeAllowed: true,
        contextWindow: 128_000,
        source: 'preset',
      },
      {
        id: 'qwen3:8b',
        providerName: 'Ollama',
        displayName: 'Ollama Qwen3',
        capabilities: ['chat', 'code', 'reasoning'],
        tier: 'free_keyless',
        freeModeAllowed: true,
        contextWindow: 64_000,
        source: 'preset',
      },
    ];

    providers.upsert('OpenAI', {
      type: 'openai_compatible',
      url: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o',
      key: 'sk-test-paid-openai-1234',
      enabled: true,
      priority: 1,
    });
    providers.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_test_free_groq_1234',
      enabled: true,
      priority: 2,
    });
    providers.upsert('Ollama', {
      type: 'ollama',
      url: 'http://127.0.0.1:11434/api/chat',
      model: 'qwen3:8b',
      key: '',
      enabled: true,
      priority: 3,
    });

    manager.syncFromRegistry(providers, 'local', tracker);
    await manager.probeProvider({ providerId: 'OpenAI', probeFn: async () => ({ ok: true }) });
    await manager.probeProvider({ providerId: 'Groq', probeFn: async () => ({ ok: true }) });
    await manager.probeProvider({ providerId: 'Ollama', probeFn: async () => ({ ok: true }) });

    const ranked = router.rankCandidatesForTask({
      candidates,
      role: 'developer',
      requiredCapabilities: ['code', 'reasoning'],
      estimatedContextChars: 4000,
      freeModeOnly: false,
      allowPaid: true,
      routingProfile: 'balanced',
      ownerUid: 'local',
      isLocalReachable: () => true,
    });

    expect(ranked[0]?.providerName).toBe('Ollama');
    expect(ranked[1]?.providerName).toBe('Groq');
    expect(ranked[2]?.providerName).toBe('OpenAI');
  });

  it('9 [SIMULATED_PROVIDER]: Respeto estricto de presupuestos M-004 detiene ejecución y reintentos al agotar presupuesto', async () => {
    const dataDir = createTempDir('m008-t9-');
    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);
    const budgets = new AgentBudgetManager({ dataDir });
    budgets.setMode('u-budget', 'CUSTOM', {
      maxAgentTokens: 200,
      maxExecutionTokens: 200,
      maxProjectTokens: 500,
    }, 'p-budget');

    const retryManager = new ProviderRetryManager({ dataDir, budgetManager: budgets });
    const providerManager = new IntelligentProviderManager({ retryManager });
    providers.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_budget_test_1234',
      enabled: true,
      priority: 1,
    });

    let calls = 0;
    providers.ask = async () => {
      calls += 1;
      return {
        provider: 'Groq',
        model: 'openai/gpt-oss-120b',
        response: 'Primer respuesta',
        usage: { inputTokens: 120, outputTokens: 120, totalTokens: 240, source: 'provider_reported' },
      };
    };

    const bridge = new ProviderExecutionBridge(providers, {
      budgetManager: budgets,
      retryManager,
      providerManager,
    });

    const scope = {
      ownerUid: 'u-budget',
      projectId: 'p-budget',
      sessionId: 's-budget',
      runId: 'r-budget',
      executionId: 'e-budget',
      agentId: 'agent-b1',
      agentName: 'Agent B1',
      taskType: 'code',
    };

    // First call consumes 240 tokens (>200 limit)
    await bridge.askManaged([{ role: 'user', content: 'paso 1' }], 'Groq', {
      freeModeOnly: true,
      scope,
    });

    // Second call inside same execution MUST halt due to M-004 budget before hitting provider
    await expect(
      bridge.askManaged([{ role: 'user', content: 'paso 2' }], 'Groq', {
        freeModeOnly: true,
        scope,
      })
    ).rejects.toThrow(/presupuesto|budget|agotado|límite/i);
    expect(calls).toBe(1);
  });

  it('10 [REAL_PROVIDER]: Ejecución de extremo a extremo desde Chat Global contra proveedor real o degradación honesta sin bloqueos', async () => {
    const h = await createOrchestratorHarness();
    const ownerUid = 'user-m008-10';
    const proj = h.workspace.createStructuredProject({ name: 'RealGlobalChatE2E' }, ownerUid);
    h.providers.upsert(
      'Pollinations',
      {
        type: 'openai_compatible',
        url: 'https://text.pollinations.ai/openai',
        model: 'openai',
        key: '',
        enabled: true,
        priority: 1,
      },
      ownerUid
    );

    await h.hub.providerManager.probeProvider({
      ownerUid,
      providerId: 'Pollinations',
      probeFn: async () => {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 5000);
        try {
          const r = await fetch('https://gen.pollinations.ai/v1/models', { signal: controller.signal });
          return r.ok
            ? { ok: true, httpStatus: r.status }
            : { ok: false, httpStatus: r.status, error: httpError(r.status, `HTTP ${r.status}`) };
        } catch (err) {
          return { ok: false, error: err };
        } finally {
          clearTimeout(t);
        }
      },
    });

    const app = express();
    app.use(express.json());
    app.use('/api/autonomous', requireApiSession, createAutonomousRouter(h.hub));
    app.use(
      '/api/global-chat',
      requireApiSession,
      createGlobalChatRouter(h.studioStore, h.providers, h.orchestrator, undefined, h.hub)
    );

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    cleanupFns.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        })
    );
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = makeAuthHeaders(ownerUid);

    const availResp = await fetch(`${baseUrl}/api/autonomous/providers/availability?projectId=${proj.id}`, {
      headers,
    });
    expect(availResp.status).toBe(200);
    const availJson = (await availResp.json()) as {
      ok: boolean;
      availability: { providers: Array<{ providerId: string; state: string }> };
    };
    expect(availJson.ok).toBe(true);
    expect(availJson.availability.providers.some((p) => p.providerId === 'Pollinations')).toBe(true);

    const devAgent = makeDeveloperAgent('agent-real-10', 'Pollinations', 'openai');
    h.studioStore.upsertAgent(devAgent, ownerUid);
    const session = h.studioStore.upsertGlobalSession({
      id: 'sess-real-10',
      title: 'Real E2E',
      projectId: proj.id,
      projectPath: proj.path,
      ownerUid,
      runs: [],
    });

    // Run real orchestrator path — whether live external service replies 200 or rejects (401/402/429/network),
    // orchestrator must finish cleanly with either 'completed' OR honest 'error'/'interrupted' (never hanging)
    const evs: GlobalChatEvent[] = [];
    for await (const ev of h.orchestrator.runStream(
      {
        sessionId: session.id,
        instruction: 'Explica brevemente en 2 líneas cómo validar TypeScript estricto.',
        mode: 'single_best',
        coordinationMode: 'manual',
        agentIds: [devAgent.id],
        allowWorkspaceWrite: false,
        maxRounds: 1,
        freeModeOnly: true,
        orchestratorProvider: 'Pollinations',
        projectId: proj.id,
        projectPath: proj.path,
        ownerUid,
      },
      AbortSignal.timeout(10_000)
    )) {
      evs.push(ev);
    }
    const done = evs.find((e) => e.event === 'run_done');
    expect(done).toBeTruthy();
    if (done?.event === 'run_done') {
      expect(['completed', 'error', 'cancelled']).toContain(done.run.status);
    }
  }, 25_000);

  it('11 [SIMULATED_PROVIDER]: Protección estricta contra pérdida de contexto y contaminación cross-user / cross-project', async () => {
    const dataDir = createTempDir('m008-t11-');
    const tracker = new UsageTracker(dataDir);
    const providers = new ProviderRegistry(tracker);
    const retryManager = new ProviderRetryManager({ dataDir, policy: { baseDelayMs: 5 } });
    const manager = new IntelligentProviderManager({ retryManager });
    const continuity = new TaskContinuityManager(dataDir);

    providers.upsert('Groq', {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-120b',
      key: 'gsk_userA_key_1234',
      enabled: true,
      priority: 1,
    }, 'user-a');
    providers.upsert('OpenRouter', {
      type: 'openai_compatible',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'openrouter/free',
      key: 'sk-or-v1-userA_key_5678',
      enabled: true,
      priority: 2,
    }, 'user-a');

    manager.syncFromRegistry(providers, 'user-a', tracker);
    manager.recordProviderSwitch({
      ownerUid: 'user-a',
      projectId: 'proj-alpha',
      runId: 'run-alpha-1',
      executionId: 'exec-alpha-1',
      fromProvider: 'Groq',
      fromModel: 'openai/gpt-oss-120b',
      toProvider: 'OpenRouter',
      toModel: 'openrouter/free',
      errorType: 'HTTP_503',
      reason: 'Fallback limpio preservando contexto',
    });

    // User B snapshot MUST NOT see User A switches or entries
    const userBSnap = manager.getObservabilitySnapshot('user-b');
    expect(userBSnap.providers.length).toBe(0);
    expect(userBSnap.recentSwitches.length).toBe(0);

    // Continuity checkpoint isolation check across project & owner
    continuity.saveCheckpoint({
      executionId: 'exec-alpha-1',
      taskId: 'task-alpha-1',
      sessionId: 'sess-alpha',
      ownerUid: 'user-a',
      projectId: 'proj-alpha',
      projectPath: '/tmp/proj-alpha',
      status: 'interrupted',
      currentRound: 1,
      completedAgentIds: [],
      failedAgentIds: ['agent-backend'],
      interruptionReason: 'Proveedor caído',
      completedFiles: ['src/alpha.ts'],
      pendingAgentIds: ['agent-backend'],
      run: {
        id: 'run-alpha-1',
        sessionId: 'sess-alpha',
        instruction: 'Construir API Alpha',
        mode: 'agent_team',
        maxRounds: 2,
        freeModeOnly: true,
        orchestratorProvider: 'Groq',
        orchestratorModel: 'openai/gpt-oss-120b',
        status: 'error',
        createdAt: new Date().toISOString(),
        rounds: [],
        finalSynthesis: '',
        liveNotes: [],
        projectId: 'proj-alpha',
        projectPath: '/tmp/proj-alpha',
      },
    });

    expect(() =>
      continuity.buildResumeContext('run-alpha-1', { ownerUid: 'user-b', projectId: 'proj-alpha' })
    ).toThrow(/Acceso denegado|otro usuario/i);
    expect(() =>
      continuity.buildResumeContext('run-alpha-1', { ownerUid: 'user-a', projectId: 'proj-beta' })
    ).toThrow(/Acceso denegado|pertenece al proyecto/i);

    const ctx = continuity.buildResumeContext('run-alpha-1', {
      ownerUid: 'user-a',
      projectId: 'proj-alpha',
      projectPath: '/tmp/proj-alpha',
    });
    expect(ctx.completedFiles).toContain('src/alpha.ts');
    expect(ctx.interruptionReason).toContain('Proveedor caído');
  });

  it('12 [SIMULATED_PROVIDER]: Consistencia del sistema — 40 agentes / 40 rutas / 25 Skills, selección por capacidades y observabilidad sin secretos', async () => {
    expect(SPECIALIZED_AGENT_CATALOG.length).toBe(40);
    expect(Object.keys(AGENT_SPECIALIZATION_ROUTING).length).toBe(40);
    const skillReg = new SkillRegistry();
    expect(skillReg.list().length).toBe(25);

    const h = await createOrchestratorHarness();
    h.providers.upsert(
      'Groq',
      {
        type: 'openai_compatible',
        url: 'https://api.groq.com/openai/v1/chat/completions',
        model: 'openai/gpt-oss-120b',
        key: 'gsk_super_secret_token_should_never_leak',
        enabled: true,
        priority: 1,
      },
      'owner-obs'
    );

    // Capable team selection must select a focused team, NOT blindly all 40 agents
    const catalogAgents: AgentProfile[] = SPECIALIZED_AGENT_CATALOG.map((spec) => ({
      id: spec.id,
      name: spec.name,
      role: spec.baseRole,
      specializedRole: spec.specializedRole,
      domain: spec.domain,
      specialty: spec.specialty,
      providerName: 'Groq',
      modelId: 'openai/gpt-oss-120b',
      systemInstructions: spec.systemInstructions,
      allowedTools: spec.allowedTools,
      canWriteFiles: spec.canWriteFiles,
      color: spec.color,
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));

    const selected = selectAutonomousTeam({
      instruction: 'Corregir error CSS en el botón de login',
      allAgents: catalogAgents,
      allowWorkspaceWrite: true,
    });
    expect(selected.selectedAgents.length).toBeGreaterThan(0);
    expect(selected.selectedAgents.length).toBeLessThan(12);

    // Observability snapshot must list all 10 state counters and leak ZERO keys
    const dashboard = h.hub.getDashboardSnapshot('owner-obs');
    expect(dashboard.providerAvailabilitySnapshot).toBeTruthy();
    const states = Object.keys(dashboard.providerAvailabilitySnapshot!.byState);
    expect(states.sort()).toEqual(
      [
        'AUTH_REQUIRED',
        'AVAILABLE',
        'CIRCUIT_OPEN',
        'CONFIGURED',
        'DISABLED',
        'QUOTA_EXHAUSTED',
        'RATE_LIMITED',
        'RECOVERING',
        'REGISTERED',
        'UNAVAILABLE',
      ].sort()
    );
    expect(JSON.stringify(dashboard.providerAvailabilitySnapshot)).not.toContain(
      'gsk_super_secret_token_should_never_leak'
    );
  });
});
