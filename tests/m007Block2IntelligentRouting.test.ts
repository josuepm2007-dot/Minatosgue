import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentBudgetManager } from '../server/autonomous/agentBudgetManager.ts';
import { AGENT_SPECIALIZATION_ROUTING } from '../server/autonomous/multiAgentCoordinator.ts';
import { ProviderRetryManager } from '../server/autonomous/providerRetryManager.ts';
import {
  SKILL_VERIFICATION_CONTRACTS,
  SkillExecutionEngine,
} from '../server/autonomous/skillExecutionEngine.ts';
import type { UniversalToolDescriptor } from '../server/autonomous/types.ts';
import type { UniversalExecutionDispatcher } from '../server/autonomous/universalDispatcher.ts';
import { createInitialEngineeringAgents } from '../server/engineering/agents/catalog.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import { evaluateMidRunAdaptation } from '../server/orchestrator/autonomousDirector.ts';
import {
  findCompatibleStandbyReassignment,
  planUniversalRouting,
  recordOrchestratorSkillEvidence,
} from '../server/orchestrator/intelligentRoutingCoordinator.ts';
import { HttpProviderError, ProviderRegistry } from '../server/providers.ts';
import { SmartModelRouter } from '../server/router.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import { StudioStore } from '../server/studioStore.ts';
import type { AgentProfile, ChatMessageInput, GlobalAgentExecution } from '../server/types.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupProviders(tmpDir: string, ownerUid = 'user-a'): ProviderRegistry {
  const usageTracker = new UsageTracker(tmpDir);
  const providers = new ProviderRegistry(usageTracker, tmpDir);
  providers.upsert(
    'Groq',
    {
      type: 'openai_compatible',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'llama-3.3-70b-versatile',
      key: 'test-groq-placeholder-key-000001',
      enabled: true,
      priority: 1,
    },
    ownerUid
  );
  providers.upsert(
    'Gemini',
    {
      type: 'gemini',
      url: 'https://generativelanguage.googleapis.com',
      model: 'gemini-2.5-flash',
      key: 'test-gemini-placeholder-key-000002',
      enabled: true,
      priority: 2,
    },
    ownerUid
  );
  return providers;
}

async function collectRunEvents(
  orchestrator: GlobalOrchestrator,
  input: Parameters<GlobalOrchestrator['runStream']>[0]
): Promise<GlobalChatEvent[]> {
  const events: GlobalChatEvent[] = [];
  for await (const ev of orchestrator.runStream(input)) {
    events.push(ev);
  }
  return events;
}

