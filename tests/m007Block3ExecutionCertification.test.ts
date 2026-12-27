import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentTools } from '../server/agent.ts';
import { AgentBudgetManager } from '../server/autonomous/agentBudgetManager.ts';
import { ExecutionVerifier } from '../server/autonomous/executionVerifier.ts';
import { canDeclarePipelineSucceeded } from '../server/autonomous/pipelineSemantics.ts';
import { ProviderRetryManager } from '../server/autonomous/providerRetryManager.ts';
import { SkillExecutionEngine } from '../server/autonomous/skillExecutionEngine.ts';
import type { SkillExecutionRecord, UniversalToolDescriptor } from '../server/autonomous/types.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { runLayeredValidation } from '../server/engineering/coordination/integrityInventory.ts';
import { runTypeScriptCheckStage } from '../server/engineering/coordination/stageValidators.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import {
  ExecutionCertificationBridge,
  type CertifyOrchestratorRunInput,
} from '../server/orchestrator/executionCertificationBridge.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import {
  CSRF_COOKIE_NAME,
  issueSessionToken,
  requireApiSession,
  SESSION_COOKIE_NAME,
} from '../server/security.ts';
import { StudioStore } from '../server/studioStore.ts';
import type { GlobalAgentExecution, GlobalChatRun, TeamAdaptationEvent } from '../server/types.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { SANDBOX_ROOT, WorkspaceManager } from '../server/workspace.ts';

function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
}

function makeAgentExecution(
  agentId: string,
  agentName: string,
  role: GlobalAgentExecution['role'],
  overrides: Partial<GlobalAgentExecution> = {}
): GlobalAgentExecution {
  return {
    agentId,
    agentName,
    role,
    specialty: `${role} specialty`,
    providerName: 'Pollinations',
    modelId: 'openai',
    status: 'completed',
    task: `Execute ${role} task`,
    round: 1,
    progress: 100,
    output: 'Tarea procesada.',
    toolLogs: [],
    touchedFiles: [],
    ...overrides,
  };
}

function createTempProjectEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b3-data-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b3-ws-'));
  const prevData = process.env.MINATO_DATA_DIR;
  process.env.MINATO_DATA_DIR = dataDir;

  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker);
  const studioStore = new StudioStore(dataDir);
  const ws = new WorkspaceManager();
  ws.authorizeProject(wsDir);
  const uploadStore = new UploadAnalyzerStore();
  const engineering = new MinatoEngineeringCore(dataDir);
  const verifier = new ExecutionVerifier();
  const budgetManager = new AgentBudgetManager();
  const retryManager = new ProviderRetryManager();
  const skillRegistry = new SkillRegistry();
  const skillEngine = new SkillExecutionEngine({ skillRegistry });

  const orchestrator = new GlobalOrchestrator(
    providers,
    studioStore,
    ws,
    uploadStore,
    tracker,
    undefined,
    { engineering }
  );
  orchestrator.setAutonomousControls({
    verifier,
    budgetManager,
    retryManager,
    skillEngine,
  });

  const cleanup = () => {
    if (prevData === undefined) delete process.env.MINATO_DATA_DIR;
    else process.env.MINATO_DATA_DIR = prevData;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  };

  return {
    dataDir,
    wsDir,
    tracker,
    providers,
    studioStore,
    ws,
    engineering,
    verifier,
    budgetManager,
    retryManager,
    skillRegistry,
    skillEngine,
    orchestrator,
    bridge: new ExecutionCertificationBridge(verifier),
    cleanup,
  };
}

function buildPassingValidationSummary(
  projectPath: string,
  overrides: Partial<NonNullable<GlobalChatRun['engineering']>['validationSummary']> = {}
): NonNullable<GlobalChatRun['engineering']>['validationSummary'] {
  return {
    ok: true,
    dependencyStatus: 'ok',
    missingPackages: [],
    crossModuleOk: true,
    crossModuleIssues: 0,
    webglOk: true,
    webglCheckedFiles: 0,
    testsExecuted: false,
    testsPassed: null,
    typecheckExecuted: false,
    typecheckPassed: null,
    lintExecuted: false,
    lintPassed: null,
    buildExecuted: false,
    buildPassed: null,
    esbuildOk: null,
    projectPath,
    repairAttempts: 0,
    liveStudioReady: false,
    ...overrides,
  };
}

function makeAvailableDescriptors(): UniversalToolDescriptor[] {
  return [
    {
      id: 'native:workspace.write',
      name: 'Workspace Write',
      description: 'Write authorized workspace file',
      category: 'workspace',
      sourceEngine: 'native_files',
      riskLevel: 'CONTROLLED',
      effectLevel: 'CONTROLLED_LOCAL',
      intentClass: 'MUTATION',
      available: true,
      readinessState: 'READY',
    },
    {
      id: 'native:workspace.read',
      name: 'Workspace Read',
      description: 'Read authorized workspace file',
      category: 'workspace',
      sourceEngine: 'native_files',
      riskLevel: 'LOW',
      effectLevel: 'READ_ONLY',
      intentClass: 'READ',
      available: true,
      readinessState: 'READY',
    },
    {
      id: 'native:workspace.test_runner',
      name: 'Test Runner',
      description: 'Run test suite',
      category: 'testing',
      sourceEngine: 'native_engine',
      riskLevel: 'CONTROLLED',
      effectLevel: 'CONTROLLED_LOCAL',
      intentClass: 'VALIDATE',
      available: true,
      readinessState: 'READY',
    },
    {
      id: 'cap:cross_module_verifier',
      name: 'Cross Module Verifier',
      description: 'Verify cross-module imports',
      category: 'analysis',
      sourceEngine: 'capability',
      riskLevel: 'LOW',
      effectLevel: 'READ_ONLY',
      intentClass: 'VALIDATE',
      available: true,
      readinessState: 'READY',
    },
    {
      id: 'cap:quality_classification_gate',
      name: 'Quality Gate',
      description: 'Quality & security gate',
      category: 'security',
      sourceEngine: 'capability',
      riskLevel: 'LOW',
      effectLevel: 'READ_ONLY',
      intentClass: 'VALIDATE',
      available: true,
      readinessState: 'READY',
    },
    {
      id: 'tsc',
      name: 'TypeScript Compiler',
      description: 'Run tsc --noEmit',
      category: 'analysis',
      sourceEngine: 'capability',
      riskLevel: 'LOW',
      effectLevel: 'READ_ONLY',
      intentClass: 'VALIDATE',
      available: true,
      readinessState: 'READY',
    },
  ];
}

