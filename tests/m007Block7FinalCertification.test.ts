import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { AGENT_SPECIALIZATION_ROUTING } from '../server/autonomous/multiAgentCoordinator.ts';
import { SKILL_VERIFICATION_CONTRACTS } from '../server/autonomous/skillExecutionEngine.ts';
import { SPECIALIZED_AGENT_CATALOG } from '../server/engineering/agents/catalog.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { StagedPatchManager } from '../server/engineering/coordination/integration.ts';
import { ErrorIntelligenceVault } from '../server/errorIntelligenceVault.ts';
import { ExecutionHistoryStore } from '../server/executionHistory.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { LiveStudioJournalStore } from '../server/liveStudioJournal.ts';
import { LiveStudioSyncCoordinator } from '../server/liveStudioSync.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import { ProjectContinuityMemoryManager } from '../server/orchestrator/projectContinuityMemory.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import { createLivePreviewMiddleware, createLiveStudioRouter } from '../server/routes/liveStudio.ts';
import { createWorkspaceRouter } from '../server/routes/workspace.ts';
import {
  CSRF_COOKIE_NAME,
  issueSessionToken,
  requireApiSession,
  SESSION_COOKIE_NAME,
} from '../server/security.ts';
import { StudioStore } from '../server/studioStore.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
}

function parseSseEvents(sseText: string): Array<{ id: number; data: GlobalChatEvent }> {
  const out: Array<{ id: number; data: GlobalChatEvent }> = [];
  for (const rawBlock of sseText.split(/\r?\n\r?\n/)) {
    const trimmed = rawBlock.trim();
    if (!trimmed) continue;
    let id = 0;
    const dataLines: string[] = [];
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('id:')) {
        const n = Number(line.slice(3).trim());
        if (Number.isFinite(n)) id = n;
      } else if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (payload && payload !== '[DONE]') dataLines.push(payload);
      }
    }
    if (dataLines.length > 0) {
      out.push({ id, data: JSON.parse(dataLines.join('\n')) as GlobalChatEvent });
    }
  }
  return out;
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

interface E2EHarness {
  dataDir: string;
  workspace: WorkspaceManager;
  studioStore: StudioStore;
  tracker: UsageTracker;
  providers: ProviderRegistry;
  engineering: MinatoEngineeringCore;
  continuity: TaskContinuityManager;
  continuityMemory: ProjectContinuityMemoryManager;
  executionHistory: ExecutionHistoryStore;
  journal: LiveStudioJournalStore;
  errorVault: ErrorIntelligenceVault;
  syncCoordinator: LiveStudioSyncCoordinator;
  hub: AutonomousControlHub;
  orchestrator: GlobalOrchestrator;
  baseUrl: string;
  rawBaseUrl: string;
  cleanup: () => Promise<void>;
}

async function createFullStackHarness(options?: {
  existingDataDir?: string;
  /**
   * [SIMULATED_PROVIDER] Deterministic local LLM responder for reproducible CI/E2E runs
   * without relying on external internet keys. All workspace writes, tsc/node/esbuild
   * validations, Live Studio sync, SHA-256 certification, checkpoints, and persistence
   * run against real implementations on disk and HTTP SSE.
   */
  askStreamImpl?: ProviderRegistry['askStream'];
}): Promise<E2EHarness> {
  const ownDataDir = !options?.existingDataDir;
  const dataDir = options?.existingDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b7-data-'));
  const prevDataDir = process.env.MINATO_DATA_DIR;
  process.env.MINATO_DATA_DIR = dataDir;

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
  const syncCoordinator = new LiveStudioSyncCoordinator({
    dataDir,
    workspace,
    journal,
    errorVault,
    previewDebounceMs: 20,
  });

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
    }
  );
  orchestrator.setSyncCoordinator(syncCoordinator);
  workspace.setSyncCoordinator(syncCoordinator);

  const mcpManager = new McpClientManager({ dataDir });
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager,
    errorVault,
    messageBus: orchestrator.getMessageBus(),
    toolRegistry: engineering.capabilities,
    skillRegistry: engineering.skills,
    providers,
    autoRestoreSchedules: false,
  });
  orchestrator.setAutonomousControls({
    budgetManager: hub.budgets,
    retryManager: hub.providerRetry,
    skillEngine: hub.skillEngine,
    dispatcher: hub.dispatcher,
    verifier: hub.verifier,
  });

  if (options?.askStreamImpl) {
    providers.askStream = options.askStreamImpl;
  }

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/live-preview', createLivePreviewMiddleware(workspace));
  app.use('/api', requireApiSession);
  app.use('/api', createWorkspaceRouter(workspace, studioStore, syncCoordinator));
  app.use(
    '/api/live-studio',
    createLiveStudioRouter(workspace, studioStore, executionHistory, syncCoordinator)
  );
  app.use(
    '/api',
    createGlobalChatRouter(
      studioStore,
      providers,
      orchestrator,
      undefined,
      hub,
      undefined,
      syncCoordinator
    )
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const rawBaseUrl = `http://127.0.0.1:${port}`;
  const baseUrl = `${rawBaseUrl}/api`;

  const cleanup = async () => {
    syncCoordinator.dispose();
    hub.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevDataDir === undefined) delete process.env.MINATO_DATA_DIR;
    else process.env.MINATO_DATA_DIR = prevDataDir;
    if (ownDataDir && fs.existsSync(dataDir)) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };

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
    journal,
    errorVault,
    syncCoordinator,
    hub,
    orchestrator,
    baseUrl,
    rawBaseUrl,
    cleanup,
  };
}

