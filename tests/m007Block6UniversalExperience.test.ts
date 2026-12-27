import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { classifyGlobalChatIntent } from '../server/engineering/coordination/globalChatBridge.ts';
import { ErrorIntelligenceVault } from '../server/errorIntelligenceVault.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { LiveStudioJournalStore } from '../server/liveStudioJournal.ts';
import { LiveStudioSyncCoordinator } from '../server/liveStudioSync.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { GlobalOrchestrator } from '../server/orchestrator.ts';
import { planUniversalRouting } from '../server/orchestrator/intelligentRoutingCoordinator.ts';
import { inferProjectBlueprint } from '../server/orchestrator/projectBlueprint.ts';
import {
  computeHonestLifecycleState,
  ProjectContinuityMemoryManager,
} from '../server/orchestrator/projectContinuityMemory.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import { issueSessionToken } from '../server/security.ts';
import { StudioStore } from '../server/studioStore.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createIsolatedHarness() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b6-data-'));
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
  const journal = new LiveStudioJournalStore(dataDir);
  const errorVault = new ErrorIntelligenceVault(dataDir);
  const syncCoordinator = new LiveStudioSyncCoordinator({
    dataDir,
    workspace,
    journal,
    errorVault,
    previewDebounceMs: 30,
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
      continuityMemory,
    }
  );
  orchestrator.setSyncCoordinator(syncCoordinator);
  const mcpManager = new McpClientManager({ dataDir });
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager,
    errorVault,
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

  const createdRoots: string[] = [];

  cleanups.push(() => {
    syncCoordinator.dispose();
    for (const root of createdRoots) {
      if (root && fs.existsSync(root)) {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
    if (prevDataDir === undefined) delete process.env.MINATO_DATA_DIR;
    else process.env.MINATO_DATA_DIR = prevDataDir;
    if (fs.existsSync(dataDir)) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  return {
    dataDir,
    workspace,
    studioStore,
    providers,
    engineering,
    continuity,
    continuityMemory,
    syncCoordinator,
    orchestrator,
    hub,
    createdRoots,
  };
}

async function startTestServer(h: ReturnType<typeof createIsolatedHarness>) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((req, _res, next) => {
    const uidHeader = String(req.headers['x-test-uid'] || '').trim();
    const issued = issueSessionToken('workspace');
    (req as express.Request & { minatoSession?: unknown }).minatoSession = {
      sid: issued.sid,
      uid: uidHeader && uidHeader !== 'local' ? uidHeader : undefined,
      role: issued.role,
      csrfToken: issued.csrfToken,
      exp: issued.expiresAt,
      createdAt: Date.now(),
    };
    next();
  });
  app.use(
    '/api',
    createGlobalChatRouter(
      h.studioStore,
      h.providers,
      h.orchestrator,
      undefined,
      h.hub,
      undefined,
      h.syncCoordinator
    )
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
  );
  return { baseUrl };
}

function authHeaders(uid: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-test-uid': uid,
  };
}

describe('M-007 Bloque 6 — Experiencia Universal de Chat Global y Memoria de Continuidad', () => {
  it('Escenario A: clasifica e inicializa proyectos reales de dominios universales diversos', () => {
    const h = createIsolatedHarness();

    const cases: Array<{
      prompt: string;
      expectedDisplay: string;
      expectedProjectType: string;
      expectedIntent: string;
    }> = [
      {
        prompt: 'Diseña e implementa un simulador educativo de física orbital interactivo',
        expectedDisplay: 'Simulador educativo',
        expectedProjectType: 'web',
        expectedIntent: 'app_creation',
      },
      {
        prompt: 'Crea una plataforma académica con cursos en línea, estudiantes y profesores',
        expectedDisplay: 'Plataforma académica',
        expectedProjectType: 'fullstack',
        expectedIntent: 'app_creation',
      },
      {
        prompt: 'Construye un sistema administrativo de control de inventario y facturación',
        expectedDisplay: 'Sistema administrativo',
        expectedProjectType: 'fullstack',
        expectedIntent: 'app_creation',
      },
      {
        prompt: 'Diseña una base de datos PostgreSQL normalizada con esquema SQL para logística',
        expectedDisplay: 'Base de datos',
        expectedProjectType: 'backend',
        expectedIntent: 'app_creation',
      },
      {
        prompt: 'Crea una experiencia 3D interactiva de museo virtual con Three.js',
        expectedDisplay: 'Experiencia 3D',
        expectedProjectType: 'web',
        expectedIntent: 'app_creation',
      },
      {
        prompt: 'Crea un videojuego arcade espacial con Three.js',
        expectedDisplay: 'Videojuego',
        expectedProjectType: 'web',
        expectedIntent: 'app_creation',
      },
      {
        prompt: 'Desarrolla una API REST segura con Express y Zod',
        expectedDisplay: 'API REST',
        expectedProjectType: 'api',
        expectedIntent: 'app_creation',
      },
    ];

    for (const c of cases) {
      const intent = classifyGlobalChatIntent(c.prompt);
      const bp = inferProjectBlueprint(c.prompt, { isNewStandaloneCreation: true });
      expect(intent.kind).toBe(c.expectedIntent);
      expect(intent.activatesEngineeringPipeline).toBe(true);
      expect(bp.displayType).toBe(c.expectedDisplay);
      expect(bp.projectType).toBe(c.expectedProjectType);
    }

    const simProj = h.workspace.createStructuredProject(
      {
        name: 'OrbitLab Simulador',
        description: 'Simulador educativo de física orbital',
        goal: 'Permitir ajustar masas, velocidades y órbitas en vivo',
        projectType: 'web',
        techStack: ['TypeScript', 'React', 'Canvas', 'Vite'],
      },
      'user-alpha'
    );
    h.createdRoots.push(simProj.path);
    expect(fs.existsSync(simProj.path)).toBe(true);

    const mem = h.continuityMemory.initializeProject({
      ownerUid: 'user-alpha',
      projectId: simProj.projectId,
      projectPath: simProj.path,
      canonicalProjectRoot: simProj.path,
      name: simProj.name,
      projectType: simProj.projectType,
      displayType: 'Simulador educativo',
      description: simProj.description,
      goal: simProj.goal,
      techStack: simProj.techStack,
      filePaths: ['package.json', 'src/App.tsx'],
    });

    expect(mem.honestLifecycleState).toBe('Proyecto creado');
    expect(mem.projectIdentity.projectId).toBe(simProj.projectId);
    expect(mem.integrityDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('Escenario B: persiste y reconstruye memoria de continuidad entre reinicios sin depender del chat visual', () => {
    const h = createIsolatedHarness();
    const proj = h.workspace.createStructuredProject(
      {
        name: 'Acadex LMS',
        description: 'Plataforma académica integral',
        goal: 'Gestionar cursos, alumnos, docentes y evaluaciones',
        projectType: 'fullstack',
        techStack: ['TypeScript', 'React', 'Express', 'Vite'],
      },
      'user-alpha'
    );
    h.createdRoots.push(proj.path);

    h.continuityMemory.recordRunOutcome({
      ownerUid: 'user-alpha',
      projectId: proj.projectId,
      projectPath: proj.path,
      canonicalProjectRoot: proj.path,
      name: proj.name,
      projectType: proj.projectType,
      displayType: 'Plataforma académica',
      sessionId: 'sess-1',
      runId: 'grun-1',
      executionId: 'exec-1',
      instruction: 'Construir módulo de cursos y calificaciones',
      runStatus: 'completed',
      finalSynthesis: 'Módulo de cursos implementado con pruebas iniciales pendientes.',
      agentsUsed: ['agent-architect', 'agent-fullstack', 'agent-qa'],
      touchedFiles: ['src/App.tsx', 'src/courses/CoursesPage.tsx', 'server/courses.ts'],
      allProjectFiles: ['package.json', 'src/App.tsx', 'src/courses/CoursesPage.tsx', 'server/courses.ts'],
      implementedFeatures: ['Listado y creación de cursos'],
      pendingFeatures: ['Publicar rúbrica de calificaciones y exporte CSV'],
      technicalDecisions: [
        {
          topic: 'API REST',
          decision: 'Separar endpoints de cursos y matrícula',
          rationale: 'Evita acoplamiento entre catálogos y estados de inscripción.',
          agentName: 'Arquitecto',
        },
      ],
      knownErrors: [
        {
          signature: 'csv_export_missing',
          message: 'Falta endpoint GET /api/grades/export',
          file: 'server/courses.ts',
          severity: 'warning',
          status: 'open',
        },
      ],
      repairsPerformed: [
        {
          summary: 'Corregida firma del controlador de cursos',
          strategy: 'surgical_patch',
          modifiedFiles: ['server/courses.ts'],
          outcome: 'resolved',
        },
      ],
      testsExecuted: [
        {
          name: 'courses.spec.ts',
          suite: 'Acadex',
          passed: true,
          summary: '4 pruebas de cursos aprobadas',
        },
      ],
      validationResults: {
        status: 'PARTIAL',
        typecheck: 'PASS',
        build: 'PASS',
        tests: 'PASS',
        lint: 'NOT_RUN',
        esbuild: 'PASS',
        pendingValidations: ['Validación pendiente de exportación CSV'],
        summary: 'Parcial: falta módulo CSV',
      },
      certificationVerdict: 'PARTIAL',
      checkpoints: [
        {
          checkpointId: 'cp-acadex-1',
          runId: 'grun-1',
          status: 'completed',
          currentRound: 1,
          maxRounds: 2,
          updatedAt: new Date().toISOString(),
        },
      ],
    });

    // Simulate process restart by instantiating a brand-new manager over the same dataRoot
    const restartedMgr = new ProjectContinuityMemoryManager(h.dataDir);
    const verification = restartedMgr.verifyIntegrity({
      ownerUid: 'user-alpha',
      projectId: proj.projectId,
      projectPath: proj.path,
      canonicalProjectRoot: proj.path,
    });
    expect(verification.ok).toBe(true);
    expect(verification.integrityOk).toBe(true);
    expect(verification.tampered).toBe(false);

    const restored = restartedMgr.getForProject({
      ownerUid: 'user-alpha',
      projectId: proj.projectId,
      projectPath: proj.path,
      canonicalProjectRoot: proj.path,
    });
    expect(restored).not.toBeNull();
    expect(restored!.honestLifecycleState).toBe('Validación pendiente');
    expect(restored!.implementedFeatures).toContain('Listado y creación de cursos');
    expect(restored!.pendingFeatures).toContain('Publicar rúbrica de calificaciones y exporte CSV');
    expect(restored!.technicalDecisions[0]?.decision).toContain('Separar endpoints');
    expect(restored!.repairsPerformed).toHaveLength(1);
    expect(restored!.testsExecuted).toHaveLength(1);
    expect(restored!.availableCheckpoints).toHaveLength(1);

    const resumePrompt = restartedMgr.buildResumeContext({
      ownerUid: 'user-alpha',
      projectId: proj.projectId,
      projectPath: proj.path,
      canonicalProjectRoot: proj.path,
    });
    expect(resumePrompt).toContain('Acadex LMS');
    expect(resumePrompt).toContain('Validación pendiente');
    expect(resumePrompt).toContain('Publicar rúbrica de calificaciones');
    expect(resumePrompt).toContain('Falta endpoint GET /api/grades/export');
  });

  it('Escenario C: aplica aislamiento estricto multiusuario y multiproyecto (M-001/M-006) y bloquea checkpoints ajenos', async () => {
    const h = createIsolatedHarness();
    const { baseUrl } = await startTestServer(h);

    const projA = h.workspace.createStructuredProject(
      { name: 'Proyecto Alpha A', projectType: 'web' },
      'owner-a'
    );
    const projA2 = h.workspace.createStructuredProject(
      { name: 'Proyecto Alpha B', projectType: 'api' },
      'owner-a'
    );
    const projB = h.workspace.createStructuredProject(
      { name: 'Proyecto Beta Secreto', projectType: 'fullstack' },
      'owner-b'
    );
    h.createdRoots.push(projA.path, projA2.path, projB.path);

    h.continuityMemory.initializeProject({
      ownerUid: 'owner-a',
      projectId: projA.projectId,
      projectPath: projA.path,
      canonicalProjectRoot: projA.path,
      name: projA.name,
      projectType: projA.projectType,
      goal: 'Secreto interno de A',
    });
    h.continuityMemory.initializeProject({
      ownerUid: 'owner-b',
      projectId: projB.projectId,
      projectPath: projB.path,
      canonicalProjectRoot: projB.path,
      name: projB.name,
      projectType: projB.projectType,
      goal: 'Secreto confidencial de B',
    });

    // Cross-owner direct read fails closed
    expect(() =>
      h.continuityMemory.getForProject({
        ownerUid: 'owner-a',
        projectId: projB.projectId,
        projectPath: projB.path,
        canonicalProjectRoot: projB.path,
      })
    ).not.toThrow();
    expect(
      h.continuityMemory.getForProject({
        ownerUid: 'owner-a',
        projectId: projB.projectId,
        projectPath: projB.path,
        canonicalProjectRoot: projB.path,
      })
    ).toBeNull();

    // Cross-project path mismatch throws isolation error
    expect(() =>
      h.continuityMemory.getForProject({
        ownerUid: 'owner-a',
        projectId: projA.projectId,
        projectPath: projA2.path,
        canonicalProjectRoot: projA2.path,
      })
    ).toThrow(/Conflicto de aislamiento/i);

    // Owner list isolation
    const listA = h.continuityMemory.listByOwner('owner-a');
    expect(listA.map((m) => m.projectIdentity.projectId)).toEqual([projA.projectId]);

    // Session bound to projA cannot read projA2 continuity via HTTP
    const sessA = h.studioStore.upsertGlobalSession({
      ownerUid: 'owner-a',
      title: 'Sesión A',
      projectId: projA.projectId,
      projectPath: projA.path,
      projectBindingMode: 'update_project',
    });

    const crossSessionRes = await fetch(
      `${baseUrl}/global-chat/continuity-memory?projectId=${encodeURIComponent(projA2.projectId)}&sessionId=${encodeURIComponent(sessA.id)}`,
      { headers: authHeaders('owner-a') }
    );
    expect(crossSessionRes.status).toBe(409);

    // Cross-owner HTTP read denied
    const crossOwnerRes = await fetch(
      `${baseUrl}/global-chat/continuity-memory?projectId=${encodeURIComponent(projB.projectId)}`,
      { headers: authHeaders('owner-a') }
    );
    expect([400, 403, 404]).toContain(crossOwnerRes.status);

    // Foreign checkpoint resume denied by ownerUid AND by mismatched projectId
    h.continuity.saveCheckpoint({
      ownerUid: 'owner-b',
      projectId: projB.projectId,
      canonicalProjectRoot: projB.path,
      taskId: 'task-b-1',
      run: {
        id: 'grun-b-1',
        sessionId: 'sess-b-1',
        instruction: 'Construir módulo B',
        mode: 'rounds',
        maxRounds: 2,
        freeModeOnly: true,
        orchestratorProvider: 'Pollinations',
        orchestratorModel: 'openai',
        status: 'running',
        createdAt: new Date().toISOString(),
        rounds: [],
        finalSynthesis: '',
        liveNotes: [],
        projectId: projB.projectId,
        projectPath: projB.path,
      },
      currentRound: 1,
      projectPath: projB.path,
      status: 'paused',
      completedAgentIds: [],
      failedAgentIds: ['agent-developer'],
      cancelledByUser: false,
    });

    const consume = async (gen: AsyncGenerator<unknown>) => {
      for await (const item of gen) {
        void item;
      }
    };

    await expect(
      consume(
        h.orchestrator.resumeFromCheckpoint('grun-b-1', {
          ownerUid: 'owner-a',
          projectId: projB.projectId,
        })
      )
    ).rejects.toThrow(/otro usuario/i);

    await expect(
      consume(
        h.orchestrator.resumeFromCheckpoint('grun-b-1', {
          ownerUid: 'owner-b',
          projectId: projA.projectId,
        })
      )
    ).rejects.toThrow(/pertenece al proyecto/i);
  });

  it('Escenario D: coordina automáticamente agentes, rutas y Skills sin selección manual del usuario', () => {
    const h = createIsolatedHarness();
    const catalog = h.studioStore.listAgents('user-auto');
    expect(catalog.length).toBe(40);
    expect(h.engineering.skills.list().length).toBe(25);

    const plan = planUniversalRouting({
      ownerUid: 'user-auto',
      instruction:
        'Crea un sistema administrativo full-stack con autenticación por roles, inventario, reportes y pruebas automatizadas',
      allAgents: catalog,
      allowWorkspaceWrite: true,
      selectionScope: 'catalog',
      coordinationMode: 'auto',
      mode: 'rounds',
      budgetManager: h.hub.budgets,
      skillEngine: h.hub.skillEngine,
      skillRegistry: h.engineering.skills,
      dispatcher: h.hub.dispatcher,
    });

    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.catalogInventory.totalAgents).toBe(40);
    expect(plan.catalogInventory.totalRoutes).toBe(40);
    expect(plan.catalogInventory.totalSkills).toBe(25);
    expect(plan.selection.selectedAgents.length).toBeGreaterThanOrEqual(3);
    expect(Object.keys(plan.routeBindings).length).toBe(plan.selection.selectedAgents.length);
    expect(plan.skillRecords.length).toBeGreaterThanOrEqual(1);
  });

  it('Escenario E y F: refleja reparaciones progresivas reales y sincronización Live Studio en continuidad', async () => {
    const h = createIsolatedHarness();
    const { baseUrl } = await startTestServer(h);
    const proj = h.workspace.createStructuredProject(
      { name: 'OpsDesk Admin', projectType: 'fullstack' },
      'user-rep'
    );
    h.createdRoots.push(proj.path);

    // Run 1 leaves an open error and pending validation
    h.continuityMemory.recordRunOutcome({
      ownerUid: 'user-rep',
      projectId: proj.projectId,
      projectPath: proj.path,
      canonicalProjectRoot: proj.path,
      name: proj.name,
      projectType: proj.projectType,
      runId: 'grun-err-1',
      instruction: 'Crear tabla de facturas',
      runStatus: 'error',
      knownErrors: [
        {
          signature: 'TS2322:invoiceTotal',
          message: 'Type string is not assignable to number in src/invoices.ts',
          file: 'src/invoices.ts',
          severity: 'error',
          status: 'open',
        },
      ],
      validationResults: {
        status: 'FAIL',
        typecheck: 'FAIL',
        pendingValidations: ['Corregir error TS2322 en src/invoices.ts'],
        summary: 'Typecheck falló en src/invoices.ts',
      },
    });

    // Live Studio marks synchronized after progressive repair resolves error
    fs.mkdirSync(path.join(proj.path, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(proj.path, 'src', 'invoices.ts'),
      'export const invoiceTotal: number = 120;\n',
      'utf-8'
    );
    const syncState = h.syncCoordinator.recordRunCompleted({
      ownerUid: 'user-rep',
      projectId: proj.projectId,
      projectPath: proj.path,
      runId: 'grun-fix-2',
      executionId: 'grun-fix-2',
      taskId: 'task-fix-2',
      status: 'completed',
      touchedFiles: ['src/invoices.ts'],
      pendingErrors: [],
      validationOk: true,
      summary: 'Reparado TS2322 y validado',
    });

    const updated = h.continuityMemory.recordRunOutcome({
      ownerUid: 'user-rep',
      projectId: proj.projectId,
      projectPath: proj.path,
      canonicalProjectRoot: proj.path,
      name: proj.name,
      projectType: proj.projectType,
      runId: 'grun-fix-2',
      instruction: 'Reparar tipo invoiceTotal',
      runStatus: 'completed',
      touchedFiles: ['src/invoices.ts'],
      allProjectFiles: ['src/invoices.ts'],
      knownErrors: [
        {
          signature: 'TS2322:invoiceTotal',
          message: 'Type string is not assignable to number in src/invoices.ts',
          file: 'src/invoices.ts',
          status: 'resolved',
        },
      ],
      repairsPerformed: [
        {
          summary: 'Ciclo 1 (Fixer): tipado numérico corregido en src/invoices.ts',
          strategy: 'progressive_surgical_repair',
          modifiedFiles: ['src/invoices.ts'],
          outcome: 'resolved',
          runId: 'grun-fix-2',
        },
      ],
      testsExecuted: [
        {
          name: 'invoices.test.ts',
          suite: 'OpsDesk',
          passed: true,
          summary: 'Todas las aserciones pasaron',
        },
      ],
      validationResults: {
        status: 'PASS',
        typecheck: 'PASS',
        build: 'PASS',
        tests: 'PASS',
        esbuild: 'PASS',
        pendingValidations: [],
        summary: 'Validación completa PASS',
      },
      certificationVerdict: 'CERTIFIED',
      liveStudioContext: syncState,
    });

    expect(updated.knownErrors.find((e) => e.signature === 'TS2322:invoiceTotal')?.status).toBe('resolved');
    expect(updated.repairsPerformed).toHaveLength(1);
    expect(updated.liveStudioState.workspaceHash).toBe(syncState.workspaceHash);
    expect(updated.honestLifecycleState).toBe('Proyecto completado');

    // Verify HTTP note + GET continuity
    const noteRes = await fetch(`${baseUrl}/global-chat/continuity-memory/note`, {
      method: 'POST',
      headers: authHeaders('user-rep'),
      body: JSON.stringify({
        projectId: proj.projectId,
        projectPath: proj.path,
        decision: {
          topic: 'Tipado estricto',
          decision: 'Validar totales monetarios en centavos enteros',
          rationale: 'Evita errores de coma flotante',
        },
      }),
    });
    expect(noteRes.status).toBe(201);

    const getRes = await fetch(
      `${baseUrl}/global-chat/continuity-memory?projectId=${encodeURIComponent(proj.projectId)}`,
      { headers: authHeaders('user-rep') }
    );
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as {
      ok: boolean;
      integrity: { ok: boolean; integrityOk: boolean };
      continuity: { technicalDecisions: Array<{ topic: string }> };
    };
    expect(body.ok).toBe(true);
    expect(body.integrity.integrityOk).toBe(true);
    expect(body.continuity.technicalDecisions.some((d) => d.topic === 'Tipado estricto')).toBe(true);
  });

  it('Escenario G: detecta y rechaza (fail-closed) manipulación de la memoria SHA-256 en disco', async () => {
    const h = createIsolatedHarness();
    const { baseUrl } = await startTestServer(h);
    const proj = h.workspace.createStructuredProject(
      { name: 'VaultGuard DB', projectType: 'backend' },
      'user-sec'
    );
    h.createdRoots.push(proj.path);

    h.continuityMemory.initializeProject({
      ownerUid: 'user-sec',
      projectId: proj.projectId,
      projectPath: proj.path,
      canonicalProjectRoot: proj.path,
      name: proj.name,
      projectType: proj.projectType,
      goal: 'Esquema seguro',
    });

    const storageFile = path.join(h.dataDir, 'continuity-memory', 'user-sec', `${proj.projectId}.json`);
    expect(fs.existsSync(storageFile)).toBe(true);
    const raw = JSON.parse(fs.readFileSync(storageFile, 'utf-8')) as Record<string, unknown>;
    raw.honestLifecycleState = 'Proyecto completado';
    fs.writeFileSync(storageFile, JSON.stringify(raw, null, 2), 'utf-8');

    const report = h.continuityMemory.verifyIntegrity({
      ownerUid: 'user-sec',
      projectId: proj.projectId,
      projectPath: proj.path,
      canonicalProjectRoot: proj.path,
    });
    expect(report.ok).toBe(false);
    expect(report.tampered).toBe(true);
    expect(() =>
      h.continuityMemory.getForProject({
        ownerUid: 'user-sec',
        projectId: proj.projectId,
        projectPath: proj.path,
        canonicalProjectRoot: proj.path,
      })
    ).toThrow(/Integridad comprometida/i);

    const getRes = await fetch(
      `${baseUrl}/global-chat/continuity-memory?projectId=${encodeURIComponent(proj.projectId)}`,
      { headers: authHeaders('user-sec') }
    );
    expect(getRes.status).toBe(409);

    const verifyRes = await fetch(`${baseUrl}/global-chat/continuity-memory/verify`, {
      method: 'POST',
      headers: authHeaders('user-sec'),
      body: JSON.stringify({ projectId: proj.projectId, projectPath: proj.path }),
    });
    expect(verifyRes.status).toBe(409);
  });

  it('Escenario H: exige certificación honesta y nunca declara Proyecto completado ante validación parcial o ausente', () => {
    expect(
      computeHonestLifecycleState({
        filesCount: 1,
        hasRunExecuted: false,
      })
    ).toBe('Proyecto creado');

    expect(
      computeHonestLifecycleState({
        filesCount: 0,
        hasRunExecuted: true,
        runStatus: 'running',
      })
    ).toBe('Desarrollo en progreso');

    // Initial files created, but certification is PARTIAL / AI_ONLY_NO_EXECUTION / PENDING_VALIDATION
    expect(
      computeHonestLifecycleState({
        filesCount: 5,
        hasRunExecuted: true,
        runStatus: 'completed',
        certificationVerdict: 'PARTIAL',
        validationOk: null,
      })
    ).toBe('Validación pendiente');

    expect(
      computeHonestLifecycleState({
        filesCount: 5,
        hasRunExecuted: true,
        runStatus: 'completed',
        certificationVerdict: 'AI_ONLY_NO_EXECUTION',
        validationOk: null,
      })
    ).toBe('Validación pendiente');

    expect(
      computeHonestLifecycleState({
        filesCount: 6,
        hasRunExecuted: true,
        runStatus: 'completed',
        certificationVerdict: 'CERTIFIED',
        validationOk: true,
        pendingValidations: ['Faltan pruebas de integración'],
        unresolvedErrorsCount: 0,
      })
    ).toBe('Ejecución verificada');

    expect(
      computeHonestLifecycleState({
        filesCount: 6,
        hasRunExecuted: true,
        runStatus: 'completed',
        certificationVerdict: 'CERTIFIED',
        validationOk: true,
        pendingValidations: [],
        unresolvedErrorsCount: 0,
        buildExecuted: true,
        testsExecuted: true,
      })
    ).toBe('Proyecto completado');

    expect(
      computeHonestLifecycleState({
        filesCount: 6,
        hasRunExecuted: true,
        runStatus: 'error',
        certificationVerdict: 'FAILED',
        validationOk: false,
      })
    ).toBe('Con errores');
  });
});