describe('M-007 Bloque 2 — Enrutamiento Inteligente Universal (40 Agentes + 40 Rutas + 25 Skills)', () => {
  let tmpDir: string;
  let store: StudioStore;
  let workspace: WorkspaceManager;
  let uploads: UploadAnalyzerStore;
  let engineering: MinatoEngineeringCore;
  let budgets: AgentBudgetManager;
  let retryManager: ProviderRetryManager;
  let skillEngine: SkillExecutionEngine;

  beforeEach(() => {
    tmpDir = makeTempDir('minato-m007-b2-');
    store = new StudioStore(tmpDir);
    workspace = new WorkspaceManager();
    uploads = new UploadAnalyzerStore(tmpDir);
    engineering = new MinatoEngineeringCore(tmpDir);
    budgets = new AgentBudgetManager({ dataDir: tmpDir });
    retryManager = new ProviderRetryManager({
      dataDir: tmpDir,
      budgetManager: budgets,
      sleepFn: async () => undefined,
      randomFn: () => 0.5,
      policy: {
        maxAttempts: 2,
        baseDelayMs: 10,
        maxDelayMs: 50,
        circuitFailureThreshold: 3,
        circuitOpenDurationMs: 30_000,
      },
    });
    skillEngine = new SkillExecutionEngine({ skillRegistry: engineering.skills });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('1: preserva exactamente 40 agentes base, 40 rutas 1:1 en AGENT_SPECIALIZATION_ROUTING y 25 Skills activas con contratos', () => {
    const initialAgents = createInitialEngineeringAgents();
    const storeAgents = store.listAgents('user-a');
    const routeKeys = Object.keys(AGENT_SPECIALIZATION_ROUTING);
    const activeSkills = engineering.skills.list({ status: 'active' });
    const contractKeys = Object.keys(SKILL_VERIFICATION_CONTRACTS);

    expect(initialAgents).toHaveLength(40);
    expect(storeAgents).toHaveLength(40);
    expect(routeKeys).toHaveLength(40);
    for (const agent of initialAgents) {
      expect(AGENT_SPECIALIZATION_ROUTING[agent.id]).toBeDefined();
      expect(AGENT_SPECIALIZATION_ROUTING[agent.id].toolId).toBeTruthy();
    }
    expect(activeSkills).toHaveLength(25);
    expect(contractKeys).toHaveLength(25);
    for (const sk of activeSkills) {
      expect(SKILL_VERIFICATION_CONTRACTS[sk.id]).toBeDefined();
    }
  });

  it('2: elimina el límite arbitrario de 8 roles y escala dinámicamente > 8 especialistas en misiones complejas sin activar ciegamente los 40', () => {
    const providers = setupProviders(tmpDir, 'user-a');
    const router = new SmartModelRouter(providers, providers.getUsageTracker()!);
    const complexPrompt =
      'Construye desde cero una plataforma full-stack enterprise con frontend React/Tailwind, backend Express API REST, base de datos SQL con migraciones, autenticación OAuth, escena 3D WebGL Three.js interactiva, auditoría OWASP de seguridad, suite de tests TDD E2E, pipeline CI/CD DevOps y documentación técnica completa.';

    const complexity = router.analyzeRequestComplexity(complexPrompt, {
      allowWorkspaceWrite: true,
    });
    expect(complexity.level).toBe('complex');
    expect(complexity.rationale).toContain('sin límite fijo de 8 roles');

    const plan = planUniversalRouting({
      ownerUid: 'user-a',
      instruction: complexPrompt,
      allAgents: store.listAgents('user-a'),
      allowWorkspaceWrite: true,
      coordinationMode: 'auto',
      budgetManager: budgets,
      skillEngine,
      skillRegistry: engineering.skills,
    });

    expect(plan.ok).toBe(true);
    expect(plan.selection.selectedAgents.length).toBeGreaterThan(8);
    expect(plan.selection.selectedAgents.length).toBeLessThan(40);
    expect(plan.catalogInventory.totalAgents).toBe(40);
    expect(plan.catalogInventory.totalRoutes).toBe(40);
    expect(plan.catalogInventory.totalSkills).toBe(25);
  });

  it('3: tarea simple o consulta directa selecciona exactamente 1 agente óptimo sin sobreasignación', () => {
    const plan = planUniversalRouting({
      ownerUid: 'user-a',
      instruction: '¿Qué diferencia hay entre PUT y PATCH en HTTP?',
      allAgents: store.listAgents('user-a'),
      allowWorkspaceWrite: false,
      coordinationMode: 'auto',
      budgetManager: budgets,
      skillEngine,
      skillRegistry: engineering.skills,
    });

    expect(plan.ok).toBe(true);
    expect(plan.selection.analysis.complexityLevel).toBe('simple');
    expect(plan.selection.selectedAgents).toHaveLength(1);
    expect(Object.keys(plan.routeBindings)).toHaveLength(1);
  });

  it('4: tarea compleja multi-dominio vincula rutas especializadas por dominio y separa productores de verificadores en olas DAG', () => {
    const plan = planUniversalRouting({
      ownerUid: 'user-a',
      instruction:
        'Implementa una aplicación web con API backend Express, esquema SQL, interfaz React/Tailwind, auditoría de seguridad OWASP y pruebas automatizadas Vitest.',
      allAgents: store.listAgents('user-a'),
      allowWorkspaceWrite: true,
      coordinationMode: 'auto',
      budgetManager: budgets,
      skillEngine,
      skillRegistry: engineering.skills,
    });

    expect(plan.ok).toBe(true);
    const bindings = Object.values(plan.routeBindings);
    expect(bindings.some((b) => b.routeTier === 'producer')).toBe(true);
    expect(bindings.some((b) => b.routeTier === 'verifier' || b.routeTier === 'reviewer')).toBe(true);
    expect(bindings.every((b) => b.routeSource === 'catalog_40')).toBe(true);
    expect(plan.selection.dag.waves.length).toBeGreaterThanOrEqual(2);
  });

  it('5: respeta permisos reales excluyendo agentes sin permiso de escritura y rechaza fail-closed si ninguno puede escribir', () => {
    const readOnlyAgents = store
      .listAgents('user-a')
      .filter((a) => !a.canWriteFiles);

    const plan = planUniversalRouting({
      ownerUid: 'user-a',
      instruction: 'Crea src/newModule.ts en el workspace',
      allAgents: readOnlyAgents,
      allowWorkspaceWrite: true,
      requireWriteCapability: true,
      coordinationMode: 'auto',
      budgetManager: budgets,
      skillEngine,
      skillRegistry: engineering.skills,
    });

    expect(plan.ok).toBe(false);
    expect(plan.errorCode).toBe('PERMISSION_DENIED');
    expect(plan.selection.selectedAgents).toHaveLength(0);
  });

  it('6: rechaza fail-closed cuando ningún agente compatible ni herramienta requerida coincide sin inventar fallback falso', () => {
    const plan = planUniversalRouting({
      ownerUid: 'user-a',
      instruction: 'Auditar binario cuántico propietario',
      allAgents: store.listAgents('user-a'),
      allowWorkspaceWrite: false,
      requiredTools: ['cap:non_existent_quantum_tool'],
      coordinationMode: 'auto',
      budgetManager: budgets,
      skillEngine,
      skillRegistry: engineering.skills,
    });

    expect(plan.ok).toBe(false);
    expect(plan.errorCode).toBe('TOOL_UNAVAILABLE');
    expect(plan.selection.selectedAgents).toHaveLength(0);
    expect(plan.rejectionDiagnostics.length).toBeGreaterThanOrEqual(40);
  });

  it('7: en strictToolCheck con herramienta indisponible bloquea agentes/skills dependientes en estado BLOCKED honesto', () => {
    const fakeDispatcher = {
      listTools: (): UniversalToolDescriptor[] => [
        {
          id: 'cap:cross_module_verifier',
          name: 'Cross Module Verifier',
          description: 'Offline',
          engine: 'capability',
          source: 'builtin',
          inputSchemaSummary: '{}',
          outputSchemaSummary: '{}',
          permissions: ['file_read'],
          riskLevel: 'LOW',
          status: 'unavailable',
          available: false,
          readinessState: 'UNAVAILABLE',
          timeoutMs: 1000,
          cancellable: true,
        },
        {
          id: 'cap:truncation_detector',
          name: 'Truncation Detector',
          description: 'Offline',
          engine: 'capability',
          source: 'builtin',
          inputSchemaSummary: '{}',
          outputSchemaSummary: '{}',
          permissions: ['file_read'],
          riskLevel: 'LOW',
          status: 'unavailable',
          available: false,
          readinessState: 'UNAVAILABLE',
          timeoutMs: 1000,
          cancellable: true,
        },
        {
          id: 'cap:dependency_preflight',
          name: 'Dependency Preflight',
          description: 'Offline',
          engine: 'capability',
          source: 'builtin',
          inputSchemaSummary: '{}',
          outputSchemaSummary: '{}',
          permissions: ['file_read'],
          riskLevel: 'LOW',
          status: 'unavailable',
          available: false,
          readinessState: 'UNAVAILABLE',
          timeoutMs: 1000,
          cancellable: true,
        },
      ],
    } as unknown as UniversalExecutionDispatcher;

    const strictRecords = skillEngine.prepareSkillsForExecution({
      ownerUid: 'user-a',
      instruction: 'Verifica tipos TypeScript estrictos e imports cruzados',
      availableTools: fakeDispatcher.listTools('user-a'),
      explicitSkillIds: ['skill-ts-strict-engineering'],
      strictToolCheck: true,
    });
    const tsSkill = strictRecords.find((r) => r.skillId === 'skill-ts-strict-engineering');
    expect(tsSkill).toBeDefined();
    expect(tsSkill?.state).toBe('BLOCKED');

    const plan = planUniversalRouting({
      ownerUid: 'user-a',
      instruction: 'Verifica tipos TypeScript estrictos e imports cruzados',
      allAgents: store.listAgents('user-a').filter((a) => a.id === 'agent-principal-engineer'),
      allowWorkspaceWrite: false,
      strictToolCheck: true,
      coordinationMode: 'auto',
      dispatcher: fakeDispatcher,
      skillEngine,
      skillRegistry: engineering.skills,
    });
    expect(plan.ok).toBe(false);
    expect(plan.errorCode).toBe('TOOL_UNAVAILABLE');
  });

  it('8: asignación pertinente de las 25 Skills entrega cada Skill solo a especialistas relevantes (sin broadcast ciego)', () => {
    const plan = planUniversalRouting({
      ownerUid: 'user-a',
      instruction:
        'Auditoría OWASP de seguridad API Express, escena 3D WebGL Three.js y suite de pruebas TDD Vitest en React/Tailwind.',
      allAgents: store.listAgents('user-a'),
      allowWorkspaceWrite: true,
      coordinationMode: 'auto',
      skillEngine,
      skillRegistry: engineering.skills,
    });

    expect(plan.ok).toBe(true);
    expect(plan.skillRecords.length).toBeGreaterThanOrEqual(3);
    const assignedCounts = Object.values(plan.skillAssignmentsByAgent).map((arr) => arr.length);
    const maxAssignedPerAgent = Math.max(...assignedCounts);
    expect(maxAssignedPerAgent).toBeLessThan(plan.skillRecords.length);

    const securityAgent = plan.selection.selectedAgents.find(
      (a) => a.specializedRole === 'security_engineer' || a.specializedRole === 'appsec_auditor'
    );
    if (securityAgent) {
      expect(plan.skillAssignmentsByAgent[securityAgent.id]).toContain('skill-appsec-owasp-audit');
    }
  });

  it('9: inyección real de Skills vía buildInjectedContext registra estado INJECTED, appliedToAgents y hash SHA-256', () => {
    const plan = planUniversalRouting({
      ownerUid: 'user-a',
      instruction: 'Implementa componente React con TypeScript estricto y Tailwind CSS',
      allAgents: store.listAgents('user-a'),
      allowWorkspaceWrite: true,
      coordinationMode: 'auto',
      skillEngine,
      skillRegistry: engineering.skills,
    });

    const dev = plan.selection.selectedAgents[0];
    const targetIds = plan.skillAssignmentsByAgent[dev.id] || [];
    const recs = plan.skillRecords.filter((r) => targetIds.includes(r.skillId));
    const injectedText = skillEngine.buildInjectedContext(recs, [dev.id]);

    expect(injectedText.length).toBeGreaterThan(30);
    for (const r of recs) {
      expect(r.state).toBe('INJECTED');
      expect(r.appliedToAgents).toContain(dev.id);
      expect(r.instructionsSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(r.injections.some((inj) => inj.agentId === dev.id && inj.validationPassed)).toBe(true);
    }
  });

  it('10: cero falsos positivos — Skill inyectada sin ejecución especializada finaliza como SKIPPED y verifiedUsed=false', () => {
    const records = skillEngine.prepareSkillsForExecution({
      ownerUid: 'user-a',
      instruction: 'Refactorizar componente TypeScript estricto',
      availableTools: [],
      explicitSkillIds: ['skill-ts-strict-engineering'],
      strictToolCheck: false,
    });
    skillEngine.buildInjectedContext(records, ['agent-developer']);
    const finalized = skillEngine.finalizeSkills('user-a', records, { executed: true });

    expect(finalized[0].state).toBe('SKIPPED');
    expect(finalized[0].verifiedUsed).toBe(false);
  });

  it('11: cero falsos positivos — herramientas genéricas (workspace.inspect/read/workflow.status) NO promueven Skill a COMPLETED', () => {
    const records = skillEngine.prepareSkillsForExecution({
      ownerUid: 'user-a',
      instruction: 'Auditar seguridad OWASP de endpoints Express',
      availableTools: [],
      explicitSkillIds: ['skill-appsec-owasp-audit'],
      strictToolCheck: false,
    });
    skillEngine.buildInjectedContext(records, ['agent-appsec-auditor']);

    const promoted = skillEngine.recordSkillEvidence(records, {
      skillId: 'skill-appsec-owasp-audit',
      toolId: 'native:workspace.inspect',
      agentId: 'agent-appsec-auditor',
      operation: 'native:workspace.inspect',
      verified: true,
    });
    expect(promoted).toEqual([]);

    const finalized = skillEngine.finalizeSkills('user-a', records, { executed: true });
    expect(finalized[0].state).toBe('SKIPPED');
    expect(finalized[0].verifiedUsed).toBe(false);
    expect(finalized[0].genericToolsObserved).toContain('native:workspace.inspect');
  });

  it('12: evidencia especializada real (cap:cross_module_verifier / tsc / workspace.test_runner) promueve Skill a COMPLETED con hash SHA-256', () => {
    const records = skillEngine.prepareSkillsForExecution({
      ownerUid: 'user-a',
      instruction: 'Verificar compatibilidad cruzada TypeScript estricto',
      availableTools: [],
      explicitSkillIds: ['skill-ts-strict-engineering'],
      strictToolCheck: false,
    });
    skillEngine.buildInjectedContext(records, ['agent-principal-engineer']);

    const promoted = recordOrchestratorSkillEvidence({
      skillEngine,
      skillRecords: records,
      toolId: 'cap:cross_module_verifier',
      agentId: 'agent-principal-engineer',
      operation: 'validation:cross_module_verifier',
      detail: '0 errores de importación o contratos entre 14 módulos',
      verified: true,
    });
    expect(promoted).toContain('skill-ts-strict-engineering');

    const finalized = skillEngine.finalizeSkills('user-a', records, { executed: true });
    expect(finalized[0].state).toBe('COMPLETED');
    expect(finalized[0].verifiedUsed).toBe(true);
    expect(finalized[0].verificationHash).toMatch(/^[a-f0-9]{24}$/);
  });

  it('13: previene colisiones de escritura paralela agregando arista DAG determinista entre escritores con rutas superpuestas', () => {
    const allAgents = store.listAgents('user-a');
    const backendDev = allAgents.find((a) => a.id === 'agent-backend-dev')!;
    const apiDev = allAgents.find((a) => a.id === 'agent-api-dev')!;

    const plan = planUniversalRouting({
      ownerUid: 'user-a',
      instruction: 'Modifica server/routes/orders.ts y server/routes/orders.ts middleware de validación',
      allAgents,
      explicitPool: [backendDev, apiDev],
      selectionScope: 'selected',
      allowWorkspaceWrite: true,
      coordinationMode: 'auto',
      incrementalMode: false,
      mode: 'rounds',
      skillEngine,
      skillRegistry: engineering.skills,
    });

    expect(plan.ok).toBe(true);
    expect(plan.parallelConflictEdgesAdded).toBeGreaterThanOrEqual(1);
    const waveMap = new Map(plan.selection.memberPlans.map((m) => [m.agentId, m]));
    const first = waveMap.get(backendDev.id)!;
    const second = waveMap.get(apiDev.id)!;
    expect(second.dependsOnAgentIds).toContain(first.agentId);
    expect(second.waveIndex).toBeGreaterThan(first.waveIndex);
  });

  it('14: ejecución DAG secuencial en GlobalOrchestrator garantiza que el revisor reciba la salida real del desarrollador', async () => {
    const providers = setupProviders(tmpDir, 'user-a');
    const callOrder: string[] = [];
    let reviewerPromptSeen = '';

    vi.spyOn(providers, 'askStream').mockImplementation(async function* (
      messages: ChatMessageInput[],
      provider: string
    ) {
      const sys = messages[0]?.content || '';
      const user = messages[1]?.content || '';
      const isAuditor = /Auditor|Revisor|QA/i.test(sys);
      if (isAuditor) {
        callOrder.push('auditor');
        reviewerPromptSeen = user;
      } else {
        callOrder.push('developer');
      }
      const text = isAuditor
        ? 'Revisión verificada: el artefacto del productor cumple contratos.'
        : 'ARTICULO_PRODUCIDO_POR_DEVELOPER_V1: módulo implementado correctamente.';
      yield { event: 'start', provider, model: 'llama-3.3-70b-versatile' };
      yield { event: 'chunk', provider, model: 'llama-3.3-70b-versatile', delta: text };
      yield {
        event: 'done',
        provider,
        model: 'llama-3.3-70b-versatile',
        response: text,
        usage: { inputTokens: 60, outputTokens: 30, totalTokens: 90, source: 'provider_reported' },
      };
    });
    vi.spyOn(providers, 'ask').mockImplementation(async () => ({
      provider: 'Groq',
      model: 'llama-3.3-70b-versatile',
      response: 'Síntesis final coordinada.',
      usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60, source: 'provider_reported' },
    }));

    const orch = new GlobalOrchestrator(providers, store, workspace, uploads, undefined, undefined, {
      engineering,
    });
    orch.setAutonomousControls({
      budgetManager: budgets,
      retryManager,
      skillEngine,
    });

    const dev = store.listAgents('user-a').find((a) => a.id === 'agent-developer')!;
    const auditor = store.listAgents('user-a').find((a) => a.id === 'agent-auditor')!;

    const events = await collectRunEvents(orch, {
      ownerUid: 'user-a',
      instruction: 'Desarrolla un parser JSON seguro y luego audita su contrato sin escribir archivos.',
      agentIds: [dev.id, auditor.id],
      selectionScope: 'selected',
      coordinationMode: 'auto',
      mode: 'rounds',
      maxRounds: 1,
      allowWorkspaceWrite: false,
      allowDuplicate: true,
    });

    expect(callOrder[0]).toBe('developer');
    expect(callOrder).toContain('auditor');
    expect(reviewerPromptSeen).toContain('ARTICULO_PRODUCIDO_POR_DEVELOPER_V1');
    const doneEv = events.find((e) => e.event === 'run_done');
    expect(doneEv?.event === 'run_done' ? doneEv.run.status : '').toBe('completed');
  });

  it('15: reasignación dinámica en vivo ante fallo de agente DAG sustituye por especialista standby compatible y evita bloqueo cascada', async () => {
    const providers = setupProviders(tmpDir, 'user-a');
    const allAgents = store.listAgents('user-a');
    const backendDev = allAgents.find((a) => a.id === 'agent-backend-dev')!;
    const qaEng = allAgents.find((a) => a.id === 'agent-qa-engineer')!;

    // Use a manual task with two selected agents where backend-dev fails transiently with non-recoverable 400 error on its execution
    vi.spyOn(providers, 'askStream').mockImplementation(async function* (
      messages: ChatMessageInput[],
      provider: string
    ) {
      const sys = messages[0]?.content || '';
      if (sys.includes(backendDev.name)) {
        throw new HttpProviderError('Schema payload rejected for backend-dev', 400);
      }
      const response = sys.includes(qaEng.name)
        ? 'QA completado sobre el reemplazo standby.'
        : 'API backend implementada por reemplazo standby compatible.';
      yield { event: 'start', provider, model: 'llama-3.3-70b-versatile' };
      yield { event: 'chunk', provider, model: 'llama-3.3-70b-versatile', delta: response };
      yield {
        event: 'done',
        provider,
        model: 'llama-3.3-70b-versatile',
        response,
        usage: { inputTokens: 50, outputTokens: 25, totalTokens: 75, source: 'provider_reported' },
      };
    });
    vi.spyOn(providers, 'ask').mockImplementation(async () => ({
      provider: 'Groq',
      model: 'llama-3.3-70b-versatile',
      response: 'Síntesis tras reasignación automática.',
      usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50, source: 'provider_reported' },
    }));

    const orch = new GlobalOrchestrator(providers, store, workspace, uploads, undefined, undefined, {
      engineering,
    });
    orch.setAutonomousControls({ budgetManager: budgets, retryManager, skillEngine });

    const events = await collectRunEvents(orch, {
      ownerUid: 'user-a',
      instruction: 'Implementa endpoint REST backend y verifica con QA sin escribir archivos.',
      agentIds: [backendDev.id, qaEng.id],
      selectionScope: 'selected',
      coordinationMode: 'auto',
      mode: 'rounds',
      maxRounds: 1,
      allowWorkspaceWrite: false,
      allowDuplicate: true,
    });

    const reassignEv = events.find(
      (e) => e.event === 'team_adapted' && e.adaptation.action === 'reassigned'
    );
    expect(reassignEv).toBeDefined();
    if (reassignEv?.event === 'team_adapted') {
      expect(reassignEv.adaptation.replacedAgentId).toBe(backendDev.id);
      expect(reassignEv.adaptation.agentId).not.toBe(backendDev.id);
    }

    const doneEv = events.find((e) => e.event === 'run_done');
    expect(doneEv?.event).toBe('run_done');
    if (doneEv?.event === 'run_done') {
      const qaExec = doneEv.run.rounds[0].executions.find((ex) => ex.agentId === qaEng.id);
      expect(qaExec?.status).toBe('completed');
    }
  });

  it('16: cuando un nodo crítico falla y NO existe ningún standby compatible (deshabilitados), bloquea dependientes con estado blocked honesto', async () => {
    const providers = setupProviders(tmpDir, 'user-a');
    // Disable every agent except agent-backend-dev and agent-qa-engineer so zero standby candidates exist!
    const kept = new Set(['agent-backend-dev', 'agent-qa-engineer']);
    for (const ag of store.listAgents('user-a')) {
      if (!kept.has(ag.id)) {
        store.upsertAgent({ ...ag, enabled: false }, 'user-a');
      }
    }

    vi.spyOn(providers, 'askStream').mockImplementation(async function* () {
      throw new HttpProviderError('Hard failure without standby', 400);
    });
    vi.spyOn(providers, 'ask').mockImplementation(async () => ({
      provider: 'Groq',
      model: 'llama-3.3-70b-versatile',
      response: 'Síntesis parcial con dependencia bloqueada.',
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30, source: 'provider_reported' },
    }));

    const orch = new GlobalOrchestrator(providers, store, workspace, uploads, undefined, undefined, {
      engineering,
    });
    orch.setAutonomousControls({ budgetManager: budgets, retryManager, skillEngine });

    const events = await collectRunEvents(orch, {
      ownerUid: 'user-a',
      instruction: 'Implementa endpoint backend y luego ejecútale QA sin escribir archivos.',
      agentIds: ['agent-backend-dev', 'agent-qa-engineer'],
      selectionScope: 'selected',
      coordinationMode: 'auto',
      mode: 'rounds',
      maxRounds: 1,
      allowWorkspaceWrite: false,
      allowDuplicate: true,
    });

    const reassignEv = events.find(
      (e) => e.event === 'team_adapted' && e.adaptation.action === 'reassigned'
    );
    expect(reassignEv).toBeUndefined();

    const doneEv = events.find((e) => e.event === 'run_done');
    expect(doneEv?.event).toBe('run_done');
    if (doneEv?.event === 'run_done') {
      const qaExec = doneEv.run.rounds[0].executions.find((ex) => ex.agentId === 'agent-qa-engineer');
      expect(qaExec?.status).toBe('blocked');
      expect(qaExec?.blockedByAgentIds).toContain('agent-backend-dev');
    }
  });

  it('17: adaptación dinámica en vivo (evaluateMidRunAdaptation) recluta especialista ante nota en vivo o error de auditoría', () => {
    const allAgents = store.listAgents('user-a');
    const devExec: GlobalAgentExecution = {
      agentId: 'agent-developer',
      agentName: 'Full-Stack Developer',
      role: 'developer',
      specialty: 'Fullstack',
      providerName: 'Groq',
      modelId: 'llama-3.3-70b-versatile',
      status: 'completed',
      task: 'Implementar endpoints',
      round: 1,
      waveIndex: 0,
      progress: 100,
      output: 'Implementado.',
    };

    const adaptation = evaluateMidRunAdaptation({
      allAgents,
      activeAgentIds: new Set(['agent-developer']),
      completedExecutions: [devExec],
      pendingAgents: [],
      liveNotes: [
        {
          id: 'note-1',
          role: 'user',
          content: 'Por favor agrega validación de seguridad OWASP y auditoría de secretos',
          createdAt: new Date().toISOString(),
        },
      ],
      roundNumber: 1,
      currentWaveIndex: 0,
      hadAuditorErrors: true,
      contradictions: [],
      allowWorkspaceWrite: false,
      incrementalMode: false,
    });

    expect(adaptation.recruit.length).toBeGreaterThanOrEqual(1);
    expect(adaptation.events.some((ev) => ev.action === 'recruited')).toBe(true);
  });

  it('18: integración M-004 ECONOMY vs QUALITY acota agentes en ECONOMY y prioriza proveedores gratuitos en SmartModelRouter', () => {
    const providers = setupProviders(tmpDir, 'user-a');
    const router = new SmartModelRouter(providers, providers.getUsageTracker()!);

    budgets.setMode('user-a', 'ECONOMY', undefined, 'proj-eco');
    const ecoPlan = planUniversalRouting({
      ownerUid: 'user-a',
      projectId: 'proj-eco',
      instruction:
        'Construye plataforma full-stack enterprise con frontend React, backend API, base de datos SQL, seguridad OWASP y testing E2E.',
      allAgents: store.listAgents('user-a'),
      allowWorkspaceWrite: true,
      coordinationMode: 'auto',
      budgetManager: budgets,
      skillEngine,
      skillRegistry: engineering.skills,
    });

    budgets.setMode('user-b', 'QUALITY', undefined, 'proj-qual');
    const qualPlan = planUniversalRouting({
      ownerUid: 'user-b',
      projectId: 'proj-qual',
      instruction:
        'Construye plataforma full-stack enterprise con frontend React, backend API, base de datos SQL, seguridad OWASP y testing E2E.',
      allAgents: store.listAgents('user-b'),
      allowWorkspaceWrite: true,
      coordinationMode: 'auto',
      budgetManager: budgets,
      skillEngine,
      skillRegistry: engineering.skills,
    });

    expect(ecoPlan.ok).toBe(true);
    expect(ecoPlan.budgetMode).toBe('ECONOMY');
    expect(ecoPlan.preferFreeProviders).toBe(true);
    expect(qualPlan.budgetMode).toBe('QUALITY');
    expect(ecoPlan.selection.selectedAgents.length).toBeLessThan(qualPlan.selection.selectedAgents.length);

    const assigned = router.assignModelsForRun({
      agents: ecoPlan.selection.selectedAgents,
      coordinationMode: 'auto',
      instruction: 'Tarea ECONOMY',
      estimatedContextChars: 500,
      freeModeOnly: false,
      allowPaid: true,
      fallbackProvider: 'Groq',
      preferFreeProviders: ecoPlan.preferFreeProviders,
      budgetMode: ecoPlan.budgetMode,
      ownerUid: 'user-a',
    });
    expect(assigned[0].reason).toContain('perfil budget');
  });

  it('19: rechazo pre-flight fail-closed en planUniversalRouting y GlobalOrchestrator cuando presupuesto M-004 está agotado', async () => {
    budgets.setMode('user-a', 'CUSTOM', { maxExecutionTokens: 256, maxExecutionCalls: 1 }, 'proj-exhausted');
    budgets.settleUsage({
      identity: {
        ownerUid: 'user-a',
        projectId: 'proj-exhausted',
        sessionId: 'sess-ex',
        runId: 'run-ex',
        executionId: 'run-ex',
        agentId: 'agent-analyst',
      },
      reportedUsage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
      callStatus: 'completed',
    });

    const previewPlan = planUniversalRouting({
      ownerUid: 'user-a',
      projectId: 'proj-exhausted',
      sessionId: 'sess-ex',
      runId: 'run-ex',
      executionId: 'run-ex',
      instruction: 'Analiza el proyecto',
      allAgents: store.listAgents('user-a'),
      allowWorkspaceWrite: false,
      coordinationMode: 'auto',
      budgetManager: budgets,
    });
    expect(previewPlan.ok).toBe(false);
    expect(previewPlan.errorCode).toBe('BUDGET_EXHAUSTED');

    const providers = setupProviders(tmpDir, 'user-a');
    const streamSpy = vi.spyOn(providers, 'askStream');
    const orch = new GlobalOrchestrator(providers, store, workspace, uploads, undefined, undefined, {
      engineering,
    });
    orch.setAutonomousControls({ budgetManager: budgets, retryManager, skillEngine });

    // Register real project in workspace and exhaust project scope directly so any new runId in same projectId is blocked pre-flight
    const projEx2 = workspace.createStructuredProject({ name: 'Exhausted Budget Proj' }, 'user-a');
    budgets.setMode('user-a', 'CUSTOM', { maxProjectTokens: 256, maxProjectCalls: 1 }, projEx2.projectId);
    budgets.settleUsage({
      identity: {
        ownerUid: 'user-a',
        projectId: projEx2.projectId,
        sessionId: 'sess-other',
        runId: 'run-prev',
        executionId: 'run-prev',
        agentId: 'agent-analyst',
      },
      reportedUsage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
      callStatus: 'completed',
    });

    await expect(
      collectRunEvents(orch, {
        ownerUid: 'user-a',
        projectId: projEx2.projectId,
        projectPath: projEx2.path,
        operationIntent: 'update_project',
        instruction: 'Genera resumen',
        agentIds: ['agent-analyst'],
        selectionScope: 'selected',
        coordinationMode: 'auto',
        mode: 'parallel',
        maxRounds: 1,
        allowWorkspaceWrite: false,
      })
    ).rejects.toThrow(/Presupuesto/i);
    expect(streamSpy).not.toHaveBeenCalled();
  });

  it('20: integración M-004 + M-005 en GlobalOrchestrator recupera fallo transitorio 503 con 1 sola liquidación de tokens', async () => {
    const providers = setupProviders(tmpDir, 'user-a');
    let agentStreamAttempts = 0;
    let totalStreamCalls = 0;

    vi.spyOn(providers, 'askStream').mockImplementation(async function* (messages, provider) {
      totalStreamCalls += 1;
      const sys = messages[0]?.content || '';
      const isAgentCall = /Analyst|Requirements/i.test(sys);
      if (isAgentCall) {
        agentStreamAttempts += 1;
        if (agentStreamAttempts === 1) {
          throw new HttpProviderError('Transient 503 overload', 503);
        }
        yield { event: 'start', provider, model: 'llama-3.3-70b-versatile' };
        yield { event: 'chunk', provider, model: 'llama-3.3-70b-versatile', delta: 'Recuperado' };
        yield {
          event: 'done',
          provider,
          model: 'llama-3.3-70b-versatile',
          response: 'Recuperado',
          usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60, source: 'provider_reported' },
        };
        return;
      }

      yield { event: 'start', provider, model: 'llama-3.3-70b-versatile' };
      yield { event: 'chunk', provider, model: 'llama-3.3-70b-versatile', delta: 'Síntesis recuperada.' };
      yield {
        event: 'done',
        provider,
        model: 'llama-3.3-70b-versatile',
        response: 'Síntesis recuperada.',
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30, source: 'provider_reported' },
      };
    });
    vi.spyOn(providers, 'ask').mockImplementation(async () => ({
      provider: 'Groq',
      model: 'llama-3.3-70b-versatile',
      response: 'Síntesis recuperada.',
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30, source: 'provider_reported' },
    }));

    const orch = new GlobalOrchestrator(providers, store, workspace, uploads, undefined, undefined, {
      engineering,
    });
    orch.setAutonomousControls({ budgetManager: budgets, retryManager, skillEngine });

    const projRetry = workspace.createStructuredProject({ name: 'Retry Recovery Proj' }, 'user-a');
    const events = await collectRunEvents(orch, {
      ownerUid: 'user-a',
      projectId: projRetry.projectId,
      projectPath: projRetry.path,
      operationIntent: 'update_project',
      instruction: 'Explica qué es un índice B-Tree',
      agentIds: ['agent-analyst'],
      selectionScope: 'selected',
      coordinationMode: 'auto',
      mode: 'parallel',
      maxRounds: 1,
      allowWorkspaceWrite: false,
      allowDuplicate: true,
    });

    expect(agentStreamAttempts).toBe(2);
    expect(totalStreamCalls).toBe(3);
    const doneEv = events.find((e) => e.event === 'run_done');
    expect(doneEv?.event === 'run_done' ? doneEv.run.status : '').toBe('completed');
    const snap = budgets.getSummarySnapshot({
      ownerUid: 'user-a',
      projectId: projRetry.projectId,
    });
    // 1 recovered agent call (60 tokens) + 1 orchestrator synthesis call (30 tokens) = 90 tokens, zero double counting
    expect(snap.totals.confirmedTokens).toBe(90);
    expect(snap.totals.reservedTokens).toBe(0);
  });

  it('21: aislamiento estricto M-001 entre usuarios — presupuesto agotado y agente custom #41 de user-a nunca afectan a user-b', () => {
    const customAgentA: AgentProfile = {
      id: 'agent-custom-secret-a',
      name: 'User A Private Custom',
      role: 'custom',
      specializedRole: 'custom',
      domain: 'backend',
      specialty: 'Privado de User A',
      providerName: 'Groq',
      modelId: 'llama-3.3-70b-versatile',
      systemInstructions: 'Solo User A',
      allowedTools: ['workspace_read'],
      canWriteFiles: false,
      color: '#ff0000',
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    store.upsertAgent(customAgentA, 'user-a');

    budgets.setMode('user-a', 'CUSTOM', { maxProjectTokens: 256, maxProjectCalls: 1 }, 'shared-name-proj');
    budgets.settleUsage({
      identity: {
        ownerUid: 'user-a',
        projectId: 'shared-name-proj',
        runId: 'run-ua',
        executionId: 'run-ua',
        agentId: 'agent-analyst',
      },
      reportedUsage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
      callStatus: 'completed',
    });

    const planA = planUniversalRouting({
      ownerUid: 'user-a',
      projectId: 'shared-name-proj',
      instruction: 'Analiza el sistema',
      allAgents: store.listAgents('user-a'),
      allowWorkspaceWrite: false,
      coordinationMode: 'auto',
      budgetManager: budgets,
    });
    const agentsB = store.listAgents('user-b');
    const planB = planUniversalRouting({
      ownerUid: 'user-b',
      projectId: 'shared-name-proj',
      instruction: 'Analiza el sistema',
      allAgents: agentsB,
      allowWorkspaceWrite: false,
      coordinationMode: 'auto',
      budgetManager: budgets,
    });

    expect(planA.ok).toBe(false);
    expect(planA.errorCode).toBe('BUDGET_EXHAUSTED');
    expect(planB.ok).toBe(true);
    expect(agentsB.some((a) => a.id === 'agent-custom-secret-a')).toBe(false);
    expect(agentsB).toHaveLength(40);
  });

  it('22: aislamiento estricto M-001 entre proyectos — presupuesto agotado en project-a bloquea solo project-a y permite project-b', () => {
    budgets.setMode('user-a', 'CUSTOM', { maxProjectTokens: 256, maxProjectCalls: 1 }, 'project-a');
    budgets.settleUsage({
      identity: {
        ownerUid: 'user-a',
        projectId: 'project-a',
        runId: 'run-pa',
        executionId: 'run-pa',
        agentId: 'agent-analyst',
      },
      reportedUsage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
      callStatus: 'completed',
    });

    const planProjA = planUniversalRouting({
      ownerUid: 'user-a',
      projectId: 'project-a',
      instruction: 'Explica la arquitectura',
      allAgents: store.listAgents('user-a'),
      allowWorkspaceWrite: false,
      coordinationMode: 'auto',
      budgetManager: budgets,
    });
    const planProjB = planUniversalRouting({
      ownerUid: 'user-a',
      projectId: 'project-b',
      instruction: 'Explica la arquitectura',
      allAgents: store.listAgents('user-a'),
      allowWorkspaceWrite: false,
      coordinationMode: 'auto',
      budgetManager: budgets,
    });

    expect(planProjA.ok).toBe(false);
    expect(planProjA.errorCode).toBe('BUDGET_EXHAUSTED');
    expect(planProjB.ok).toBe(true);
  });

  it('23: compatibilidad SSE de routing_assignments y trazabilidad completa en run.engineering (40/40/25 + skillExecutions)', async () => {
    const providers = setupProviders(tmpDir, 'user-a');
    vi.spyOn(providers, 'askStream').mockImplementation(async function* (_msgs, provider) {
      yield { event: 'start', provider, model: 'llama-3.3-70b-versatile' };
      yield { event: 'chunk', provider, model: 'llama-3.3-70b-versatile', delta: 'OK' };
      yield {
        event: 'done',
        provider,
        model: 'llama-3.3-70b-versatile',
        response: 'OK',
        usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45, source: 'provider_reported' },
      };
    });
    vi.spyOn(providers, 'ask').mockImplementation(async () => ({
      provider: 'Groq',
      model: 'llama-3.3-70b-versatile',
      response: 'Síntesis completa.',
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30, source: 'provider_reported' },
    }));

    const orch = new GlobalOrchestrator(providers, store, workspace, uploads, undefined, undefined, {
      engineering,
    });
    orch.setAutonomousControls({ budgetManager: budgets, retryManager, skillEngine });

    const events = await collectRunEvents(orch, {
      ownerUid: 'user-a',
      instruction: 'Audita seguridad OWASP de una API Express sin modificar disco.',
      agentIds: ['agent-appsec-auditor'],
      selectionScope: 'selected',
      coordinationMode: 'auto',
      mode: 'parallel',
      maxRounds: 1,
      allowWorkspaceWrite: false,
      allowDuplicate: true,
    });

    const routingEv = events.find((e) => e.event === 'routing_assignments');
    expect(routingEv?.event).toBe('routing_assignments');
    if (routingEv?.event === 'routing_assignments') {
      expect(routingEv.assignments.length).toBe(1);
      expect(routingEv.routingCatalogStats).toEqual({
        totalAgents: 40,
        totalRoutes: 40,
        totalSkills: 25,
      });
      expect(routingEv.routeBindings?.['agent-appsec-auditor']?.routeToolId).toBe(
        AGENT_SPECIALIZATION_ROUTING['agent-appsec-auditor'].toolId
      );
    }

    const doneEv = events.find((e) => e.event === 'run_done');
    expect(doneEv?.event).toBe('run_done');
    if (doneEv?.event === 'run_done') {
      expect(doneEv.run.engineering?.routingCatalogStats).toEqual({
        totalAgents: 40,
        totalRoutes: 40,
        totalSkills: 25,
      });
      expect(doneEv.run.engineering?.routeAssignments?.length).toBe(1);
      expect(Array.isArray(doneEv.run.engineering?.skillExecutions)).toBe(true);
    }
  });

  it('24: endpoint HTTP POST /api/global-chat/routing-preview usa planUniversalRouting (retorna routeBindings, preparedSkills, 40/40/25 y 429 si presupuesto agotado)', async () => {
    const providers = setupProviders(tmpDir, 'local');
    const orch = new GlobalOrchestrator(providers, store, workspace, uploads, undefined, undefined, {
      engineering,
    });
    orch.setAutonomousControls({ budgetManager: budgets, retryManager, skillEngine });

    const app = express();
    app.use(express.json());
    app.use('/api', createGlobalChatRouter(store, providers, orch));

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const port = (server.address() as AddressInfo).port;
      const okRes = await fetch(`http://127.0.0.1:${port}/api/global-chat/routing-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction: 'Construye API Express con seguridad OWASP y pruebas Vitest',
          projectId: 'proj-preview',
          allowWorkspaceWrite: true,
          coordinationMode: 'auto',
        }),
      });
      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as Record<string, unknown>;
      expect(okBody.ok).toBe(true);
      expect(okBody.routingCatalogStats).toEqual({
        totalAgents: 40,
        enabledAgents: 40,
        budgetEligibleAgents: 40,
        totalRoutes: 40,
        totalSkills: 25,
      });
      expect(okBody.routeBindings).toBeDefined();
      expect(Array.isArray(okBody.preparedSkills)).toBe(true);

      // Exhaust project budget for default 'local' owner and verify HTTP 429 fail-closed
      budgets.setMode('local', 'CUSTOM', { maxProjectTokens: 256, maxProjectCalls: 1 }, 'proj-preview');
      budgets.settleUsage({
        identity: {
          ownerUid: 'local',
          projectId: 'proj-preview',
          runId: 'run-prev-exhaust',
          executionId: 'run-prev-exhaust',
          agentId: 'agent-analyst',
        },
        reportedUsage: { inputTokens: 250, outputTokens: 50, totalTokens: 300 },
        callStatus: 'completed',
      });

      const blockedRes = await fetch(`http://127.0.0.1:${port}/api/global-chat/routing-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction: 'Construye API Express con seguridad OWASP',
          projectId: 'proj-preview',
          allowWorkspaceWrite: true,
          coordinationMode: 'auto',
        }),
      });
      expect(blockedRes.status).toBe(429);
      const blockedBody = (await blockedRes.json()) as Record<string, unknown>;
      expect(blockedBody.errorCode).toBe('BUDGET_EXHAUSTED');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('25: GlobalOrchestrator expone y reutiliza las mismas instancias compartidas (budgetManager, retryManager, skillEngine, dispatcher) y conserva compatibilidad sin dispatcher', () => {
    const providers = setupProviders(tmpDir, 'user-a');
    const orch = new GlobalOrchestrator(providers, store, workspace, uploads, undefined, undefined, {
      engineering,
    });
    const fakeDispatcher = {
      listTools: () => [],
    } as unknown as UniversalExecutionDispatcher;

    orch.setAutonomousControls({
      budgetManager: budgets,
      retryManager,
      skillEngine,
      dispatcher: fakeDispatcher,
    });

    const controls = orch.getAutonomousControls();
    expect(controls.budgetManager).toBe(budgets);
    expect(controls.retryManager).toBe(retryManager);
    expect(controls.skillEngine).toBe(skillEngine);
    expect(controls.dispatcher).toBe(fakeDispatcher);

    // Works cleanly with custom SkillRegistry without duplication
    const standaloneRegistry = new SkillRegistry();
    expect(standaloneRegistry.list({ status: 'active' })).toHaveLength(25);
  });
});