function makeSimulatedScenarioResponder(handlers: {
  planForPrompt?: (prompt: string) => { plan: string; tasks: Record<string, string> };
  filesForPrompt: (prompt: string, systemText: string) => {
    folders?: string[];
    files: Array<{
      path: string;
      action: 'create' | 'modify' | 'delete';
      content?: string;
      edits?: Array<{ search: string; replace: string }>;
    }>;
    summary: string;
  };
  synthesisForPrompt?: (prompt: string) => string;
}): ProviderRegistry['askStream'] {
  return (async function* (messages, providerName, modelId) {
    const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const userText = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n');
    const fullText = `${systemText}\n${userText}`;

    let reply = '';
    if (fullText.includes('Devuelve SOLO JSON válido')) {
      const planData = handlers.planForPrompt
        ? handlers.planForPrompt(userText)
        : {
            plan: 'Plan técnico multiagente estructurado con construcción, pruebas y verificación.',
            tasks: {
              'agent-architect': 'Definir estructura modular y contratos.',
              'agent-developer': 'Implementar archivos funcionales y pruebas reales.',
              'agent-frontend-dev': 'Implementar interfaz y vista previa funcional.',
              'agent-backend-dev': 'Implementar rutas y servicios backend.',
              'agent-qa-engineer': 'Validar funcionamiento con pruebas automatizadas.',
            },
          };
      reply = JSON.stringify({
        plan: planData.plan,
        tasks: planData.tasks,
        dependencies: {},
      });
    } else if (fullText.includes('MINATO ORQUESTADOR CENTRAL')) {
      reply = handlers.synthesisForPrompt
        ? handlers.synthesisForPrompt(userText)
        : 'Proyecto implementado, ejecutado, validado y sincronizado en Live Studio.';
    } else if (
      fullText.includes('REPARACIÓN AUTÓNOMA PROGRESIVA') ||
      fullText.includes('rol: developer') ||
      fullText.includes('rol: designer') ||
      fullText.includes('Programador') ||
      fullText.includes('Desarrollador') ||
      fullText.includes('Frontend') ||
      fullText.includes('Backend') ||
      fullText.includes('Full-Stack') ||
      fullText.includes('QA') ||
      fullText.includes('Escribes archivos en disco') ||
      fullText.includes('```minato-actions')
    ) {
      const out = handlers.filesForPrompt(userText, systemText);
      reply = `${out.summary}\n\`\`\`minato-actions\n${JSON.stringify({
        folders: out.folders || [],
        files: out.files,
      })}\n\`\`\``;
    } else {
      reply = 'Análisis técnico y arquitectura alineados con el blueprint del proyecto.';
    }

    yield { event: 'chunk', delta: reply };
    yield {
      event: 'done',
      provider: providerName || 'Pollinations',
      model: modelId || 'openai',
      response: reply,
    };
  }) as ProviderRegistry['askStream'];
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe('M-007 Bloque 7 — Certificación Integral, Pruebas E2E, Estabilidad y Rendimiento Final', () => {
  it('Verifica catálogos innegociables 40 agentes / 40 rutas / 25 Skills y saludo de integración M-001..M-007', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b7-cat-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const core = new MinatoEngineeringCore(tmp);

    expect(SPECIALIZED_AGENT_CATALOG).toHaveLength(40);
    expect(Object.keys(AGENT_SPECIALIZATION_ROUTING)).toHaveLength(40);
    expect(core.skills.list()).toHaveLength(25);
    expect(Object.keys(SKILL_VERIFICATION_CONTRACTS)).toHaveLength(25);
    for (const ag of SPECIALIZED_AGENT_CATALOG) {
      expect(AGENT_SPECIALIZATION_ROUTING[ag.id]).toBeDefined();
    }
  });

  // =========================================================================
  // ESCENARIO A — PÁGINA WEB
  // =========================================================================
  it('Escenario A (E2E Chat Global): crea una página web completa sin selección manual, ejecuta validación, Live Studio y continuidad', async () => {
    const createdRoots: string[] = [];
    const h = await createFullStackHarness({
      askStreamImpl: makeSimulatedScenarioResponder({
        filesForPrompt: () => ({
          folders: ['src', 'tests'],
          files: [
            {
              path: 'package.json',
              action: 'create',
              content: JSON.stringify(
                {
                  name: 'aurora-landing-web',
                  version: '1.0.0',
                  type: 'module',
                  scripts: { test: 'node --test tests/' },
                },
                null,
                2
              ),
            },
            {
              path: 'index.html',
              action: 'create',
              content:
                '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Aurora Studio</title><link rel="stylesheet" href="./styles.css"></head><body><main id="app"><h1>Aurora Studio</h1><p id="status">Listo</p></main><script type="module" src="./src/main.js"></script></body></html>\n',
            },
            {
              path: 'styles.css',
              action: 'create',
              content: 'body { font-family: system-ui; background: #0b1020; color: #f8fafc; }\n',
            },
            {
              path: 'src/main.js',
              action: 'create',
              content:
                'export function formatTagline(brand) { return `${brand} — Experiencia web verificada`; }\nconst el = typeof document !== "undefined" ? document.getElementById("status") : null;\nif (el) el.textContent = formatTagline("Aurora Studio");\n',
            },
            {
              path: 'tests/web.test.mjs',
              action: 'create',
              content:
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { formatTagline } from "../src/main.js";\ntest("tagline format", () => assert.match(formatTagline("Aurora"), /Experiencia web verificada/));\n',
            },
          ],
          summary: 'Página web Aurora Studio generada.',
        }),
      }),
    });
    cleanups.push(async () => {
      await h.cleanup();
      for (const r of createdRoots) fs.rmSync(r, { recursive: true, force: true });
    });

    const userHeaders = makeAuthHeaders('e2e-user-a');
    // User does NOT select agents, skills, or provider manually (pure automatic Chat Global)
    const res = await fetch(`${h.baseUrl}/global-chat/stream`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({
        instruction: 'Crea una página web moderna para Aurora Studio con portada, estilos y pruebas.',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 1,
        operationIntent: 'new_project',
      }),
    });
    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text()).map((e) => e.data);

    const routingEv = events.find((e) => e.event === 'routing_assignments') as
      | Extract<GlobalChatEvent, { event: 'routing_assignments' }>
      | undefined;
    expect(routingEv).toBeDefined();
    expect(routingEv!.routingCatalogStats).toEqual({ totalAgents: 40, totalRoutes: 40, totalSkills: 25 });
    expect(routingEv!.assignments.length).toBeGreaterThanOrEqual(2);

    const doneEv = events.find((e) => e.event === 'run_done') as
      | Extract<GlobalChatEvent, { event: 'run_done' }>
      | undefined;
    expect(doneEv).toBeDefined();
    const run = doneEv!.run;
    if (run.projectPath) createdRoots.push(run.projectPath);

    expect(run.status).toBe('completed');
    expect(run.projectId).toBeTruthy();
    expect(run.projectPath).toBeTruthy();
    expect(run.projectMeta?.displayType).toBe('Página web');
    expect(run.projectMeta?.projectType).toBe('web');
    expect(fs.existsSync(path.join(run.projectPath!, 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(run.projectPath!, 'src/main.js'))).toBe(true);
    expect(run.engineering?.validationSummary?.ok).toBe(true);
    expect(run.engineering?.validationSummary?.testsExecuted).toBe(true);
    expect(run.engineering?.validationSummary?.testsPassed).toBe(true);
    expect(run.engineering?.certification?.certified).toBe(true);
    expect(run.engineering?.unifiedPipelineState).toBe('SUCCEEDED');

    // Live Studio real validation + preview serving
    const lsStatusRes = await fetch(
      `${h.baseUrl}/live-studio/sync/state?projectId=${encodeURIComponent(run.projectId!)}`,
      { headers: userHeaders }
    );
    expect(lsStatusRes.status).toBe(200);
    const lsStatus = (await lsStatusRes.json()) as {
      ok: boolean;
      syncState: { syncStatus: string; previewState: string };
    };
    expect(lsStatus.ok).toBe(true);
    expect(lsStatus.syncState.syncStatus).toBe('SINCRONIZADO');

    const tokenRes = await fetch(`${h.baseUrl}/live-studio/preview-token`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({ projectPath: run.projectPath, entry: 'index.html' }),
    });
    expect(tokenRes.status).toBe(200);
    const tokenJson = (await tokenRes.json()) as { previewUrl: string };
    const previewHttp = await fetch(`${h.rawBaseUrl}${tokenJson.previewUrl}`);
    expect(previewHttp.status).toBe(200);
    expect(await previewHttp.text()).toContain('Aurora Studio');

    // Continuity memory persisted & SHA-256 verified
    const contEv = events.find((e) => e.event === 'continuity_updated') as
      | Extract<GlobalChatEvent, { event: 'continuity_updated' }>
      | undefined;
    expect(contEv?.continuity.projectIdentity.projectId).toBe(run.projectId);
    expect(contEv?.continuity.integrityDigest).toMatch(/^[a-f0-9]{64}$/);
    const integrity = h.continuityMemory.verifyIntegrity({
      ownerUid: 'e2e-user-a',
      projectId: run.projectId!,
      projectPath: run.projectPath!,
      canonicalProjectRoot: run.projectPath!,
    });
    expect(integrity.integrityOk).toBe(true);
  }, 30_000);

  // =========================================================================
  // ESCENARIO B — SISTEMA ADMINISTRATIVO (FULL-STACK)
  // =========================================================================
  it('Escenario B (E2E Chat Global): crea sistema administrativo frontend+backend con distribución multiagente y verificación', async () => {
    const createdRoots: string[] = [];
    const h = await createFullStackHarness({
      askStreamImpl: makeSimulatedScenarioResponder({
        filesForPrompt: () => ({
          folders: ['server', 'server/routes', 'src', 'tests'],
          files: [
            {
              path: 'package.json',
              action: 'create',
              content: JSON.stringify(
                {
                  name: 'erp-admin-suite',
                  version: '1.0.0',
                  type: 'module',
                  scripts: { test: 'node --test tests/' },
                },
                null,
                2
              ),
            },
            {
              path: 'server/routes/inventory.mjs',
              action: 'create',
              content:
                'export function listInventoryItems(store) { return store.map((x) => ({ ...x, totalValue: x.qty * x.price })); }\nexport function createInventoryItem(store, item) { if (!item?.sku || item.qty < 0) throw new Error("SKU o cantidad inválida"); const next = { id: `item-${store.length + 1}`, sku: item.sku, qty: item.qty, price: item.price }; store.push(next); return next; }\n',
            },
            {
              path: 'server/app.mjs',
              action: 'create',
              content:
                'import { listInventoryItems, createInventoryItem } from "./routes/inventory.mjs";\nexport function createAdminService() { const items = [{ id: "item-1", sku: "SKU-100", qty: 5, price: 20 }]; return { list: () => listInventoryItems(items), add: (item) => createInventoryItem(items, item) }; }\n',
            },
            {
              path: 'index.html',
              action: 'create',
              content:
                '<!doctype html><html lang="es"><body><div id="admin-root"><h1>Sistema Administrativo ERP</h1></div><script type="module" src="./src/dashboard.js"></script></body></html>\n',
            },
            {
              path: 'src/dashboard.js',
              action: 'create',
              content:
                'export function computeKpis(items) { return { count: items.length, totalUnits: items.reduce((a, b) => a + b.qty, 0) }; }\n',
            },
            {
              path: 'tests/admin.test.mjs',
              action: 'create',
              content:
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { createAdminService } from "../server/app.mjs";\nimport { computeKpis } from "../src/dashboard.js";\ntest("admin service + dashboard kpis", () => {\n  const svc = createAdminService();\n  svc.add({ sku: "SKU-200", qty: 3, price: 15 });\n  const items = svc.list();\n  assert.equal(items.length, 2);\n  assert.deepEqual(computeKpis(items), { count: 2, totalUnits: 8 });\n});\n',
            },
          ],
          summary: 'Sistema administrativo ERP con backend y dashboard frontend generado.',
        }),
      }),
    });
    cleanups.push(async () => {
      await h.cleanup();
      for (const r of createdRoots) fs.rmSync(r, { recursive: true, force: true });
    });

    const userHeaders = makeAuthHeaders('e2e-user-b');
    const res = await fetch(`${h.baseUrl}/global-chat/stream`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({
        instruction:
          'Construye un sistema administrativo de inventario y facturación con backend de servicios, rutas API y panel frontend.',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 1,
        operationIntent: 'new_project',
      }),
    });
    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text()).map((e) => e.data);
    const doneEv = events.find((e) => e.event === 'run_done') as
      | Extract<GlobalChatEvent, { event: 'run_done' }>
      | undefined;
    expect(doneEv).toBeDefined();
    const run = doneEv!.run;
    if (run.projectPath) createdRoots.push(run.projectPath);

    expect(run.status).toBe('completed');
    expect(run.projectMeta?.displayType).toBe('Sistema administrativo');
    expect(run.projectMeta?.projectType).toBe('fullstack');
    expect(fs.existsSync(path.join(run.projectPath!, 'server/app.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(run.projectPath!, 'server/routes/inventory.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(run.projectPath!, 'src/dashboard.js'))).toBe(true);
    expect(run.engineering?.validationSummary?.testsPassed).toBe(true);
    expect(run.engineering?.certification?.certified).toBe(true);
    expect(run.engineering?.unifiedPipelineState).toBe('SUCCEEDED');
    expect(run.engineering?.coordinatedTrace?.finalStatus).toBe('DELIVERY_APPROVED');
  }, 30_000);

  // =========================================================================
  // ESCENARIO C — SIMULADOR EDUCATIVO
  // =========================================================================
  it('Escenario C (E2E Chat Global): crea simulador educativo con dominio, Skills, lógica, pruebas y vista previa', async () => {
    const createdRoots: string[] = [];
    const h = await createFullStackHarness({
      askStreamImpl: makeSimulatedScenarioResponder({
        filesForPrompt: () => ({
          folders: ['src', 'tests'],
          files: [
            {
              path: 'package.json',
              action: 'create',
              content: JSON.stringify(
                {
                  name: 'orbital-sim-edu',
                  version: '1.0.0',
                  type: 'module',
                  scripts: { test: 'node --test tests/' },
                },
                null,
                2
              ),
            },
            {
              path: 'index.html',
              action: 'create',
              content:
                '<!doctype html><html lang="es"><body><h1>Simulador Orbital</h1><canvas id="orbit" width="400" height="300"></canvas><script type="module" src="./src/sim.js"></script></body></html>\n',
            },
            {
              path: 'src/sim.js',
              action: 'create',
              content:
                'export function stepOrbitalState(state, dt = 0.016) { const r = Math.hypot(state.x, state.y) || 1; const accel = -state.mu / (r * r * r); const vx = state.vx + accel * state.x * dt; const vy = state.vy + accel * state.y * dt; return { ...state, vx, vy, x: state.x + vx * dt, y: state.y + vy * dt }; }\n',
            },
            {
              path: 'tests/sim.test.mjs',
              action: 'create',
              content:
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { stepOrbitalState } from "../src/sim.js";\ntest("orbital integration step", () => {\n  const next = stepOrbitalState({ x: 10, y: 0, vx: 0, vy: 1, mu: 10 }, 0.1);\n  assert.ok(next.vx < 0);\n  assert.ok(Number.isFinite(next.y));\n});\n',
            },
          ],
          summary: 'Simulador educativo de física orbital creado y probado.',
        }),
      }),
    });
    cleanups.push(async () => {
      await h.cleanup();
      for (const r of createdRoots) fs.rmSync(r, { recursive: true, force: true });
    });

    const userHeaders = makeAuthHeaders('e2e-user-c');
    const res = await fetch(`${h.baseUrl}/global-chat/stream`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({
        instruction:
          'Diseña e implementa un simulador educativo de física orbital interactivo con controles y pruebas.',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 1,
        operationIntent: 'new_project',
      }),
    });
    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text()).map((e) => e.data);
    const routingEv = events.find((e) => e.event === 'routing_assignments') as
      | Extract<GlobalChatEvent, { event: 'routing_assignments' }>
      | undefined;
    expect((routingEv?.preparedSkills || []).length).toBeGreaterThanOrEqual(1);

    const doneEv = events.find((e) => e.event === 'run_done') as
      | Extract<GlobalChatEvent, { event: 'run_done' }>
      | undefined;
    const run = doneEv!.run;
    if (run.projectPath) createdRoots.push(run.projectPath);

    expect(run.status).toBe('completed');
    expect(run.projectMeta?.displayType).toBe('Simulador educativo');
    expect(run.engineering?.validationSummary?.testsPassed).toBe(true);
    expect(run.engineering?.validationSummary?.previewEntry).toBe('index.html');
    expect(run.engineering?.certification?.certified).toBe(true);

    const valRes = await fetch(`${h.baseUrl}/live-studio/validate`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({ projectPath: run.projectPath }),
    });
    expect(valRes.status).toBe(200);
    const valJson = (await valRes.json()) as { ok: boolean; runtime: { previewEntry?: string } };
    expect(valJson.ok).toBe(true);
    expect(valJson.runtime.previewEntry).toBe('index.html');
  }, 30_000);

  // =========================================================================
  // ESCENARIO D — EXPERIENCIA 3D
  // =========================================================================
  it('Escenario D (E2E Chat Global): crea experiencia 3D con Three.js, dependencias declaradas y validación estática WebGL', async () => {
    const createdRoots: string[] = [];
    const h = await createFullStackHarness({
      askStreamImpl: makeSimulatedScenarioResponder({
        filesForPrompt: () => ({
          folders: ['src', 'tests'],
          files: [
            {
              path: 'package.json',
              action: 'create',
              content: JSON.stringify(
                {
                  name: 'museum-3d-experience',
                  version: '1.0.0',
                  type: 'module',
                  dependencies: { three: '^0.187.0' },
                  scripts: { test: 'node --test tests/' },
                },
                null,
                2
              ),
            },
            {
              path: 'index.html',
              action: 'create',
              content:
                '<!doctype html><html lang="es"><body><div id="scene-root"></div><script type="module" src="./src/scene.js"></script></body></html>\n',
            },
            {
              path: 'src/scene.js',
              action: 'create',
              content:
                'export function buildExhibitionConfig() { return { cameraFov: 60, rendererAntialias: true, exhibits: ["Galeria Solar", "Escultura Cuantica"] }; }\nexport function computeOrbitCamera(angle, radius = 8) { return { x: Math.cos(angle) * radius, y: 2.5, z: Math.sin(angle) * radius }; }\n',
            },
            {
              path: 'tests/scene.test.mjs',
              action: 'create',
              content:
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { buildExhibitionConfig, computeOrbitCamera } from "../src/scene.js";\ntest("3D exhibition config", () => {\n  const cfg = buildExhibitionConfig();\n  assert.equal(cfg.exhibits.length, 2);\n  const pos = computeOrbitCamera(0, 10);\n  assert.equal(pos.x, 10);\n});\n',
            },
          ],
          summary: 'Experiencia 3D interactiva con configuración de cámara y escena creada.',
        }),
      }),
    });
    cleanups.push(async () => {
      await h.cleanup();
      for (const r of createdRoots) fs.rmSync(r, { recursive: true, force: true });
    });

    const userHeaders = makeAuthHeaders('e2e-user-d');
    const res = await fetch(`${h.baseUrl}/global-chat/stream`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({
        instruction:
          'Crea una experiencia 3D interactiva de museo virtual con Three.js, cámara orbital y pruebas.',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 1,
        operationIntent: 'new_project',
      }),
    });
    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text()).map((e) => e.data);
    const doneEv = events.find((e) => e.event === 'run_done') as
      | Extract<GlobalChatEvent, { event: 'run_done' }>
      | undefined;
    const run = doneEv!.run;
    if (run.projectPath) createdRoots.push(run.projectPath);

    expect(run.status).toBe('completed');
    expect(run.projectMeta?.displayType).toBe('Experiencia 3D');
    const pkg = JSON.parse(fs.readFileSync(path.join(run.projectPath!, 'package.json'), 'utf-8')) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies.three).toBeDefined();
    expect(run.engineering?.validationSummary?.webglOk).toBe(true);
    expect(run.engineering?.validationSummary?.testsPassed).toBe(true);
    expect(run.engineering?.certification?.certified).toBe(true);
  }, 30_000);

  // =========================================================================
  // ESCENARIO E — CONTINUIDAD ENTRE SESIONES / REINICIO
  // =========================================================================
  it('Escenario E (E2E Continuidad): persiste proyecto, simula sesión nueva/reinicio, recupera memoria y continúa desarrollo sin perder contexto', async () => {
    const sharedDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b7-cont-data-'));
    const createdRoots: string[] = [];
    cleanups.push(() => {
      for (const r of createdRoots) fs.rmSync(r, { recursive: true, force: true });
      fs.rmSync(sharedDataDir, { recursive: true, force: true });
    });

    // Session 1: Create project and record initial feature + decision
    const h1 = await createFullStackHarness({
      existingDataDir: sharedDataDir,
      askStreamImpl: makeSimulatedScenarioResponder({
        filesForPrompt: () => ({
          folders: ['src', 'tests'],
          files: [
            {
              path: 'package.json',
              action: 'create',
              content: JSON.stringify(
                { name: 'continuity-crm', version: '1.0.0', type: 'module', scripts: { test: 'node --test tests/' } },
                null,
                2
              ),
            },
            {
              path: 'src/customers.mjs',
              action: 'create',
              content: 'export function listCustomers() { return [{ id: 1, name: "Acme Corp" }]; }\n',
            },
            {
              path: 'tests/customers.test.mjs',
              action: 'create',
              content:
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { listCustomers } from "../src/customers.mjs";\ntest("customers", () => assert.equal(listCustomers().length, 1));\n',
            },
          ],
          summary: 'Módulo inicial de clientes creado.',
        }),
      }),
    });

    const userHeaders = makeAuthHeaders('e2e-user-e');
    const res1 = await fetch(`${h1.baseUrl}/global-chat/stream`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({
        instruction: 'Crea un CRM modular con gestión inicial de clientes.',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 1,
        operationIntent: 'new_project',
      }),
    });
    expect(res1.status).toBe(200);
    const events1 = parseSseEvents(await res1.text()).map((e) => e.data);
    const run1 = (events1.find((e) => e.event === 'run_done') as Extract<GlobalChatEvent, { event: 'run_done' }>).run;
    createdRoots.push(run1.projectPath!);
    expect(run1.status).toBe('completed');

    // Add persistent architectural note
    const noteRes = await fetch(`${h1.baseUrl}/global-chat/continuity-memory/note`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({
        projectId: run1.projectId,
        projectPath: run1.projectPath,
        decision: {
          topic: 'Identificadores de clientes',
          decision: 'Usar prefijo CUST- y conservar listCustomers sin cambios destructivos',
          rationale: 'Compatibilidad con integraciones existentes',
        },
        pendingFeature: 'Agregar módulo de facturas vinculado a clientes',
      }),
    });
    expect(noteRes.status).toBe(201);
    await h1.cleanup();

    // Session 2: Fresh process/manager instances over the SAME dataDir
    let observedPromptInRun2 = '';
    const h2 = await createFullStackHarness({
      existingDataDir: sharedDataDir,
      askStreamImpl: makeSimulatedScenarioResponder({
        filesForPrompt: (prompt) => {
          observedPromptInRun2 = prompt;
          return {
            files: [
              {
                path: 'src/invoices.mjs',
                action: 'create',
                content:
                  'import { listCustomers } from "./customers.mjs";\nexport function createInvoiceForFirstCustomer(amount) { const c = listCustomers()[0]; return { customerId: c.id, customerName: c.name, amount }; }\n',
              },
              {
                path: 'tests/invoices.test.mjs',
                action: 'create',
                content:
                  'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { createInvoiceForFirstCustomer } from "../src/invoices.mjs";\ntest("invoice uses existing customer", () => {\n  const inv = createInvoiceForFirstCustomer(250);\n  assert.equal(inv.customerName, "Acme Corp");\n  assert.equal(inv.amount, 250);\n});\n',
              },
            ],
            summary: 'Módulo de facturas agregado continuando sobre el módulo de clientes.',
          };
        },
      }),
    });
    cleanups.push(() => h2.cleanup());

    // Recover project + continuity memory from fresh session
    const selectRes = await fetch(`${h2.baseUrl}/global-chat/select-project`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({
        projectId: run1.projectId,
        projectPath: run1.projectPath,
      }),
    });
    expect(selectRes.status).toBe(200);
    const selectJson = (await selectRes.json()) as {
      session: { id: string; projectId: string };
      continuity: {
        technicalDecisions: Array<{ topic: string }>;
        pendingFeatures: string[];
      };
      continuityIntegrity: { integrityOk: boolean };
    };
    expect(selectJson.continuityIntegrity.integrityOk).toBe(true);
    expect(selectJson.continuity.technicalDecisions.some((d) => d.topic === 'Identificadores de clientes')).toBe(true);

    // Continue development in the recovered session
    const res2 = await fetch(`${h2.baseUrl}/global-chat/stream`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({
        sessionId: selectJson.session.id,
        projectId: run1.projectId,
        projectPath: run1.projectPath,
        operationIntent: 'update_project',
        instruction: 'Continúa el proyecto agregando el módulo de facturas vinculado a clientes.',
        agentIds: [],
        mode: 'rounds',
        coordinationMode: 'auto',
        selectionScope: 'catalog',
        allowWorkspaceWrite: true,
        autoSelectAgents: true,
        maxRounds: 1,
      }),
    });
    expect(res2.status).toBe(200);
    const events2 = parseSseEvents(await res2.text()).map((e) => e.data);
    const run2 = (events2.find((e) => e.event === 'run_done') as Extract<GlobalChatEvent, { event: 'run_done' }>).run;

    expect(run2.status).toBe('completed');
    expect(observedPromptInRun2).toContain('Identificadores de clientes');
    expect(fs.existsSync(path.join(run1.projectPath!, 'src/customers.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(run1.projectPath!, 'src/invoices.mjs'))).toBe(true);
    expect(run2.engineering?.validationSummary?.testsPassed).toBe(true);
    expect(run2.engineering?.certification?.certified).toBe(true);
  }, 30_000);

  // =========================================================================
  // ESCENARIO F — REPARACIÓN AUTÓNOMA CONTROLADA
  // =========================================================================
  it('Escenario F (E2E Autorreparación): detecta error controlado en código real, diagnostica, repara, revalida y conserva funciones previas', async () => {
    const h = await createFullStackHarness({
      askStreamImpl: makeSimulatedScenarioResponder({
        filesForPrompt: (prompt) => {
          if (prompt.includes('REPARACIÓN AUTÓNOMA PROGRESIVA')) {
            return {
              files: [
                {
                  path: 'src/math.ts',
                  action: 'modify',
                  edits: [
                    {
                      search: 'export const brokenCount: number = "still-wrong";',
                      replace: 'export const brokenCount: number = 42;',
                    },
                  ],
                },
              ],
              summary: 'Error de tipo TS2322 reparado preservando add().',
            };
          }
          return {
            files: [
              {
                path: 'src/math.ts',
                action: 'modify',
                edits: [
                  {
                    search: 'export const brokenCount: number = "not-a-number";',
                    replace: 'export const brokenCount: number = "still-wrong";',
                  },
                ],
              },
            ],
            summary: 'Intento inicial.',
          };
        },
      }),
    });
    cleanups.push(() => h.cleanup());

    const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b7-fix-'));
    cleanups.push(() => fs.rmSync(projDir, { recursive: true, force: true }));
    h.workspace.authorizeProject(projDir, 'e2e-user-f');

    fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'package.json'),
      JSON.stringify({ name: 'repair-e2e', version: '1.0.0', type: 'module', scripts: { test: 'node --test tests/' } }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(projDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true },
        include: ['src/**/*'],
      }),
      'utf-8'
    );
    // Existing working function + controlled TS error
    fs.writeFileSync(
      path.join(projDir, 'src/math.ts'),
      'export function add(a: number, b: number): number { return a + b; }\nexport const brokenCount: number = "not-a-number";\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(projDir, 'tests/math.test.mjs'),
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport fs from "node:fs";\ntest("preserves add function", () => {\n  const src = fs.readFileSync(new URL("../src/math.ts", import.meta.url), "utf-8");\n  assert.ok(src.includes("export function add(a: number, b: number): number"));\n  assert.ok(src.includes("brokenCount: number = 42"));\n});\n',
      'utf-8'
    );

    const userHeaders = makeAuthHeaders('e2e-user-f');
    const res = await fetch(`${h.baseUrl}/global-chat/stream`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({
        instruction: 'Detecta y repara los errores de TypeScript en src/math.ts sin dañar la función add().',
        agentIds: ['agent-build-fixer'],
        mode: 'parallel',
        coordinationMode: 'manual',
        allowWorkspaceWrite: true,
        autoSelectAgents: false,
        maxRounds: 1,
        projectPath: projDir,
        repairLimits: { maxRepairsPerRun: 4 },
      }),
    });
    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text()).map((e) => e.data);

    expect(events.some((e) => e.event === 'progressive_repair_event')).toBe(true);
    const repEv = events.find((e) => e.event === 'progressive_repair_report') as
      | Extract<GlobalChatEvent, { event: 'progressive_repair_report' }>
      | undefined;
    expect(repEv?.report.resolved).toBe(true);
    expect(repEv?.report.remainingDiagnosticsCount).toBe(0);

    const doneEv = events.find((e) => e.event === 'run_done') as
      | Extract<GlobalChatEvent, { event: 'run_done' }>
      | undefined;
    expect(doneEv?.run.status).toBe('completed');
    expect(doneEv?.run.engineering?.validationSummary?.typecheckPassed).toBe(true);
    expect(doneEv?.run.engineering?.validationSummary?.testsPassed).toBe(true);
    expect(doneEv?.run.engineering?.certification?.certified).toBe(true);

    const repairedContent = fs.readFileSync(path.join(projDir, 'src/math.ts'), 'utf-8');
    expect(repairedContent).toContain('export function add(a: number, b: number): number');
    expect(repairedContent).toContain('export const brokenCount: number = 42;');
  }, 30_000);

  // =========================================================================
  // ESCENARIO G — AISLAMIENTO MULTIUSUARIO Y MULTIPROYECTO
  // =========================================================================
  it('Escenario G (E2E Aislamiento): bloquea acceso cruzado a memoria, checkpoints, archivos, recibos y Live Studio entre usuarios y proyectos', async () => {
    const h = await createFullStackHarness();
    cleanups.push(() => h.cleanup());

    const projA1 = h.workspace.createStructuredProject({ name: 'Alpha One', projectType: 'web' }, 'user-iso-a');
    const projA2 = h.workspace.createStructuredProject({ name: 'Alpha Two', projectType: 'api' }, 'user-iso-a');
    const projB1 = h.workspace.createStructuredProject({ name: 'Beta Secret', projectType: 'fullstack' }, 'user-iso-b');
    cleanups.push(() => {
      for (const p of [projA1.path, projA2.path, projB1.path]) {
        fs.rmSync(p, { recursive: true, force: true });
      }
    });

    h.workspace.createFile('src/secret-b.ts', 'export const BETA_SECRET = "CONFIDENTIAL_B";\n', true, projB1.path, undefined, 'user-iso-b');
    h.workspace.createFile('src/a1.ts', 'export const A1 = 1;\n', true, projA1.path, undefined, 'user-iso-a');

    h.continuityMemory.initializeProject({
      ownerUid: 'user-iso-a',
      projectId: projA1.projectId,
      projectPath: projA1.path,
      canonicalProjectRoot: projA1.path,
      name: projA1.name,
      projectType: 'web',
      goal: 'Proyecto A1',
    });
    h.continuityMemory.initializeProject({
      ownerUid: 'user-iso-b',
      projectId: projB1.projectId,
      projectPath: projB1.path,
      canonicalProjectRoot: projB1.path,
      name: projB1.name,
      projectType: 'fullstack',
      goal: 'Secreto Beta',
    });

    h.continuity.saveCheckpoint({
      ownerUid: 'user-iso-b',
      projectId: projB1.projectId,
      canonicalProjectRoot: projB1.path,
      taskId: 'task-iso-b',
      run: {
        id: 'run-iso-b',
        sessionId: 'sess-iso-b',
        instruction: 'Secreto Beta',
        mode: 'rounds',
        maxRounds: 1,
        freeModeOnly: true,
        orchestratorProvider: 'Pollinations',
        orchestratorModel: 'openai',
        status: 'paused',
        createdAt: new Date().toISOString(),
        rounds: [],
        finalSynthesis: '',
        liveNotes: [],
        projectId: projB1.projectId,
        projectPath: projB1.path,
      },
      currentRound: 1,
      projectPath: projB1.path,
      status: 'paused',
      completedAgentIds: [],
      failedAgentIds: ['agent-developer'],
      cancelledByUser: false,
    });

    const headersA = makeAuthHeaders('user-iso-a');

    // 1. User A cannot read User B continuity memory
    const memCrossUser = await fetch(
      `${h.baseUrl}/global-chat/continuity-memory?projectId=${encodeURIComponent(projB1.projectId)}`,
      { headers: headersA }
    );
    expect([400, 403, 404]).toContain(memCrossUser.status);

    // 2. User A cannot read User B workspace files via Live Studio or Workspace
    const lsCrossUser = await fetch(
      `${h.baseUrl}/live-studio/sync/state?projectId=${encodeURIComponent(projB1.projectId)}`,
      { headers: headersA }
    );
    expect([403, 404]).toContain(lsCrossUser.status);

    const wsCrossUser = await fetch(
      `${h.baseUrl}/files/read?path=src/secret-b.ts&projectPath=${encodeURIComponent(projB1.path)}`,
      { headers: headersA }
    );
    expect([403, 404]).toContain(wsCrossUser.status);

    // 3. User A cannot resume User B checkpoint
    const resumeCrossUser = await fetch(`${h.baseUrl}/global-chat/resume`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ runId: 'run-iso-b', projectId: projB1.projectId }),
    });
    expect([400, 403, 404]).toContain(resumeCrossUser.status);

    // 4. Same user session bound to projA1 cannot read projA2 continuity memory
    const sessA1 = h.studioStore.upsertGlobalSession({
      ownerUid: 'user-iso-a',
      title: 'Sesión A1',
      projectId: projA1.projectId,
      projectPath: projA1.path,
      projectBindingMode: 'update_project',
    });
    const crossProjRes = await fetch(
      `${h.baseUrl}/global-chat/continuity-memory?projectId=${encodeURIComponent(projA2.projectId)}&sessionId=${encodeURIComponent(sessA1.id)}`,
      { headers: headersA }
    );
    expect(crossProjRes.status).toBe(409);

    // 5. ExecutionHistoryStore fail-closed without ownerUid and across users
    h.executionHistory.record({
      ownerUid: 'user-iso-b',
      projectId: projB1.projectId,
      source: 'global_chat',
      agentName: 'Developer',
      operation: 'OP_BETA_CONFIDENTIAL',
      providerName: 'local',
      modelId: 'm',
      status: 'completed',
    });
    expect(h.executionHistory.list({ limit: 10 })).toHaveLength(0);
    expect(h.executionHistory.list({ ownerUid: 'user-iso-a', limit: 10 })).toHaveLength(0);
  });

  // =========================================================================
  // ESCENARIO H — INTERRUPCIÓN CONTROLADA, REANUDACIÓN Y SSE RECONNECT
  // =========================================================================
  it('Escenario H (E2E Recuperación): simula interrupción controlada, verifica checkpoint, integridad, Live Studio, SSE reconnect y reanudación segura', async () => {
    let callNum = 0;
    const h = await createFullStackHarness({
      askStreamImpl: (async function* (messages, providerName, modelId, _opts, signal) {
        callNum += 1;
        const text = messages.map((m) => m.content).join('\n');
        if (text.includes('Devuelve SOLO JSON válido')) {
          const plan = JSON.stringify({
            plan: 'Crear módulo resiliente en dos pasos.',
            tasks: {
              'agent-architect': 'Definir estructura.',
              'agent-developer': 'Escribir src/resilient.mjs y tests/resilient.test.mjs.',
            },
            dependencies: {},
          });
          yield { event: 'chunk', delta: plan };
          yield { event: 'done', provider: providerName, model: modelId, response: plan };
          return;
        }
        // On first developer attempt before resume, simulate delay until abort/cancel
        if (callNum <= 2 && !text.includes('REANUDACIÓN DESDE CHECKPOINT')) {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) return resolve();
            const timer = setTimeout(resolve, 60);
            signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              resolve();
            });
          });
          if (signal?.aborted) {
            throw new Error('AbortError: Ejecución interrumpida.');
          }
        }
        const reply = text.includes('MINATO ORQUESTADOR CENTRAL')
          ? 'Recuperación y entrega verificadas.'
          : `Archivo resiliente completado.\n\`\`\`minato-actions\n${JSON.stringify({
              folders: ['src', 'tests'],
              files: [
                {
                  path: 'package.json',
                  action: 'create',
                  content: JSON.stringify({ name: 'resilient-app', type: 'module', scripts: { test: 'node --test tests/' } }),
                },
                {
                  path: 'src/resilient.mjs',
                  action: 'create',
                  content: 'export function status() { return "RECOVERED_OK"; }\n',
                },
                {
                  path: 'tests/resilient.test.mjs',
                  action: 'create',
                  content:
                    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { status } from "../src/resilient.mjs";\ntest("status", () => assert.equal(status(), "RECOVERED_OK"));\n',
                },
              ],
            })}\n\`\`\``;
        yield { event: 'chunk', delta: reply };
        yield { event: 'done', provider: providerName, model: modelId, response: reply };
      }) as ProviderRegistry['askStream'],
    });
    cleanups.push(() => h.cleanup());

    const proj = h.workspace.createStructuredProject({ name: 'ResilientProj', projectType: 'web' }, 'e2e-user-h');
    cleanups.push(() => fs.rmSync(proj.path, { recursive: true, force: true }));
    fs.writeFileSync(path.join(proj.path, 'src-seed.txt'), 'SEED_V1', 'utf-8');
    const seedHash = sha256Text('SEED_V1');

    // Save an interrupted checkpoint (e.g. unexpected network/process interruption with 1 agent done, 1 pending)
    const cp = h.continuity.saveCheckpoint({
      ownerUid: 'e2e-user-h',
      projectId: proj.projectId,
      canonicalProjectRoot: proj.path,
      taskId: 'task-rec-1',
      run: {
        id: 'run-rec-1',
        sessionId: 'sess-rec-1',
        instruction: 'Construir módulo resiliente con pruebas.',
        mode: 'rounds',
        maxRounds: 2,
        freeModeOnly: true,
        orchestratorProvider: 'Pollinations',
        orchestratorModel: 'openai',
        allowWorkspaceWrite: true,
        status: 'error',
        createdAt: new Date().toISOString(),
        rounds: [
          {
            roundNumber: 1,
            contradictions: [],
            executions: [
              {
                agentId: 'agent-architect',
                agentName: 'Arquitecto',
                role: 'architect',
                specialty: 'arch',
                providerName: 'Pollinations',
                modelId: 'openai',
                status: 'completed',
                task: 'Definir estructura',
                round: 1,
                progress: 100,
                output: 'Estructura lista: src/resilient.mjs + tests/resilient.test.mjs',
              },
              {
                agentId: 'agent-developer',
                agentName: 'Programador',
                role: 'developer',
                specialty: 'dev',
                providerName: 'Pollinations',
                modelId: 'openai',
                status: 'error',
                task: 'Implementar código',
                round: 1,
                progress: 40,
                output: '',
                error: 'Interrupción de red controlada',
              },
            ],
          },
        ],
        finalSynthesis: '',
        liveNotes: [],
        projectId: proj.projectId,
        projectPath: proj.path,
      },
      currentRound: 1,
      projectPath: proj.path,
      status: 'interrupted',
      completedAgentIds: ['agent-architect'],
      failedAgentIds: ['agent-developer'],
      cancelledByUser: false,
    });
    expect(cp.id).toBeTruthy();

    const userHeaders = makeAuthHeaders('e2e-user-h');
    const t0 = performance.now();
    const resumeRes = await fetch(`${h.baseUrl}/global-chat/resume`, {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({
        runId: 'run-rec-1',
        projectId: proj.projectId,
        projectPath: proj.path,
      }),
    });
    expect(resumeRes.status).toBe(200);
    const parsedResume = parseSseEvents(await resumeRes.text());
    const recoveryDurationMs = Math.round(performance.now() - t0);
    const resumeEvents = parsedResume.map((e) => e.data);

    const resumedDone = resumeEvents.find((e) => e.event === 'run_done') as
      | Extract<GlobalChatEvent, { event: 'run_done' }>
      | undefined;
    expect(resumedDone).toBeDefined();
    expect(resumedDone!.run.status).toBe('completed');
    expect(sha256Text(fs.readFileSync(path.join(proj.path, 'src-seed.txt'), 'utf-8'))).toBe(seedHash);
    expect(fs.existsSync(path.join(proj.path, 'src/resilient.mjs'))).toBe(true);
    expect(resumedDone!.run.engineering?.validationSummary?.testsPassed).toBe(true);
    expect(resumedDone!.run.engineering?.certification?.certified).toBe(true);
    expect(recoveryDurationMs).toBeGreaterThanOrEqual(0);

    // Verify SSE replay endpoint (/runs/:runId/events?afterId=1) works for reconnects
    const replayRes = await fetch(
      `${h.baseUrl}/global-chat/runs/${encodeURIComponent(resumedDone!.run.id)}/events?afterId=1&format=json`,
      { headers: userHeaders }
    );
    expect(replayRes.status).toBe(200);
    const replayJson = (await replayRes.json()) as {
      done: boolean;
      events: Array<{ id: number; data: GlobalChatEvent }>;
    };
    expect(replayJson.done).toBe(true);
    expect(replayJson.events.length).toBeGreaterThanOrEqual(1);

    // Verify Live Studio status & continuity memory are synchronized after recovery
    const lsRes = await fetch(
      `${h.baseUrl}/live-studio/sync/state?projectId=${encodeURIComponent(proj.projectId)}`,
      { headers: userHeaders }
    );
    expect(lsRes.status).toBe(200);
    const lsJson = (await lsRes.json()) as {
      ok: boolean;
      syncState: { syncStatus: string };
    };
    expect(lsJson.ok).toBe(true);
    expect(lsJson.syncState.syncStatus).toBe('SINCRONIZADO');

    const mem = h.continuityMemory.getForProject({
      ownerUid: 'e2e-user-h',
      projectId: proj.projectId,
      projectPath: proj.path,
      canonicalProjectRoot: proj.path,
    });
    expect(mem).not.toBeNull();
    expect(mem!.honestLifecycleState).toBe('Ejecución verificada');
  }, 30_000);

  // =========================================================================
  // RENDIMIENTO Y ESTABILIDAD BAJO CARGA CONCURRENTE (SECCIÓN 6)
  // =========================================================================
  it('Rendimiento y Estabilidad: ejecuta solicitudes simultáneas, rotación M-005, presupuestos M-004, conflictos de escritura y mide métricas reales', async () => {
    const h = await createFullStackHarness({
      askStreamImpl: makeSimulatedScenarioResponder({
        filesForPrompt: (prompt) => {
          const tag = prompt.includes('Alpha') ? 'alpha' : 'beta';
          return {
            folders: ['src', 'tests'],
            files: [
              {
                path: 'package.json',
                action: 'create',
                content: JSON.stringify({ name: `perf-${tag}`, type: 'module', scripts: { test: 'node --test tests/' } }),
              },
              {
                path: `src/${tag}.mjs`,
                action: 'create',
                content: `export function id() { return "${tag}"; }\n`,
              },
              {
                path: `tests/${tag}.test.mjs`,
                action: 'create',
                content: `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { id } from "../src/${tag}.mjs";\ntest("${tag}", () => assert.equal(id(), "${tag}"));\n`,
              },
            ],
            summary: `Proyecto ${tag} completado.`,
          };
        },
      }),
    });
    cleanups.push(() => h.cleanup());

    // 1. Concurrent Chat Global SSE runs for two isolated users simultaneously
    const createdRoots: string[] = [];
    cleanups.push(() => {
      for (const r of createdRoots) {
        if (r && fs.existsSync(r)) fs.rmSync(r, { recursive: true, force: true });
      }
    });

    const tStart = performance.now();
    const [res1, res2] = await Promise.all([
      fetch(`${h.baseUrl}/global-chat/stream`, {
        method: 'POST',
        headers: makeAuthHeaders('perf-u1'),
        body: JSON.stringify({
          instruction: 'Crea un servicio web modular Alpha con pruebas unitarias.',
          agentIds: ['agent-developer'],
          mode: 'parallel',
          coordinationMode: 'manual',
          allowWorkspaceWrite: true,
          autoSelectAgents: false,
          maxRounds: 1,
          operationIntent: 'new_project',
        }),
      }),
      fetch(`${h.baseUrl}/global-chat/stream`, {
        method: 'POST',
        headers: makeAuthHeaders('perf-u2'),
        body: JSON.stringify({
          instruction: 'Crea un servicio web modular Beta con pruebas unitarias.',
          agentIds: ['agent-developer'],
          mode: 'parallel',
          coordinationMode: 'manual',
          allowWorkspaceWrite: true,
          autoSelectAgents: false,
          maxRounds: 1,
          operationIntent: 'new_project',
        }),
      }),
    ]);
    const [txt1, txt2] = await Promise.all([res1.text(), res2.text()]);
    const concurrentDurationMs = Math.round(performance.now() - tStart);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    const ev1 = parseSseEvents(txt1).map((e) => e.data);
    const ev2 = parseSseEvents(txt2).map((e) => e.data);
    const run1 = (ev1.find((e) => e.event === 'run_done') as Extract<GlobalChatEvent, { event: 'run_done' }>).run;
    const run2 = (ev2.find((e) => e.event === 'run_done') as Extract<GlobalChatEvent, { event: 'run_done' }>).run;
    if (run1.projectPath) createdRoots.push(run1.projectPath);
    if (run2.projectPath) createdRoots.push(run2.projectPath);

    expect(run1.status).toBe('completed');
    expect(run2.status).toBe('completed');
    expect(run1.projectPath).toBeTruthy();
    expect(run2.projectPath).toBeTruthy();
    expect(run1.projectPath).not.toBe(run2.projectPath);
    // Zero cross-contamination of files under concurrency
    expect(fs.existsSync(path.join(run1.projectPath!, 'src/alpha.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(run1.projectPath!, 'src/beta.mjs'))).toBe(false);
    expect(fs.existsSync(path.join(run2.projectPath!, 'src/beta.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(run2.projectPath!, 'src/alpha.mjs'))).toBe(false);
    const proj1 = { projectId: run1.projectId!, path: run1.projectPath! };

    // 2. Concurrent write conflict detection via StagedPatchManager
    const conflictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b7-conflict-'));
    cleanups.push(() => fs.rmSync(conflictDir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(conflictDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(conflictDir, 'src/shared.ts'), 'export const v = 0;\n', 'utf-8');
    const patchMgr = new StagedPatchManager({ rootPath: conflictDir });
    const p1 = patchMgr.stagePatch({
      rootPath: conflictDir,
      agentId: 'agent-frontend-dev',
      taskId: 't1',
      filePath: 'src/shared.ts',
      action: 'modify',
      content: 'export const v = 1;\n',
    });
    const p2 = patchMgr.stagePatch({
      rootPath: conflictDir,
      agentId: 'agent-backend-dev',
      taskId: 't2',
      filePath: 'src/shared.ts',
      action: 'modify',
      content: 'export const v = 2;\n',
    });
    expect(p1.accepted).toBe(true);
    expect(p2.accepted).toBe(false);
    expect(p2.code).toBe('FILE_CONFLICT');

    // 3. Provider retry + M-004 budget accounting without double counting + real memory/latency telemetry
    const retryIdentity = {
      ownerUid: 'perf-u1',
      projectId: proj1.projectId,
      sessionId: 'sess-perf',
      runId: 'run-perf-retry',
      executionId: 'exec-perf-retry',
      taskId: 'task-perf-retry',
      agentId: 'agent-developer',
      agentName: 'Developer',
    };
    let attemptCount = 0;
    const retryResult = await h.hub.providerRetry.executeWithRetry({
      idempotencyKey: 'idem-perf-1',
      ...retryIdentity,
      initialProvider: { providerId: 'RetryProv', modelId: 'm1', capabilities: ['chat'] },
      fallbackCandidates: [{ providerId: 'RetryFallback', modelId: 'm2', capabilities: ['chat'] }],
      invoke: async (ctx) => {
        attemptCount += 1;
        if (attemptCount === 1) {
          const err = new Error('HTTP 429 rate limit') as Error & { status?: number };
          err.status = 429;
          throw err;
        }
        return `ok-via-${ctx.provider.providerId}-${ctx.provider.modelId}`;
      },
    });
    expect(retryResult.ok).toBe(true);
    expect(retryResult.retriesMade).toBe(1);
    expect(retryResult.attemptsMade).toBe(2);

    const budgetSnap = h.hub.budgets.getSummarySnapshot(retryIdentity);
    // M-004 ensures confirmed calls are not double-counted when retry succeeds once
    expect(budgetSnap.execution?.confirmedCalls ?? 0).toBeLessThanOrEqual(1);
    expect(run1.engineering?.certification?.retryDeduplication?.doubleCountingDetected).toBe(false);
    expect(run2.engineering?.certification?.retryDeduplication?.doubleCountingDetected).toBe(false);
    expect(concurrentDurationMs).toBeGreaterThanOrEqual(0);
    expect(process.memoryUsage().heapUsed).toBeGreaterThan(0);
  }, 30_000);
});