describe('M-007 Bloque 3 — Execution Certification Suite (30 Scenarios)', () => {
  let dnsSpy: ReturnType<typeof vi.spyOn>;
  let origFetch: typeof globalThis.fetch;

  beforeEach(() => {
    dnsSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    origFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    dnsSpy?.mockRestore();
  });

  it('01. Respuesta de IA sin ejecución: rechaza certificar narrativa pura y bloquea estado SUCCEEDED', async () => {
    const env = createTempProjectEnv();
    try {
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    'He implementado todo el backend, las pruebas y el servidor en src/server.ts perfectamente.',
                },
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 30, total_tokens: 50 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      ) as typeof fetch;

      let doneRun: GlobalChatRun | undefined;
      let certifiedEvent: Extract<GlobalChatEvent, { event: 'execution_certified' }> | undefined;

      for await (const ev of env.orchestrator.runStream({
        instruction: 'Implementa src/server.ts y pruébalo en el workspace.',
        agentIds: ['agent-developer'],
        mode: 'parallel',
        coordinationMode: 'manual',
        allowWorkspaceWrite: true,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
        projectPath: env.wsDir,
      })) {
        if (ev.event === 'execution_certified') certifiedEvent = ev;
        if (ev.event === 'run_done') doneRun = ev.run;
      }

      expect(certifiedEvent).toBeDefined();
      expect(certifiedEvent!.certification.certified).toBe(false);
      expect(certifiedEvent!.certification.verdict).toBe('AI_ONLY_NO_EXECUTION');
      expect(certifiedEvent!.pipelineState).toBe('VERIFICATION_FAILED');
      expect(certifiedEvent!.certification.legacyStatus).toBe('VERIFICATION_REQUIRED');
      expect(certifiedEvent!.receipt.verified).toBe(false);
      expect(doneRun?.status).toBe('error');
      expect(doneRun?.engineering?.certification?.certified).toBe(false);
      expect(doneRun?.engineering?.unifiedPipelineState).not.toBe('SUCCEEDED');
    } finally {
      env.cleanup();
    }
  });

  it('02. Agente completado sin evidencia: detecta agente completed sin tools ni archivos reales', () => {
    const env = createTempProjectEnv();
    try {
      const result = env.bridge.certifyRun({
        ownerUid: 'user-02',
        projectId: 'proj-02',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-02',
        runId: 'run-02',
        instruction: 'Crear src/app.ts',
        allowWorkspaceWrite: true,
        strictAgentEvidence: true,
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            status: 'completed',
            output: 'Archivo supuestamente escrito.',
            toolLogs: [],
            touchedFiles: [],
          }),
        ],
      });

      expect(result.certification.agentsWithoutEvidence).toContain('agent-developer');
      expect(result.certification.certified).toBe(false);
      expect(result.certification.unifiedState).not.toBe('SUCCEEDED');
      expect(result.taskRecord.verificationChecks.some((c) => c.check === 'agents_execution_evidence' && !c.passed)).toBe(true);
      expect(result.recommendedRunStatus).toBe('error');
    } finally {
      env.cleanup();
    }
  });

  it('03. Herramienta seleccionada pero no ejecutada: falla certificación cuando herramienta asignada nunca se invoca', () => {
    const env = createTempProjectEnv();
    try {
      const result = env.bridge.certifyRun({
        ownerUid: 'user-03',
        projectId: 'proj-03',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-03',
        runId: 'run-03',
        instruction: 'Ejecuta verificación de truncamiento y escritura',
        allowWorkspaceWrite: true,
        strictToolSelection: true,
        selectedToolsByAgent: {
          'agent-developer': ['native:workspace.write', 'cap:truncation_detector'],
        },
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            status: 'completed',
            toolLogs: [
              {
                id: 'tl-1',
                timestamp: new Date().toISOString(),
                agentId: 'agent-developer',
                agentName: 'Programador',
                tool: 'workspace_inspect',
                target: '.',
                status: 'ok',
                summary: 'Inspección ejecutada',
              },
            ],
          }),
        ],
      });

      expect(result.certification.tools.unexecutedSelected).toContain('native:workspace.write');
      expect(result.certification.tools.unexecutedSelected).toContain('cap:truncation_detector');
      expect(result.certification.certified).toBe(false);
      expect(result.certification.verdict).toBe('VERIFICATION_FAILED');
      expect(result.recommendedRunStatus).toBe('error');
    } finally {
      env.cleanup();
    }
  });

  it('04. Herramienta ejecutada correctamente: registra evidencia verificada real y aprueba certificación', () => {
    const env = createTempProjectEnv();
    try {
      env.ws.createFile('src/ok.ts', 'export const ok = 42;\n', true, env.wsDir);
      const result = env.bridge.certifyRun({
        ownerUid: 'user-04',
        projectId: 'proj-04',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-04',
        runId: 'run-04',
        instruction: 'Analizar y validar archivo existente',
        allowWorkspaceWrite: true,
        selectedToolsByAgent: {
          'agent-auditor': ['cap:cross_module_verifier'],
        },
        executions: [
          makeAgentExecution('agent-auditor', 'Auditor', 'auditor', {
            status: 'completed',
            toolLogs: [
              {
                id: 'tl-ok-4',
                timestamp: new Date().toISOString(),
                agentId: 'agent-auditor',
                agentName: 'Auditor',
                tool: 'code_diagnostics',
                target: 'src/ok.ts',
                status: 'ok',
                summary: 'Analizados 1 archivo(s): 0 error(es), 0 advertencia(s).',
              },
            ],
          }),
        ],
        validationSummary: buildPassingValidationSummary(env.wsDir),
      });

      expect(result.certification.tools.succeeded).toContain('code_diagnostics');
      expect(result.certification.tools.succeeded).toContain('cap:cross_module_verifier');
      expect(result.certification.tools.unexecutedSelected).toEqual([]);
      expect(result.certification.counts.verifiedEvidences).toBeGreaterThanOrEqual(1);
      expect(result.certification.certified).toBe(true);
      expect(result.certification.verdict).toBe('CERTIFIED');
      expect(result.certification.unifiedState).toBe('SUCCEEDED');
      expect(result.recommendedRunStatus).toBe('completed');
    } finally {
      env.cleanup();
    }
  });

  it('05. Herramienta ejecutada con error: falla certificación y no disfraza fallo como éxito', () => {
    const env = createTempProjectEnv();
    try {
      const result = env.bridge.certifyRun({
        ownerUid: 'user-05',
        projectId: 'proj-05',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-05',
        runId: 'run-05',
        instruction: 'Ejecutar script de entorno',
        allowWorkspaceWrite: true,
        executions: [
          makeAgentExecution('agent-devops', 'DevOps', 'devops', {
            status: 'completed',
            toolLogs: [
              {
                id: 'tl-err-5',
                timestamp: new Date().toISOString(),
                agentId: 'agent-devops',
                agentName: 'DevOps',
                tool: 'shell_exec',
                target: 'npm run migrate',
                status: 'error',
                summary: 'Process exited with code 127: command not found',
              },
            ],
          }),
        ],
      });

      expect(result.certification.tools.failed).toContain('shell_exec');
      expect(result.certification.certified).toBe(false);
      expect(result.certification.verdict).toBe('VERIFICATION_FAILED');
      expect(result.certification.unifiedState).toBe('FAILED');
      expect(result.receipt.verified).toBe(false);
      expect(result.recommendedRunStatus).toBe('error');
    } finally {
      env.cleanup();
    }
  });

  it('06. Escritura real de archivo: verifica archivo real en disco vía WorkspaceManager y ExecutionVerifier', () => {
    const env = createTempProjectEnv();
    try {
      const content = 'export function greet(name: string): string { return `Hola ${name}`; }\n';
      const preMap = new Map<string, string | null>([['src/greet.ts', null]]);
      env.ws.createFile('src/greet.ts', content, true, env.wsDir, {
        agentId: 'agent-developer',
        agentName: 'Programador',
      });

      const result = env.bridge.certifyRun({
        ownerUid: 'user-06',
        projectId: 'proj-06',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-06',
        runId: 'run-06',
        instruction: 'Crear src/greet.ts',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/greet.ts'],
        preWriteSnapshots: preMap,
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            status: 'completed',
            touchedFiles: ['src/greet.ts'],
            toolLogs: [
              {
                id: 'tl-wr-6',
                timestamp: new Date().toISOString(),
                agentId: 'agent-developer',
                agentName: 'Programador',
                tool: 'create_file',
                target: 'src/greet.ts',
                status: 'ok',
                summary: 'Archivo src/greet.ts creado',
              },
            ],
          }),
        ],
        validationSummary: buildPassingValidationSummary(env.wsDir),
      });

      const fileRec = result.certification.files.find((f) => f.path === 'src/greet.ts');
      expect(fileRec).toBeDefined();
      expect(fileRec!.action).toBe('created');
      expect(fileRec!.verified).toBe(true);
      expect(fileRec!.withinAuthorizedRoot).toBe(true);
      expect(fileRec!.sha256).toBe(sha256Text(content));
      expect(result.certification.certified).toBe(true);
      expect(result.certification.unifiedState).toBe('SUCCEEDED');
    } finally {
      env.cleanup();
    }
  });

  it('07. Escritura fallida: detecta archivo fantasma inexistente y log de error de escritura', () => {
    const env = createTempProjectEnv();
    try {
      const result = env.bridge.certifyRun({
        ownerUid: 'user-07',
        projectId: 'proj-07',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-07',
        runId: 'run-07',
        instruction: 'Escribir src/missing.ts y src/eacces.ts',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/missing.ts'],
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            status: 'completed',
            touchedFiles: ['src/missing.ts'],
            toolLogs: [
              {
                id: 'tl-wf-7',
                timestamp: new Date().toISOString(),
                agentId: 'agent-developer',
                agentName: 'Programador',
                tool: 'save_file',
                target: 'src/eacces.ts',
                status: 'error',
                summary: 'EACCES: permission denied writing src/eacces.ts',
              },
            ],
          }),
        ],
      });

      expect(result.certification.files.some((f) => f.path === 'src/missing.ts' && f.action === 'failed' && !f.verified)).toBe(true);
      expect(result.certification.files.some((f) => f.path === 'src/eacces.ts' && f.action === 'failed' && !f.verified)).toBe(true);
      expect(result.certification.certified).toBe(false);
      expect(result.certification.verdict).toBe('VERIFICATION_FAILED');
      expect(result.recommendedRunStatus).toBe('error');
    } finally {
      env.cleanup();
    }
  });

  it('08. Ruta fuera del proyecto autorizado: bloquea path traversal y rutas externas sin certificar', () => {
    const env = createTempProjectEnv();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b3-outside-'));
    try {
      const outsideTarget = path.join(outsideDir, 'stolen.txt');
      expect(() => env.ws.safePath('../../outside.txt', env.wsDir, false)).toThrow();

      const result = env.bridge.certifyRun({
        ownerUid: 'user-08',
        projectId: 'proj-08',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-08',
        runId: 'run-08',
        instruction: 'Intentar escribir fuera del proyecto',
        allowWorkspaceWrite: true,
        touchedFiles: [outsideTarget, '../escape.txt'],
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            status: 'completed',
            toolLogs: [
              {
                id: 'tl-sec-8',
                timestamp: new Date().toISOString(),
                agentId: 'agent-developer',
                agentName: 'Programador',
                tool: 'protected_path_guard',
                target: '../../etc/passwd',
                status: 'blocked',
                summary: 'Ruta fuera del proyecto autorizado bloqueada',
              },
            ],
          }),
        ],
      });

      expect(result.certification.unauthorizedPaths).toContain('../../etc/passwd');
      expect(result.certification.unauthorizedPaths).toContain(outsideTarget);
      expect(result.certification.files.some((f) => f.action === 'blocked' && !f.withinAuthorizedRoot)).toBe(true);
      expect(result.certification.verdict).toBe('BLOCKED');
      expect(result.certification.unifiedState).toBe('BLOCKED');
      expect(result.certification.certified).toBe(false);
      expect(result.recommendedRunStatus).toBe('error');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
      env.cleanup();
    }
  });

  it('09. Hash de archivo verificable: SHA-256 previo/actual e integridad criptográfica del recibo', () => {
    const env = createTempProjectEnv();
    try {
      const v1 = 'export const version = 1;\n';
      const v2 = 'export const version = 2;\nexport const stable = true;\n';
      env.ws.createFile('src/version.ts', v1, true, env.wsDir);
      const preMap = new Map<string, string | null>([['src/version.ts', v1]]);
      env.ws.saveFile('src/version.ts', v2, true, env.wsDir);

      const result = env.bridge.certifyRun({
        ownerUid: 'user-09',
        projectId: 'proj-09',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-09',
        runId: 'run-09',
        instruction: 'Actualizar src/version.ts con hash SHA-256',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/version.ts'],
        preWriteSnapshots: preMap,
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            status: 'completed',
            touchedFiles: ['src/version.ts'],
          }),
        ],
        validationSummary: buildPassingValidationSummary(env.wsDir),
      });

      const fileRec = result.certification.files.find((f) => f.path === 'src/version.ts');
      expect(fileRec?.action).toBe('modified');
      expect(fileRec?.previousSha256).toBe(sha256Text(v1));
      expect(fileRec?.sha256).toBe(sha256Text(v2));
      expect(result.receipt.evidenceHashes).toContain(sha256Text(v2));

      const integrityValid = env.verifier.verifyReceiptIntegrity(result.receipt);
      expect(integrityValid.valid).toBe(true);

      const tampered = { ...result.receipt, status: 'FAILED' as const };
      const integrityTampered = env.verifier.verifyReceiptIntegrity(tampered);
      expect(integrityTampered.valid).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  it('10. TypeScript aprobado: ejecuta tsc real sobre código válido y certifica PASS', async () => {
    const env = createTempProjectEnv();
    try {
      fs.writeFileSync(
        path.join(env.wsDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { target: 'ES2022', strict: true, noEmit: true } }, null, 2)
      );
      const tsCode = 'export function add(a: number, b: number): number { return a + b; }\n';
      env.ws.createFile('src/add.ts', tsCode, true, env.wsDir);

      const tc = await runTypeScriptCheckStage({ projectPath: env.wsDir, runId: 'run-10' });
      expect(tc.executed).toBe(true);
      expect(tc.ok).toBe(true);

      const result = env.bridge.certifyRun({
        ownerUid: 'user-10',
        projectId: 'proj-10',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-10',
        runId: 'run-10',
        instruction: 'Escribir módulo TypeScript válido',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/add.ts'],
        executions: [makeAgentExecution('agent-developer', 'Programador', 'developer', { touchedFiles: ['src/add.ts'] })],
        validationSummary: buildPassingValidationSummary(env.wsDir, {
          typecheckExecuted: tc.executed,
          typecheckPassed: tc.ok,
        }),
      });

      expect(result.certification.validations.typecheck).toBe('PASS');
      expect(result.certification.certified).toBe(true);
      expect(result.certification.unifiedState).toBe('SUCCEEDED');
    } finally {
      env.cleanup();
    }
  }, 15_000);

  it('11. TypeScript fallido: ejecuta tsc real sobre error de tipos y rechaza certificación', async () => {
    const env = createTempProjectEnv();
    try {
      fs.writeFileSync(
        path.join(env.wsDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { target: 'ES2022', strict: true, noEmit: true } }, null, 2)
      );
      env.ws.createFile('src/broken.ts', 'export const total: number = "texto_invalido";\n', true, env.wsDir);

      const tc = await runTypeScriptCheckStage({ projectPath: env.wsDir, runId: 'run-11' });
      expect(tc.executed).toBe(true);
      expect(tc.ok).toBe(false);

      const result = env.bridge.certifyRun({
        ownerUid: 'user-11',
        projectId: 'proj-11',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-11',
        runId: 'run-11',
        instruction: 'Escribir módulo TypeScript',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/broken.ts'],
        executions: [makeAgentExecution('agent-developer', 'Programador', 'developer', { touchedFiles: ['src/broken.ts'] })],
        validationSummary: buildPassingValidationSummary(env.wsDir, {
          ok: false,
          typecheckExecuted: tc.executed,
          typecheckPassed: tc.ok,
        }),
      });

      expect(result.certification.validations.typecheck).toBe('FAIL');
      expect(result.certification.certified).toBe(false);
      expect(result.certification.verdict).toBe('VERIFICATION_FAILED');
      expect(result.recommendedRunStatus).toBe('error');
    } finally {
      env.cleanup();
    }
  }, 15_000);

  it('12. Build aprobado: ejecuta script build real en workspace y certifica PASS', async () => {
    const env = createTempProjectEnv();
    try {
      fs.writeFileSync(
        path.join(env.wsDir, 'package.json'),
        JSON.stringify({
          name: 'build-pass-proj',
          scripts: {
            build: 'node -e "require(\'fs\').mkdirSync(\'dist\',{recursive:true});require(\'fs\').writeFileSync(\'dist/app.js\',\'console.log(1)\')"',
          },
        })
      );
      env.ws.createFile('src/index.js', 'export const ready = true;\n', true, env.wsDir);
      const tools = new AgentTools(env.wsDir, 'user-12');
      const buildRes = await tools.runControlledAction('build', true);
      expect(buildRes.ok).toBe(true);
      expect(fs.existsSync(path.join(env.wsDir, 'dist/app.js'))).toBe(true);

      const result = env.bridge.certifyRun({
        ownerUid: 'user-12',
        projectId: 'proj-12',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-12',
        runId: 'run-12',
        instruction: 'Construir artefacto de producción',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/index.js'],
        executions: [makeAgentExecution('agent-developer', 'Programador', 'developer', { touchedFiles: ['src/index.js'] })],
        validationSummary: buildPassingValidationSummary(env.wsDir, {
          buildExecuted: true,
          buildPassed: buildRes.ok,
        }),
      });

      expect(result.certification.validations.build).toBe('PASS');
      expect(result.certification.certified).toBe(true);
      expect(result.certification.unifiedState).toBe('SUCCEEDED');
    } finally {
      env.cleanup();
    }
  });

  it('13. Build fallido: ejecuta script build con código de salida != 0 y bloquea certificación', async () => {
    const env = createTempProjectEnv();
    try {
      fs.writeFileSync(
        path.join(env.wsDir, 'package.json'),
        JSON.stringify({
          name: 'build-fail-proj',
          scripts: { build: 'node -e "console.error(\'Bundle failed\');process.exit(2)"' },
        })
      );
      env.ws.createFile('src/index.js', 'export const broken = true;\n', true, env.wsDir);
      const tools = new AgentTools(env.wsDir, 'user-13');
      const buildRes = await tools.runControlledAction('build', true);
      expect(buildRes.ok).toBe(false);

      const result = env.bridge.certifyRun({
        ownerUid: 'user-13',
        projectId: 'proj-13',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-13',
        runId: 'run-13',
        instruction: 'Ejecutar build de producción',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/index.js'],
        executions: [makeAgentExecution('agent-developer', 'Programador', 'developer', { touchedFiles: ['src/index.js'] })],
        validationSummary: buildPassingValidationSummary(env.wsDir, {
          ok: false,
          buildExecuted: true,
          buildPassed: buildRes.ok,
        }),
      });

      expect(result.certification.validations.build).toBe('FAIL');
      expect(result.certification.certified).toBe(false);
      expect(result.certification.verdict).toBe('VERIFICATION_FAILED');
      expect(result.recommendedRunStatus).toBe('error');
    } finally {
      env.cleanup();
    }
  });

  it('14. Tests aprobados: ejecuta suite node --test real y certifica PASS', async () => {
    const env = createTempProjectEnv();
    try {
      fs.writeFileSync(
        path.join(env.wsDir, 'package.json'),
        JSON.stringify({ name: 'test-pass-proj', type: 'module', scripts: { test: 'node --test tests/' } })
      );
      env.ws.createFile('src/calc.mjs', 'export const sum = (a, b) => a + b;\n', true, env.wsDir);
      env.ws.createFile(
        'tests/calc.test.mjs',
        'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/calc.mjs";\ntest("sum adds", () => assert.equal(sum(2, 3), 5));\n',
        true,
        env.wsDir
      );

      const tools = new AgentTools(env.wsDir, 'user-14');
      const testRes = await tools.runControlledAction('tests', true);
      expect(testRes.ok).toBe(true);

      const result = env.bridge.certifyRun({
        ownerUid: 'user-14',
        projectId: 'proj-14',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-14',
        runId: 'run-14',
        instruction: 'Implementar y probar calc',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/calc.mjs', 'tests/calc.test.mjs'],
        executions: [makeAgentExecution('agent-developer', 'Programador', 'developer', { touchedFiles: ['src/calc.mjs', 'tests/calc.test.mjs'] })],
        validationSummary: buildPassingValidationSummary(env.wsDir, {
          testsExecuted: true,
          testsPassed: testRes.ok,
        }),
      });

      expect(result.certification.validations.tests).toBe('PASS');
      expect(result.certification.certified).toBe(true);
      expect(result.certification.unifiedState).toBe('SUCCEEDED');
    } finally {
      env.cleanup();
    }
  });

  it('15. Tests fallidos: ejecuta suite real con aserción rota y rechaza certificación', async () => {
    const env = createTempProjectEnv();
    try {
      fs.writeFileSync(
        path.join(env.wsDir, 'package.json'),
        JSON.stringify({ name: 'test-fail-proj', type: 'module', scripts: { test: 'node --test tests/' } })
      );
      env.ws.createFile('src/calc.mjs', 'export const sum = (a, b) => a - b;\n', true, env.wsDir);
      env.ws.createFile(
        'tests/calc.test.mjs',
        'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/calc.mjs";\ntest("sum adds", () => assert.equal(sum(2, 3), 5));\n',
        true,
        env.wsDir
      );

      const tools = new AgentTools(env.wsDir, 'user-15');
      const testRes = await tools.runControlledAction('tests', true);
      expect(testRes.ok).toBe(false);

      const result = env.bridge.certifyRun({
        ownerUid: 'user-15',
        projectId: 'proj-15',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-15',
        runId: 'run-15',
        instruction: 'Ejecutar suite de pruebas',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/calc.mjs', 'tests/calc.test.mjs'],
        executions: [makeAgentExecution('agent-developer', 'Programador', 'developer', { touchedFiles: ['src/calc.mjs', 'tests/calc.test.mjs'] })],
        validationSummary: buildPassingValidationSummary(env.wsDir, {
          ok: false,
          testsExecuted: true,
          testsPassed: testRes.ok,
        }),
      });

      expect(result.certification.validations.tests).toBe('FAIL');
      expect(result.certification.certified).toBe(false);
      expect(result.certification.verdict).toBe('VERIFICATION_FAILED');
      expect(result.recommendedRunStatus).toBe('error');
    } finally {
      env.cleanup();
    }
  });

  it('16. Skill inyectada sin ejecución: no reporta skill como verificada cuando solo se inyectó en el prompt', () => {
    const env = createTempProjectEnv();
    try {
      const records = env.skillEngine.prepareSkillsForExecution({
        ownerUid: 'user-16',
        instruction: 'Audita la seguridad OWASP, dependencias y aislamiento del repositorio',
        availableTools: makeAvailableDescriptors(),
        explicitSkillIds: ['skill-appsec-owasp-audit'],
      });
      expect(records.length).toBeGreaterThanOrEqual(1);
      env.skillEngine.buildInjectedContext(records, ['agent-auditor']);
      // Notice: NO recordSkillEvidence specialized call happens; finalize as SKIPPED
      const finalized = env.skillEngine.finalizeSkills('user-16', records, { executed: true });
      const target = finalized.find((r) => r.skillId === 'skill-appsec-owasp-audit')!;
      expect(target.state).toBe('SKIPPED');
      expect(target.verifiedUsed).toBe(false);

      env.ws.createFile('src/safe.ts', 'export const safe = true;\n', true, env.wsDir);
      const result = env.bridge.certifyRun({
        ownerUid: 'user-16',
        projectId: 'proj-16',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-16',
        runId: 'run-16',
        instruction: 'Audita seguridad',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/safe.ts'],
        executions: [makeAgentExecution('agent-auditor', 'Auditor', 'auditor', { touchedFiles: ['src/safe.ts'] })],
        skillRecords: finalized,
        validationSummary: buildPassingValidationSummary(env.wsDir),
      });

      expect(result.certification.skills.injectedOnlyIds).toContain('skill-appsec-owasp-audit');
      expect(result.certification.skills.executedVerifiedIds).not.toContain('skill-appsec-owasp-audit');
      expect(result.receipt.skillsInjected).toContain('skill-appsec-owasp-audit');
      expect(result.receipt.skillsVerified).not.toContain('skill-appsec-owasp-audit');
    } finally {
      env.cleanup();
    }
  });

  it('17. Skill ejecutada con evidencia válida: promueve a COMPLETED y certifica hash de skill en el recibo', () => {
    const env = createTempProjectEnv();
    try {
      const records = env.skillEngine.prepareSkillsForExecution({
        ownerUid: 'user-17',
        instruction: 'Ejecuta verificación TypeScript estricta',
        availableTools: makeAvailableDescriptors(),
        explicitSkillIds: ['skill-ts-strict-engineering'],
      });
      env.skillEngine.buildInjectedContext(records, ['agent-developer']);
      const ev = env.verifier.createEvidence({
        type: 'build_result',
        label: 'tsc --noEmit',
        verified: true,
        verificationStatus: 'verified',
        sha256: sha256Text('tsc-pass-17'),
        detail: 'tsc --noEmit exited 0',
      });
      const promoted = env.skillEngine.recordSkillEvidence(records, {
        skillId: 'skill-ts-strict-engineering',
        toolId: 'tsc',
        agentId: 'agent-developer',
        operation: 'validation:tsc',
        evidence: ev,
        verified: true,
      });
      expect(promoted).toContain('skill-ts-strict-engineering');
      const finalized = env.skillEngine.finalizeSkills('user-17', records, { executed: true });
      const target = finalized.find((r) => r.skillId === 'skill-ts-strict-engineering')!;
      expect(target.state).toBe('COMPLETED');
      expect(target.verifiedUsed).toBe(true);

      env.ws.createFile('src/typed.ts', 'export const x: number = 1;\n', true, env.wsDir);
      const result = env.bridge.certifyRun({
        ownerUid: 'user-17',
        projectId: 'proj-17',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-17',
        runId: 'run-17',
        instruction: 'Verificación TS estricta',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/typed.ts'],
        executions: [makeAgentExecution('agent-developer', 'Programador', 'developer', { touchedFiles: ['src/typed.ts'] })],
        skillRecords: finalized,
        validationSummary: buildPassingValidationSummary(env.wsDir, {
          typecheckExecuted: true,
          typecheckPassed: true,
        }),
      });

      expect(result.certification.skills.executedVerifiedIds).toContain('skill-ts-strict-engineering');
      expect(result.receipt.skillsVerified).toContain('skill-ts-strict-engineering');
      expect(result.certification.certified).toBe(true);
      expect(result.certification.unifiedState).toBe('SUCCEEDED');
    } finally {
      env.cleanup();
    }
  });

  it('18. Skill bloqueada: falla certificación cuando una skill queda en estado BLOCKED', () => {
    const env = createTempProjectEnv();
    try {
      const records = env.skillEngine.prepareSkillsForExecution({
        ownerUid: 'user-18',
        instruction: 'Ejecuta verificación estricta con skill sin inyección',
        availableTools: makeAvailableDescriptors(),
        explicitSkillIds: ['skill-ts-strict-engineering'],
      });
      // Do NOT inject -> finalizeSkills marks BLOCKED honestly
      const finalized = env.skillEngine.finalizeSkills('user-18', records, { executed: true });
      const blockedRec: SkillExecutionRecord = {
        ...finalized.find((r) => r.skillId === 'skill-ts-strict-engineering')!,
        state: 'BLOCKED',
        blockedReason: 'Bloqueada por falta de autorización de herramienta especializada.',
      };

      const result = env.bridge.certifyRun({
        ownerUid: 'user-18',
        projectId: 'proj-18',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-18',
        runId: 'run-18',
        instruction: 'Ejecución con skill bloqueada',
        allowWorkspaceWrite: true,
        executions: [makeAgentExecution('agent-developer', 'Programador', 'developer')],
        skillRecords: [blockedRec],
      });

      expect(result.certification.skills.blockedIds).toContain('skill-ts-strict-engineering');
      expect(result.certification.certified).toBe(false);
      expect(result.certification.verdict).toBe('BLOCKED');
      expect(result.certification.unifiedState).toBe('BLOCKED');
      expect(result.recommendedRunStatus).toBe('error');
    } finally {
      env.cleanup();
    }
  });

  it('19. Evidencia de otra ejecución: rechaza evidencia con runId/executionId distinto y registra auditoría', () => {
    const env = createTempProjectEnv();
    try {
      const foreignEv = env.verifier.createEvidence({
        type: 'build_result',
        label: 'Build de otra ejecución',
        verified: true,
        verificationStatus: 'verified',
        sha256: sha256Text('other-run-build'),
        detail: 'De run_anterior_99',
      });

      const result = env.bridge.certifyRun({
        ownerUid: 'user-19',
        projectId: 'proj-19',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-19',
        runId: 'run-current-19',
        executionId: 'exec-current-19',
        instruction: 'Certificar ejecución actual sin heredar evidencias previas',
        allowWorkspaceWrite: true,
        executions: [makeAgentExecution('agent-developer', 'Programador', 'developer')],
        externalEvidenceCandidates: [
          {
            evidence: foreignEv,
            ownerUid: 'user-19',
            projectId: 'proj-19',
            canonicalProjectRoot: fs.realpathSync(env.wsDir),
            sessionId: 'sess-19',
            runId: 'run-previous-99',
            executionId: 'exec-previous-99',
          },
        ],
      });

      expect(result.certification.counts.foreignEvidenceRejected).toBe(1);
      expect(result.certification.counts.verifiedEvidences).toBe(0);
      expect(result.certification.identity.identityVerified).toBe(false);
      expect(result.certification.certified).toBe(false);
      expect(result.recommendedRunStatus).toBe('error');
    } finally {
      env.cleanup();
    }
  });

  it('20. Evidencia de otro proyecto: bloquea evidencia perteneciente a projectId/raíz distinta', () => {
    const env = createTempProjectEnv();
    const otherProjDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b3-otherproj-'));
    try {
      const crossProjEv = env.verifier.createEvidence({
        type: 'file_verified',
        label: 'Archivo de otro proyecto',
        verified: true,
        verificationStatus: 'verified',
        sha256: sha256Text('cross-proj'),
        detail: 'Archivo en otro proyecto',
      });

      const result = env.bridge.certifyRun({
        ownerUid: 'user-20',
        projectId: 'proj-alpha',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-20',
        runId: 'run-20',
        instruction: 'Certificar solo evidencia de proj-alpha',
        allowWorkspaceWrite: true,
        executions: [makeAgentExecution('agent-developer', 'Programador', 'developer')],
        externalEvidenceCandidates: [
          {
            evidence: crossProjEv,
            ownerUid: 'user-20',
            projectId: 'proj-beta',
            canonicalProjectRoot: fs.realpathSync(otherProjDir),
            sessionId: 'sess-20',
            runId: 'run-20',
            executionId: 'run-20',
          },
        ],
      });

      expect(result.certification.counts.foreignEvidenceRejected).toBe(1);
      expect(result.certification.identity.identityVerified).toBe(false);
      expect(result.certification.identity.mismatches.join(' ')).toContain('projectId');
      expect(result.certification.counts.verifiedEvidences).toBe(0);
      expect(result.certification.certified).toBe(false);
    } finally {
      fs.rmSync(otherProjDir, { recursive: true, force: true });
      env.cleanup();
    }
  });

  it('21. Evidencia de otro usuario: rechaza evidencia de ownerUid ajeno y aísla consulta de recibos', () => {
    const env = createTempProjectEnv();
    try {
      const userBEv = env.verifier.createEvidence({
        type: 'tool_response',
        label: 'Evidencia de usuario B',
        verified: true,
        verificationStatus: 'verified',
        sha256: sha256Text('user-b-secret'),
        detail: 'Ejecución de user-b',
      });

      const result = env.bridge.certifyRun({
        ownerUid: 'user-a',
        projectId: 'proj-21',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-21',
        runId: 'run-21',
        instruction: 'Aislamiento por usuario en certificación',
        allowWorkspaceWrite: true,
        executions: [makeAgentExecution('agent-developer', 'Programador', 'developer')],
        externalEvidenceCandidates: [
          {
            evidence: userBEv,
            ownerUid: 'user-b',
            projectId: 'proj-21',
            canonicalProjectRoot: fs.realpathSync(env.wsDir),
            sessionId: 'sess-21',
            runId: 'run-21',
            executionId: 'run-21',
          },
        ],
      });

      expect(result.certification.counts.foreignEvidenceRejected).toBe(1);
      expect(result.certification.identity.mismatches.join(' ')).toContain('ownerUid');
      expect(result.certification.counts.verifiedEvidences).toBe(0);
      expect(result.certification.certified).toBe(false);
      // Cross-tenant receipt & task lookup must return null for user-b
      expect(env.verifier.getTask(result.taskRecord.id, 'user-b')).toBeNull();
      expect(env.verifier.getReceipt(result.taskRecord.id, 'user-b')).toBeNull();
      expect(env.verifier.getReceipt(result.taskRecord.id, 'user-a')).not.toBeNull();
    } finally {
      env.cleanup();
    }
  });

  it('22. Reasignación de agente: conserva trazabilidad completa del reemplazo y certifica si el reemplazo tuvo éxito', () => {
    const env = createTempProjectEnv();
    try {
      env.ws.createFile('src/reassigned.ts', 'export const recovered = true;\n', true, env.wsDir);
      const adaptation: TeamAdaptationEvent = {
        id: 'adapt-22',
        timestamp: new Date().toISOString(),
        action: 'reassigned',
        agentId: 'agent-fullstack',
        agentName: 'Full-Stack Standby',
        replacedAgentId: 'agent-developer',
        roundNumber: 1,
        waveIndex: 1,
        reason: 'agent-developer falló por timeout de proveedor; reasignado a standby.',
      };

      const result = env.bridge.certifyRun({
        ownerUid: 'user-22',
        projectId: 'proj-22',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-22',
        runId: 'run-22',
        instruction: 'Implementar src/reassigned.ts con standby si hay fallo',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/reassigned.ts'],
        teamAdaptations: [adaptation],
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            status: 'error',
            error: 'Provider timeout after 30s',
            output: '',
          }),
          makeAgentExecution('agent-fullstack', 'Full-Stack Standby', 'developer', {
            status: 'completed',
            touchedFiles: ['src/reassigned.ts'],
            toolLogs: [
              {
                id: 'tl-reass-22',
                timestamp: new Date().toISOString(),
                agentId: 'agent-fullstack',
                agentName: 'Full-Stack Standby',
                tool: 'create_file',
                target: 'src/reassigned.ts',
                status: 'ok',
                summary: 'Creado src/reassigned.ts',
              },
            ],
          }),
        ],
        validationSummary: buildPassingValidationSummary(env.wsDir),
      });

      expect(result.certification.reassignments).toHaveLength(1);
      expect(result.certification.reassignments[0]).toMatchObject({
        replacedAgentId: 'agent-developer',
        replacementAgentId: 'agent-fullstack',
        replacementStatus: 'completed',
        preservedTraceability: true,
      });
      const origTrace = result.certification.agents.find((a) => a.agentId === 'agent-developer');
      const repTrace = result.certification.agents.find((a) => a.agentId === 'agent-fullstack');
      expect(origTrace?.reassignedToAgentId).toBe('agent-fullstack');
      expect(repTrace?.reassignedFromAgentId).toBe('agent-developer');
      expect(result.certification.criticalFailures).toEqual([]);
      expect(result.certification.certified).toBe(true);
      expect(result.certification.unifiedState).toBe('SUCCEEDED');
    } finally {
      env.cleanup();
    }
  });

  it('23. Reintento sin doble contabilización: M-004/M-005 consolida 1 llamada confirmada y deduplica evidencias repetidas', async () => {
    const env = createTempProjectEnv();
    try {
      const budgetScope = {
        ownerUid: 'user-23',
        projectId: 'proj-23',
        sessionId: 'sess-23',
        executionId: 'run-23',
        runId: 'run-23',
        agentId: 'agent-developer',
        agentName: 'Programador',
        providerId: 'Pollinations',
        modelId: 'openai',
      };

      const reservation = env.budgetManager.reserveBudget({
        identity: budgetScope,
        estimatedTokens: 120,
        idempotencyKey: 'req-retry-23',
      });
      expect(reservation.allowed).toBe(true);
      expect(reservation.reservation?.reservationId).toBeTruthy();

      let attempts = 0;
      const retryOut = await env.retryManager.executeWithRetry({
        ownerUid: 'user-23',
        projectId: 'proj-23',
        sessionId: 'sess-23',
        executionId: 'run-23',
        runId: 'run-23',
        agentId: 'agent-developer',
        agentName: 'Programador',
        idempotencyKey: 'req-retry-23-call',
        initialProvider: {
          providerId: 'Pollinations',
          modelId: 'openai',
          capabilities: ['chat'],
          isPaid: false,
          supportsIdempotencyKey: false,
        },
        invoke: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw new Error('429 rate_limit temporary');
          }
          return 'ok';
        },
      });
      expect(retryOut.ok).toBe(true);
      expect(attempts).toBe(2);

      env.budgetManager.settleUsage({
        reservationId: reservation.reservation!.reservationId,
        idempotencyKey: 'req-retry-23',
        identity: budgetScope,
        reportedUsage: {
          prompt_tokens: 40,
          completion_tokens: 60,
          total_tokens: 100,
        },
        callStatus: 'completed',
        progressProduced: true,
        operation: 'generate',
      });

      env.ws.createFile('src/retried.ts', 'export const ok = 1;\n', true, env.wsDir);
      const dupEv = env.verifier.createEvidence({
        type: 'tool_response',
        label: 'create_file · Programador',
        verified: true,
        verificationStatus: 'verified',
        sha256: sha256Text('dup-hash-23'),
        detail: 'create_file (src/retried.ts): OK',
      });

      const result = env.bridge.certifyRun({
        ownerUid: 'user-23',
        projectId: 'proj-23',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-23',
        runId: 'run-23',
        executionId: 'run-23',
        instruction: 'Escribir tras reintento sin duplicar métricas',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/retried.ts'],
        budgetManager: env.budgetManager,
        recoveryLog: [
          {
            id: 'rec-23',
            timestamp: new Date().toISOString(),
            agentId: 'agent-developer',
            agentName: 'Programador',
            fromProvider: 'Pollinations',
            toProvider: 'Pollinations',
            reason: 'rate_limit retry 1',
            attempt: 1,
          },
        ],
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            touchedFiles: ['src/retried.ts'],
            recoveryEvents: [
              {
                id: 'rec-ev-23',
                timestamp: new Date().toISOString(),
                agentId: 'agent-developer',
                agentName: 'Programador',
                fromProvider: 'Pollinations',
                toProvider: 'Pollinations',
                reason: 'rate_limit retry 1',
                attempt: 1,
              },
            ],
            toolLogs: [
              {
                id: 'tl-23-a',
                timestamp: new Date().toISOString(),
                agentId: 'agent-developer',
                agentName: 'Programador',
                tool: 'create_file',
                target: 'src/retried.ts',
                status: 'ok',
                summary: 'Creado src/retried.ts',
              },
              {
                id: 'tl-23-b',
                timestamp: new Date().toISOString(),
                agentId: 'agent-developer',
                agentName: 'Programador',
                tool: 'create_file',
                target: 'src/retried.ts',
                status: 'ok',
                summary: 'Creado src/retried.ts',
              },
            ],
          }),
        ],
        externalEvidenceCandidates: [
          {
            evidence: dupEv,
            ownerUid: 'user-23',
            projectId: 'proj-23',
            canonicalProjectRoot: fs.realpathSync(env.wsDir),
            sessionId: 'sess-23',
            runId: 'run-23',
            executionId: 'run-23',
          },
          {
            evidence: { ...dupEv },
            ownerUid: 'user-23',
            projectId: 'proj-23',
            canonicalProjectRoot: fs.realpathSync(env.wsDir),
            sessionId: 'sess-23',
            runId: 'run-23',
            executionId: 'run-23',
          },
        ],
        validationSummary: buildPassingValidationSummary(env.wsDir),
      });

      expect(result.certification.retryDeduplication.recoveryEventsCount).toBe(2);
      expect(result.certification.retryDeduplication.budgetConfirmedCalls).toBe(1);
      expect(result.certification.retryDeduplication.budgetConfirmedTokens).toBe(100);
      expect(result.certification.retryDeduplication.doubleCountingDetected).toBe(false);
      expect(result.certification.counts.rawAttempts).toBeGreaterThan(
        result.certification.counts.deduplicatedEvidences
      );
      expect(result.certification.certified).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it('24. Cancelación: ejecución cancelada nunca se certifica como COMPLETED ni SUCCEEDED', () => {
    const env = createTempProjectEnv();
    try {
      const result = env.bridge.certifyRun({
        ownerUid: 'user-24',
        projectId: 'proj-24',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-24',
        runId: 'run-24',
        instruction: 'Ejecución cancelada por el usuario',
        allowWorkspaceWrite: true,
        cancelled: true,
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            status: 'cancelled',
            output: '',
            error: 'Cancelado por el usuario',
          }),
        ],
      });

      expect(result.certification.cancelled).toBe(true);
      expect(result.certification.verdict).toBe('CANCELLED');
      expect(result.certification.unifiedState).toBe('CANCELLED');
      expect(result.certification.legacyStatus).toBe('CANCELLED');
      expect(result.certification.certified).toBe(false);
      expect(result.receipt.verified).toBe(false);
      expect(result.recommendedRunStatus).toBe('cancelled');
    } finally {
      env.cleanup();
    }
  });

  it('25. Fallo de tarea crítica: bloquea certificación global cuando un agente crítico del DAG falla', () => {
    const env = createTempProjectEnv();
    try {
      const result = env.bridge.certifyRun({
        ownerUid: 'user-25',
        projectId: 'proj-25',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-25',
        runId: 'run-25',
        instruction: 'Implementar API crítica y auditar',
        allowWorkspaceWrite: true,
        dependencyMap: { 'agent-auditor': ['agent-developer'] },
        criticalDependencyMap: { 'agent-auditor': ['agent-developer'] },
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            status: 'error',
            error: 'Syntax generation failed',
            output: '',
          }),
          makeAgentExecution('agent-docs', 'Documentador', 'docs', {
            status: 'completed',
            toolLogs: [
              {
                id: 'tl-doc-25',
                timestamp: new Date().toISOString(),
                agentId: 'agent-docs',
                agentName: 'Documentador',
                tool: 'workspace_read',
                target: 'README.md',
                status: 'ok',
                summary: 'Leído README',
              },
            ],
          }),
        ],
      });

      expect(result.certification.criticalFailures).toContain('agent-developer');
      expect(result.certification.certified).toBe(false);
      expect(result.certification.unifiedState).not.toBe('SUCCEEDED');
      expect(result.recommendedRunStatus).toBe('error');
    } finally {
      env.cleanup();
    }
  });

  it('26. Tarea secundaria fallida: clasifica fallo secundario separado del crítico y evita SUCCEEDED', () => {
    const env = createTempProjectEnv();
    try {
      env.ws.createFile('src/core.ts', 'export const core = true;\n', true, env.wsDir);
      const result = env.bridge.certifyRun({
        ownerUid: 'user-26',
        projectId: 'proj-26',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-26',
        runId: 'run-26',
        instruction: 'Implementar núcleo y notas secundarias',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/core.ts'],
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            status: 'completed',
            touchedFiles: ['src/core.ts'],
            toolLogs: [
              {
                id: 'tl-dev-26',
                timestamp: new Date().toISOString(),
                agentId: 'agent-developer',
                agentName: 'Programador',
                tool: 'create_file',
                target: 'src/core.ts',
                status: 'ok',
                summary: 'Creado src/core.ts',
              },
            ],
          }),
          makeAgentExecution('agent-docs', 'Documentador', 'docs', {
            status: 'error',
            error: 'Optional doc generator timed out',
            output: '',
            touchedFiles: [],
          }),
        ],
        validationSummary: buildPassingValidationSummary(env.wsDir),
      });

      expect(result.certification.criticalFailures).toEqual([]);
      expect(result.certification.secondaryFailures).toContain('agent-docs');
      expect(result.certification.verdict).toBe('PARTIAL');
      expect(result.certification.partial).toBe(true);
      expect(result.certification.legacyStatus).toBe('PARTIALLY_COMPLETED');
      expect(result.certification.unifiedState).toBe('VERIFICATION_FAILED');
      expect(result.certification.certified).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  it('27. Ejecución parcial: consolida artefactos válidos pero marca estado PARTIALLY_COMPLETED', () => {
    const env = createTempProjectEnv();
    try {
      env.ws.createFile('src/api.ts', 'export const api = () => "ok";\n', true, env.wsDir);
      const result = env.bridge.certifyRun({
        ownerUid: 'user-27',
        projectId: 'proj-27',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-27',
        runId: 'run-27',
        instruction: 'Ejecución multiagente con desconexión parcial',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/api.ts'],
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            status: 'completed',
            touchedFiles: ['src/api.ts'],
            toolLogs: [
              {
                id: 'tl-27',
                timestamp: new Date().toISOString(),
                agentId: 'agent-developer',
                agentName: 'Programador',
                tool: 'create_file',
                target: 'src/api.ts',
                status: 'ok',
                summary: 'Creado src/api.ts',
              },
            ],
          }),
          makeAgentExecution('agent-performance', 'Rendimiento', 'reviewer', {
            status: 'disconnected',
            error: 'Stream disconnected',
            output: '',
          }),
        ],
        validationSummary: buildPassingValidationSummary(env.wsDir),
      });

      expect(result.certification.partial).toBe(true);
      expect(result.certification.verdict).toBe('PARTIAL');
      expect(result.certification.legacyStatus).toBe('PARTIALLY_COMPLETED');
      expect(result.certification.unifiedState).toBe('VERIFICATION_FAILED');
      expect(result.certification.certified).toBe(false);
      expect(result.certification.files.find((f) => f.path === 'src/api.ts')?.verified).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it('28. Proyecto con validaciones pendientes: bloquea certificación global hasta ejecutar tsc/build/tests requeridos', () => {
    const env = createTempProjectEnv();
    try {
      fs.writeFileSync(
        path.join(env.wsDir, 'package.json'),
        JSON.stringify({
          name: 'pending-val-proj',
          scripts: { build: 'echo build', test: 'node --test' },
        })
      );
      fs.writeFileSync(
        path.join(env.wsDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { strict: true, noEmit: true } })
      );
      env.ws.createFile('src/pending.ts', 'export const pending = 1;\n', true, env.wsDir);

      const lv = runLayeredValidation({ projectPath: env.wsDir });
      expect(lv.canDeclareCompleted).toBe(false);

      const result = env.bridge.certifyRun({
        ownerUid: 'user-28',
        projectId: 'proj-28',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-28',
        runId: 'run-28',
        instruction: 'Escribir archivo sin correr validaciones obligatorias',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/pending.ts'],
        requireTypecheck: true,
        requireBuild: true,
        requireTests: true,
        layeredValidation: lv,
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            status: 'completed',
            touchedFiles: ['src/pending.ts'],
          }),
        ],
      });

      expect(result.certification.validations.pendingValidations).toEqual(
        expect.arrayContaining(['typecheck', 'build', 'tests', 'E_TYPESCRIPT', 'F_BUILD', 'G_UNIT_TESTS'])
      );
      expect(result.certification.verdict).toBe('PENDING_VALIDATION');
      expect(result.certification.legacyStatus).toBe('VERIFICATION_REQUIRED');
      expect(result.certification.unifiedState).toBe('VERIFICATION_FAILED');
      expect(result.certification.certified).toBe(false);
      expect(result.recommendedRunStatus).toBe('error');
    } finally {
      env.cleanup();
    }
  });

  it('29. Certificación global correcta: orquesta archivos, tools, validaciones, skills y M-002/M-003 en estado SUCCEEDED', async () => {
    const env = createTempProjectEnv();
    try {
      fs.writeFileSync(
        path.join(env.wsDir, 'package.json'),
        JSON.stringify({
          name: 'certified-app',
          type: 'module',
          scripts: {
            build: 'node -e "require(\'fs\').writeFileSync(\'built.txt\',\'ok\')"',
            test: 'node --test tests/',
          },
        })
      );
      fs.writeFileSync(
        path.join(env.wsDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { target: 'ES2022', strict: true, noEmit: true } })
      );
      env.ws.createFile('src/service.ts', 'export function status(): string { return "healthy"; }\n', true, env.wsDir);
      env.ws.createFile(
        'tests/service.test.mjs',
        'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("healthy", () => assert.equal(1 + 1, 2));\n',
        true,
        env.wsDir
      );

      const tools = new AgentTools(env.wsDir, 'user-29');
      const tc = await runTypeScriptCheckStage({ projectPath: env.wsDir, runId: 'run-29' });
      const buildRes = await tools.runControlledAction('build', true);
      const testRes = await tools.runControlledAction('tests', true);
      expect(tc.ok).toBe(true);
      expect(buildRes.ok).toBe(true);
      expect(testRes.ok).toBe(true);

      const skills = env.skillEngine.prepareSkillsForExecution({
        ownerUid: 'user-29',
        instruction: 'Verificación TypeScript estricta',
        availableTools: makeAvailableDescriptors(),
        explicitSkillIds: ['skill-ts-strict-engineering'],
      });
      env.skillEngine.buildInjectedContext(skills, ['agent-developer']);
      env.skillEngine.recordSkillEvidence(skills, {
        skillId: 'skill-ts-strict-engineering',
        toolId: 'tsc',
        agentId: 'agent-developer',
        operation: 'validation:tsc',
        evidence: env.verifier.createEvidence({
          type: 'build_result',
          label: 'tsc OK',
          verified: true,
          verificationStatus: 'verified',
          sha256: sha256Text('tsc-29'),
          detail: '0 errors',
        }),
        verified: true,
      });
      const finalizedSkills = env.skillEngine.finalizeSkills('user-29', skills, { executed: true });

      const gateCheck = canDeclarePipelineSucceeded({
        ok: true,
        verified: true,
        simulated: false,
        hasVerifiedEvidence: true,
        hasFailedCheck: false,
        hasVerificationFailure: false,
      });
      expect(gateCheck.ok).toBe(true);

      const result = env.bridge.certifyRun({
        ownerUid: 'user-29',
        projectId: 'proj-29',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 'sess-29',
        runId: 'run-29',
        instruction: 'Entregar servicio certificado',
        allowWorkspaceWrite: true,
        touchedFiles: ['src/service.ts', 'tests/service.test.mjs'],
        skillRecords: finalizedSkills,
        executions: [
          makeAgentExecution('agent-developer', 'Programador', 'developer', {
            touchedFiles: ['src/service.ts', 'tests/service.test.mjs'],
            toolLogs: [
              {
                id: 'tl-29',
                timestamp: new Date().toISOString(),
                agentId: 'agent-developer',
                agentName: 'Programador',
                tool: 'create_file',
                target: 'src/service.ts',
                status: 'ok',
                summary: 'Creado src/service.ts',
              },
            ],
          }),
        ],
        validationSummary: buildPassingValidationSummary(env.wsDir, {
          typecheckExecuted: true,
          typecheckPassed: true,
          buildExecuted: true,
          buildPassed: true,
          testsExecuted: true,
          testsPassed: true,
        }),
      });

      expect(result.certification.certified).toBe(true);
      expect(result.certification.verdict).toBe('CERTIFIED');
      expect(result.certification.unifiedState).toBe('SUCCEEDED');
      expect(result.receipt.verified).toBe(true);
      expect(result.receipt.receiptVersion).toBe('3.0');
      expect(env.verifier.verifyReceiptIntegrity(result.receipt).valid).toBe(true);
      expect(result.recommendedRunStatus).toBe('completed');
    } finally {
      env.cleanup();
    }
  }, 15_000);

  it('30. Integración real en /api/global-chat/stream y endpoint de certificación con aislamiento por usuario', async () => {
    const env = createTempProjectEnv();
    env.ws.authorizeProject(env.wsDir, 'user-stream-owner');
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use('/api', requireApiSession);
    app.use('/api', createGlobalChatRouter(env.studioStore, env.providers, env.orchestrator));

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    const sessionOwner = issueSessionToken('workspace', { uid: 'user-stream-owner' });
    const sessionForeign = issueSessionToken('workspace', { uid: 'user-stream-foreign' });
    const ownerHeaders = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'MinatoStudio',
      'X-Minato-Session': sessionOwner.token,
      'X-Minato-CSRF': sessionOwner.csrfToken,
      Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionOwner.token)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(sessionOwner.csrfToken)}`,
    };
    const foreignHeaders = {
      'X-Requested-With': 'MinatoStudio',
      'X-Minato-Session': sessionForeign.token,
      'X-Minato-CSRF': sessionForeign.csrfToken,
      Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionForeign.token)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(sessionForeign.csrfToken)}`,
    };

    try {
      globalThis.fetch = vi.fn(async (inputUrl: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof inputUrl === 'string' ? inputUrl : inputUrl instanceof URL ? inputUrl.toString() : inputUrl.url;
        if (urlStr.startsWith(`http://127.0.0.1:${port}`)) {
          return origFetch(inputUrl, init);
        }
        const bodyStr = String(init?.body || '');
        let reply = 'Análisis técnico completado.';
        if (bodyStr.includes('Devuelve SOLO JSON válido')) {
          reply = JSON.stringify({
            plan: 'Implementar utilidad CLI en MJS con suite de pruebas automatizadas.',
            tasks: { 'agent-developer': 'Crear package.json, src/util.mjs y tests/util.test.mjs' },
            dependencies: {},
          });
        } else if (bodyStr.includes('rol: developer') || bodyStr.includes('Programador')) {
          reply = `Implementación completada.\n\`\`\`minato-actions\n${JSON.stringify({
            folders: ['src', 'tests'],
            files: [
              {
                path: 'package.json',
                action: 'create',
                content: JSON.stringify({ name: 'stream-cert-app', type: 'module', scripts: { test: 'node --test tests/' } }),
              },
              {
                path: 'src/util.mjs',
                action: 'create',
                content: 'export function doubleVal(n) { return n * 2; }\n',
              },
              {
                path: 'tests/util.test.mjs',
                action: 'create',
                content: 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { doubleVal } from "../src/util.mjs";\ntest("doubleVal", () => assert.equal(doubleVal(6), 12));\n',
              },
            ],
          })}\n\`\`\``;
        } else if (bodyStr.includes('MINATO ORQUESTADOR CENTRAL')) {
          reply = 'Implementación y pruebas certificadas.';
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: reply } }],
            usage: { prompt_tokens: 25, completion_tokens: 35, total_tokens: 60 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch;

      const streamRes = await origFetch(`http://127.0.0.1:${port}/api/global-chat/stream`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          instruction: 'Crea src/util.mjs y tests/util.test.mjs y ejecuta los tests.',
          agentIds: ['agent-developer'],
          mode: 'parallel',
          coordinationMode: 'manual',
          allowWorkspaceWrite: true,
          maxRounds: 1,
          orchestratorProvider: 'Pollinations',
          projectPath: env.wsDir,
        }),
      });

      expect(streamRes.status).toBe(200);
      const sseText = await streamRes.text();
      const parsedEvents = sseText
        .split(/\r?\n\r?\n/)
        .map((blk) => blk.trim())
        .filter(Boolean)
        .map((blk) => {
          const dataLines = blk
            .split(/\r?\n/)
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim());
          return dataLines.length > 0 ? (JSON.parse(dataLines.join('\n')) as GlobalChatEvent) : null;
        })
        .filter((x): x is GlobalChatEvent => Boolean(x));

      const certIdx = parsedEvents.findIndex((e) => e.event === 'execution_certified');
      const doneIdx = parsedEvents.findIndex((e) => e.event === 'run_done');
      expect(certIdx).toBeGreaterThanOrEqual(0);
      expect(doneIdx).toBeGreaterThan(certIdx);

      const certEvt = parsedEvents[certIdx] as Extract<GlobalChatEvent, { event: 'execution_certified' }>;
      const doneEvt = parsedEvents[doneIdx] as Extract<GlobalChatEvent, { event: 'run_done' }>;

      expect(certEvt.certification.certified).toBe(true);
      expect(certEvt.certification.verdict).toBe('CERTIFIED');
      expect(certEvt.pipelineState).toBe('SUCCEEDED');
      expect(certEvt.certification.validations.tests).toBe('PASS');
      expect(certEvt.receipt.verified).toBe(true);
      expect(doneEvt.run.status).toBe('completed');
      expect(doneEvt.run.engineering?.receiptHash).toBe(certEvt.receipt.receiptHash);

      const diskHash = sha256Text(fs.readFileSync(path.join(env.wsDir, 'src/util.mjs'), 'utf-8'));
      expect(certEvt.certification.files.find((f) => f.path === 'src/util.mjs')?.sha256).toBe(diskHash);

      // Query real certification HTTP endpoint as owner vs foreign user
      const certHttpOwner = await origFetch(
        `http://127.0.0.1:${port}/api/global-chat/runs/${encodeURIComponent(doneEvt.run.id)}/certification`,
        { headers: ownerHeaders }
      );
      expect(certHttpOwner.status).toBe(200);
      const ownerPayload = (await certHttpOwner.json()) as {
        certification: { certified: boolean; receiptHash: string };
        receipt: { verified: boolean; receiptHash: string };
      };
      expect(ownerPayload.certification.certified).toBe(true);
      expect(ownerPayload.receipt.verified).toBe(true);
      expect(ownerPayload.receipt.receiptHash).toBe(certEvt.receipt.receiptHash);

      const certHttpForeign = await origFetch(
        `http://127.0.0.1:${port}/api/global-chat/runs/${encodeURIComponent(doneEvt.run.id)}/certification`,
        { headers: foreignHeaders }
      );
      expect(certHttpForeign.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      env.cleanup();
    }
  });
});
