import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentBudgetManager } from '../server/autonomous/agentBudgetManager.ts';
import { ExecutionVerifier } from '../server/autonomous/executionVerifier.ts';
import { AGENT_SPECIALIZATION_ROUTING } from '../server/autonomous/multiAgentCoordinator.ts';
import { ProviderRetryManager } from '../server/autonomous/providerRetryManager.ts';
import {
  SKILL_VERIFICATION_CONTRACTS,
  SkillExecutionEngine,
} from '../server/autonomous/skillExecutionEngine.ts';
import { validatePreviewBundleInWorkspace } from '../server/capabilities/livePreviewValidator.ts';
import { SPECIALIZED_AGENT_CATALOG } from '../server/engineering/agents/catalog.ts';
import { runTypeScriptCheckStage } from '../server/engineering/coordination/stageValidators.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { runMultiLanguageAudit } from '../server/languageDiagnostics.ts';
import { GlobalOrchestrator, type GlobalChatEvent } from '../server/orchestrator.ts';
import { ExecutionCertificationBridge } from '../server/orchestrator/executionCertificationBridge.ts';
import {
  buildStructuredDiagnoses,
  buildValidationSnapshot,
  classifyErrorCategory,
  compareValidationSnapshots,
  PROGRESSIVE_ERROR_CATEGORIES,
  ProgressiveCheckpointManager,
  ProgressiveRepairEngine,
  selectRepairAgentAndSkills,
  sha256Text,
  validateSafeProjectWritePath,
} from '../server/orchestrator/progressiveRepairEngine.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import {
  CSRF_COOKIE_NAME,
  issueSessionToken,
  requireApiSession,
  SESSION_COOKIE_NAME,
} from '../server/security.ts';
import { StudioStore } from '../server/studioStore.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';

function createTempEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b4-data-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b4-ws-'));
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

function writeFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe('M-007 Bloque 4 — Autorreparación Progresiva, Diagnóstico, Rollback y Checkpoints', () => {
  // 1
  it('1. detecta errores reales de TypeScript en disco y los estructura con ubicación exacta', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, {
      'package.json': JSON.stringify({ name: 'ts-err-app', version: '1.0.0', type: 'module' }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true },
        include: ['src/**/*'],
      }),
      'src/calc.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
      'src/main.ts': 'import { add } from "./calc";\nconst total: number = add("bad", 2);\nconsole.log(total);\n',
    });

    const tsStage = await runTypeScriptCheckStage({ projectPath: env.wsDir, runId: 'run-ts-1' });
    expect(tsStage.executed).toBe(true);
    expect(tsStage.ok).toBe(false);

    const diagnoses = buildStructuredDiagnoses({
      projectId: 'proj-ts',
      projectPath: env.wsDir,
      runId: 'run-ts-1',
      executionId: 'exec-ts-1',
      errorLines: tsStage.issues || [],
      failingFiles: tsStage.failingFiles,
    });
    expect(diagnoses.length).toBeGreaterThan(0);
    expect(diagnoses[0].category).toBe('typescript');
    expect(diagnoses[0].affectedFile).toContain('src/main.ts');
  }, 15_000);

  // 2
  it('2. detecta errores reales de sintaxis mediante auditoría multi-lenguaje', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, {
      'src/broken.ts': 'export function broken( {\n  return 1;\n}\n',
    });
    const audit = await runMultiLanguageAudit(env.ws, env.wsDir, 'local');
    expect(audit.ok).toBe(false);
    const errorLines = audit.fileReports.flatMap((r) =>
      r.issues.filter((i) => i.severity === 'error').map((i) => `${r.file}:${i.line} SyntaxError: ${i.message}`)
    );
    const diagnoses = buildStructuredDiagnoses({
      projectId: 'proj-syn',
      projectPath: env.wsDir,
      runId: 'run-syn-1',
      executionId: 'exec-syn-1',
      errorLines,
      failingFiles: ['src/broken.ts'],
    });
    expect(diagnoses.length).toBeGreaterThan(0);
    expect(diagnoses[0].category).toBe('syntax');
    expect(diagnoses[0].causeStatus).toBe('confirmed');
  });

  // 3
  it('3. detecta errores reales de compilación/bundling en workspace', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, {
      'index.html': '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
      'src/main.tsx': 'import { missingFn } from "./missing";\nconsole.log(missingFn());\n',
    });
    const preview = await validatePreviewBundleInWorkspace(env.ws, env.wsDir);
    expect(preview.esbuildBundleOk).toBe(false);
    expect(preview.esbuildBundleError).toBeTruthy();

    const diagnoses = buildStructuredDiagnoses({
      projectId: 'proj-comp',
      projectPath: env.wsDir,
      runId: 'run-comp-1',
      executionId: 'exec-comp-1',
      errorLines: [`[Live Studio esbuild] ${preview.esbuildBundleError}`],
      failingFiles: ['src/main.tsx'],
    });
    expect(diagnoses.length).toBeGreaterThan(0);
    expect(['compilation', 'imports']).toContain(diagnoses[0].category);
  });

  // 4
  it('4. clasifica correctamente mensajes representativos en todas las 14 categorías requeridas', () => {
    const samples: Array<[string, string | undefined, string]> = [
      ['src/a.ts:3 SyntaxError: Unexpected token {', 'src/a.ts', 'syntax'],
      ['[TypeScript strict] src/a.ts(4,5): error TS2339: Property foo does not exist on type Bar', 'src/a.ts', 'typescript'],
      ['[Live Studio esbuild] Build failed with 1 error', 'src/main.tsx', 'compilation'],
      ['TypeError: Cannot read properties of undefined (reading length)', 'src/app.ts', 'runtime'],
      ['[Integridad:UNDECLARED_DEPENDENCY] package.json: paquete lodash no declarado', 'package.json', 'dependencies'],
      ['[Integración exit=1] contract mismatch between worker and client', 'src/worker.ts', 'integration'],
      ['[HTTP Tests] endpoint /api/users returned status 500 request handler failure', 'server/users.ts', 'api'],
      ['REACT_ROUTER_CONTEXT: useNavigate() may be used only in the context of a <BrowserRouter>', 'src/Nav.tsx', 'routes'],
      ['[Import cruzado] src/page.tsx: MISSING_EXPORT No matching export in "./store"', 'src/page.tsx', 'imports'],
      ['[WebGL/Three.js] Invalid hook call inside React component render', 'src/Canvas.tsx', 'components'],
      ['Redux store state corrupt after stale state update', 'src/store.ts', 'state'],
      ['localStorage persistence serialization failed on corrupted store', 'src/storage.ts', 'persistence'],
      ['[Tests exit=1] AssertionError: expected 3 to equal 4', 'tests/math.test.ts', 'tests'],
      ['[Dependencias] INVALID_PACKAGE_JSON in package.json', 'package.json', 'configuration'],
    ];

    const seen = new Set<string>();
    for (const [msg, file, expected] of samples) {
      const cat = classifyErrorCategory(msg, file);
      expect(cat).toBe(expected);
      seen.add(cat);
    }
    expect(seen.size).toBe(PROGRESSIVE_ERROR_CATEGORIES.length);
  });

  // 5
  it('5. diferencia estrictamente entre causa probable y causa confirmada con evidencia en disco', () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, {
      'src/confirmed.ts': 'export const n: number = "x";\n',
    });

    const confirmedDiag = buildStructuredDiagnoses({
      projectId: 'proj-diag',
      projectPath: env.wsDir,
      runId: 'run-diag',
      executionId: 'exec-diag',
      errorLines: ['src/confirmed.ts(1,14): error TS2322: Type string is not assignable to type number'],
      failingFiles: ['src/confirmed.ts'],
    })[0];

    const probableDiag = buildStructuredDiagnoses({
      projectId: 'proj-diag',
      projectPath: env.wsDir,
      runId: 'run-diag',
      executionId: 'exec-diag',
      errorLines: ['Intermittent runtime timeout reported in external callback'],
      failingFiles: [],
    })[0];

    expect(confirmedDiag.causeStatus).toBe('confirmed');
    expect(confirmedDiag.confirmedCause).toContain('TS');
    expect(confirmedDiag.evidence.some((e) => e.includes('src/confirmed.ts'))).toBe(true);

    expect(probableDiag.causeStatus).toBe('probable');
    expect(probableDiag.confirmedCause).toBeUndefined();
    expect(probableDiag.probableCause.length).toBeGreaterThan(10);
  });

  // 6
  it('6. selecciona agente especializado según dominio del problema respetando catálogo 40/40/25', () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    const catalog = env.studioStore.listAgents('local');
    expect(SPECIALIZED_AGENT_CATALOG.length).toBe(40);
    expect(Object.keys(AGENT_SPECIALIZATION_ROUTING).length).toBe(40);
    expect(Object.keys(SKILL_VERIFICATION_CONTRACTS).length).toBe(25);
    expect(env.skillRegistry.list().length).toBe(25);

    const apiDiag = buildStructuredDiagnoses({
      projectId: 'proj-route',
      projectPath: env.wsDir,
      runId: 'run-route',
      executionId: 'exec-route',
      errorLines: ['[HTTP Tests] server/api/orders.ts:12 endpoint status 500 request handler error'],
      failingFiles: ['server/api/orders.ts'],
    })[0];

    const selection = selectRepairAgentAndSkills({
      diagnosis: apiDiag,
      allAgents: catalog,
      ownerUid: 'local',
      projectId: 'proj-route',
      canonicalProjectRoot: env.wsDir,
      runId: 'run-route',
      budgetManager: env.budgetManager,
      skillRegistry: env.skillRegistry,
      skillEngine: env.skillEngine,
    });

    expect(selection.ok).toBe(true);
    expect(['agent-api-dev', 'agent-backend-dev']).toContain(selection.agent?.id);
    expect(selection.agent?.canWriteFiles).toBe(true);
  });

  // 7
  it('7. selecciona Skills compatibles para la categoría y descarta Skills irrelevantes', () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    const catalog = env.studioStore.listAgents('local');

    const dbDiag = buildStructuredDiagnoses({
      projectId: 'proj-sk',
      projectPath: env.wsDir,
      runId: 'run-sk',
      executionId: 'exec-sk',
      errorLines: ['server/db/store.ts:5 sqlite persistence serialization error'],
      failingFiles: ['server/db/store.ts'],
    })[0];

    const selection = selectRepairAgentAndSkills({
      diagnosis: dbDiag,
      allAgents: catalog,
      ownerUid: 'local',
      projectId: 'proj-sk',
      canonicalProjectRoot: env.wsDir,
      runId: 'run-sk',
      skillRegistry: env.skillRegistry,
      skillEngine: env.skillEngine,
    });

    expect(selection.ok).toBe(true);
    expect(selection.selectedSkillIds).toContain('skill-sql-safe-migrations');
    expect(selection.rejectedSkills.some((r) => r.skillId === 'skill-threejs-webgl-3d')).toBe(true);
  });

  // 8
  it('8. rechaza agentes de solo lectura o incompatibles registrando el motivo explícito', () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    const catalog = env.studioStore.listAgents('local');

    const tsDiag = buildStructuredDiagnoses({
      projectId: 'proj-rej',
      projectPath: env.wsDir,
      runId: 'run-rej',
      executionId: 'exec-rej',
      errorLines: ['src/view.tsx(2,1): error TS2322: bad prop'],
      failingFiles: ['src/view.tsx'],
    })[0];

    const selection = selectRepairAgentAndSkills({
      diagnosis: tsDiag,
      allAgents: catalog,
      ownerUid: 'local',
      runId: 'run-rej',
    });

    expect(selection.rejectedAgents.some((r) => r.agentId === 'agent-auditor')).toBe(true);
    expect(selection.rejectedAgents.some((r) => r.agentId === 'agent-researcher')).toBe(true);
    expect(selection.rejectedAgents.some((r) => r.agentId === 'agent-qa-engineer')).toBe(true);

    const readOnlyOnlySelection = selectRepairAgentAndSkills({
      diagnosis: tsDiag,
      allAgents: catalog.filter((a) => !a.canWriteFiles),
      ownerUid: 'local',
      runId: 'run-rej',
    });
    expect(readOnlyOnlySelection.ok).toBe(false);
  });

  // 9
  it('9. crea checkpoint previo a cualquier modificación de disco con diagnóstico y archivos asociados', () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, { 'src/app.ts': 'export const ok = true;\n' });

    const cpMgr = new ProgressiveCheckpointManager(env.dataDir);
    const cp = cpMgr.createCheckpoint({
      ownerUid: 'user-1',
      projectId: 'proj-cp',
      canonicalProjectRoot: env.wsDir,
      runId: 'run-cp',
      executionId: 'exec-cp',
      cycleNumber: 1,
      diagnosisIds: ['diag-1'],
      targetFiles: ['src/app.ts'],
    });

    expect(cp.checkpointId).toMatch(/^cp-/);
    expect(cp.diagnosisIds).toEqual(['diag-1']);
    expect(cp.files).toHaveLength(1);
    expect(cp.files[0].relPath).toBe('src/app.ts');
  });

  // 10
  it('10. verifica integridad SHA-256 y recuperabilidad del checkpoint y bloquea si está corrupto', () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, { 'src/app.ts': 'export const ok = true;\n' });

    const cpMgr = new ProgressiveCheckpointManager(env.dataDir);
    const cp = cpMgr.createCheckpoint({
      ownerUid: 'user-1',
      projectId: 'proj-cp',
      canonicalProjectRoot: env.wsDir,
      runId: 'run-cp',
      executionId: 'exec-cp',
      cycleNumber: 1,
      diagnosisIds: ['diag-1'],
      targetFiles: ['src/app.ts'],
    });

    expect(cp.recoverable).toBe(true);
    expect(cp.files[0].sha256).toBe(sha256Text('export const ok = true;\n'));
    expect(cpMgr.verifyCheckpointRecoverability(cp.checkpointId, 'user-1').recoverable).toBe(true);

    const cpJsonPath = path.join(env.dataDir, 'repair-checkpoints', `${cp.checkpointId}.json`);
    const parsed = JSON.parse(fs.readFileSync(cpJsonPath, 'utf-8'));
    parsed.files[0].content = 'TAMPERED';
    fs.writeFileSync(cpJsonPath, JSON.stringify(parsed), 'utf-8');

    const checkCorrupt = cpMgr.verifyCheckpointRecoverability(cp.checkpointId, 'user-1');
    expect(checkCorrupt.recoverable).toBe(false);
  });

  // 11
  it('11. ejecuta reparación real exitosa modificando el archivo defectuoso en disco', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, {
      'src/val.ts': 'export const n: number = "bad";\n',
    });
    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    const report = await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-11',
      projectPath: env.wsDir,
      runId: 'run-11',
      executionId: 'exec-11',
      allAgents: env.studioStore.listAgents('local'),
      validateWorkspace: async () => {
        const text = fs.readFileSync(path.join(env.wsDir, 'src/val.ts'), 'utf-8');
        const ok = text.includes('= 123');
        return {
          ok,
          errorLines: ok ? [] : ['src/val.ts(1,14): error TS2322: mismatch'],
          failingFiles: ok ? [] : ['src/val.ts'],
        };
      },
      executeRepair: async () => {
        fs.writeFileSync(path.join(env.wsDir, 'src/val.ts'), 'export const n: number = 123;\n', 'utf-8');
        return { touchedFiles: ['src/val.ts'] };
      },
    });

    expect(report.resolved).toBe(true);
    expect(fs.readFileSync(path.join(env.wsDir, 'src/val.ts'), 'utf-8')).toContain('123');
  });

  // 12
  it('12. ejecuta revalidación real posterior a la reparación con compilador tsc real', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, {
      'package.json': JSON.stringify({ name: 'real-reval', version: '1.0.0', type: 'module' }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true },
        include: ['src/**/*'],
      }),
      'src/index.ts': 'export const val: number = "wrong";\n',
    });

    let validationRuns = 0;
    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    const report = await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-12',
      projectPath: env.wsDir,
      runId: 'run-12',
      executionId: 'exec-12',
      allAgents: env.studioStore.listAgents('local'),
      validateWorkspace: async () => {
        validationRuns += 1;
        const tsRes = await runTypeScriptCheckStage({ projectPath: env.wsDir, runId: 'run-12' });
        return {
          ok: tsRes.ok === true,
          errorLines: tsRes.issues || [],
          failingFiles: tsRes.failingFiles,
          typecheckPassed: tsRes.ok,
        };
      },
      executeRepair: async () => {
        fs.writeFileSync(path.join(env.wsDir, 'src/index.ts'), 'export const val: number = 10;\n', 'utf-8');
        return { touchedFiles: ['src/index.ts'] };
      },
    });

    expect(validationRuns).toBe(2);
    expect(report.finalSnapshot.tsErrorCount).toBe(0);
    expect(report.resolved).toBe(true);
  }, 15_000);

  // 13
  it('13. compara resultados antes y después calculando deltas y firmas resueltas', () => {
    const before = buildValidationSnapshot({
      ok: false,
      diagnoses: buildStructuredDiagnoses({
        projectId: 'p',
        projectPath: '/tmp/p',
        runId: 'r',
        executionId: 'e',
        errorLines: ['src/a.ts(1,1): error TS2322: a', 'src/b.ts(2,1): error TS2322: b'],
        failingFiles: ['src/a.ts', 'src/b.ts'],
      }),
      errorLines: ['e1', 'e2'],
      testFilesCount: 0,
      testBaselineHashes: {},
      assertionsCount: 0,
    });
    const afterPartial = buildValidationSnapshot({
      ok: false,
      diagnoses: buildStructuredDiagnoses({
        projectId: 'p',
        projectPath: '/tmp/p',
        runId: 'r',
        executionId: 'e',
        errorLines: ['src/b.ts(2,1): error TS2322: b'],
        failingFiles: ['src/b.ts'],
      }),
      errorLines: ['e2'],
      testFilesCount: 0,
      testBaselineHashes: {},
      assertionsCount: 0,
    });

    const cmp = compareValidationSnapshots(before, afterPartial);
    expect(cmp.verdict).toBe('improved');
    expect(cmp.deltas.tsErrors).toBe(-1);
    expect(cmp.deltas.totalIssues).toBe(-1);
    expect(cmp.resolvedSignatures).toHaveLength(1);
    expect(cmp.remainingSignatures).toHaveLength(1);
  });

  // 14
  it('14. acepta reparación válida conservando cambios y emitiendo eventos completos del ciclo', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, { 'src/a.ts': 'bad' });
    const emitted: string[] = [];

    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    const report = await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-14',
      projectPath: env.wsDir,
      runId: 'run-14',
      executionId: 'exec-14',
      allAgents: env.studioStore.listAgents('local'),
      validateWorkspace: async () => {
        const ok = fs.readFileSync(path.join(env.wsDir, 'src/a.ts'), 'utf-8') === 'good';
        return { ok, errorLines: ok ? [] : ['src/a.ts(1,1): error TS2322: bad'], failingFiles: ok ? [] : ['src/a.ts'] };
      },
      executeRepair: async () => {
        fs.writeFileSync(path.join(env.wsDir, 'src/a.ts'), 'good', 'utf-8');
        return { touchedFiles: ['src/a.ts'] };
      },
      onEvent: (ev) => emitted.push(ev.type),
    });

    expect(report.acceptedCycles).toBe(1);
    expect(report.cycles[0].outcome).toBe('accepted');
    expect(emitted).toEqual([
      'repair_detected',
      'repair_cycle_started',
      'repair_checkpoint_created',
      'repair_applied',
      'repair_compared',
      'repair_completed',
    ]);
  });

  // 15
  it('15. detecta regresión cuando bajan errores pero se rompen funcionalidades o se manipulan pruebas', () => {
    const before = buildValidationSnapshot({
      ok: false,
      diagnoses: buildStructuredDiagnoses({
        projectId: 'p',
        projectPath: '/tmp/p',
        runId: 'r',
        executionId: 'e',
        errorLines: ['src/a.ts(1,1): error TS2322: a', 'src/b.ts(2,1): error TS2322: b'],
        failingFiles: ['src/a.ts', 'src/b.ts'],
      }),
      errorLines: ['e1', 'e2'],
      criticalTaskStatus: 'ok',
      functionalChecksPassed: 4,
      functionalChecksFailed: 0,
      testFilesCount: 1,
      testBaselineHashes: { 'tests/app.test.ts': 'hash-orig' },
      assertionsCount: 5,
    });

    const brokenFunctionality = buildValidationSnapshot({
      ok: false,
      diagnoses: buildStructuredDiagnoses({
        projectId: 'p',
        projectPath: '/tmp/p',
        runId: 'r',
        executionId: 'e',
        errorLines: ['src/b.ts(2,1): error TS2322: b'],
        failingFiles: ['src/b.ts'],
      }),
      errorLines: ['e2'],
      criticalTaskStatus: 'failed',
      functionalChecksPassed: 2,
      functionalChecksFailed: 2,
      testFilesCount: 1,
      testBaselineHashes: { 'tests/app.test.ts': 'hash-orig' },
      assertionsCount: 5,
    });

    const resA = compareValidationSnapshots(before, brokenFunctionality);
    expect(resA.verdict).toBe('regressed');
    expect(resA.accepted).toBe(false);
    expect(resA.functionalRegressionDetected).toBe(true);

    const tamperedTests = buildValidationSnapshot({
      ok: true,
      diagnoses: [],
      errorLines: [],
      criticalTaskStatus: 'ok',
      testFilesCount: 0,
      testBaselineHashes: {},
      assertionsCount: 0,
    });

    const resB = compareValidationSnapshots(before, tamperedTests, { allowTestEdits: false });
    expect(resB.verdict).toBe('regressed');
    expect(resB.accepted).toBe(false);
    expect(resB.testTamperingDetected).toBe(true);
  });

  // 16
  it('16. ejecuta rollback automático cuando la reparación empeora el proyecto', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, {
      'src/target.ts': 'export const broken: number = "bad";\n',
    });

    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    const report = await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-16',
      projectPath: env.wsDir,
      runId: 'run-16',
      executionId: 'exec-16',
      allAgents: env.studioStore.listAgents('local'),
      limits: { maxRepairsPerRun: 1 },
      validateWorkspace: async () => {
        const text = fs.readFileSync(path.join(env.wsDir, 'src/target.ts'), 'utf-8');
        const lines = text.split('\n').filter((l) => l.includes('error') || l.includes('"bad"') || l.includes('bad2'));
        return {
          ok: false,
          errorLines: lines.map((_, i) => `src/target.ts(${i + 1},1): error TS2322: e${i}`),
          failingFiles: ['src/target.ts'],
        };
      },
      executeRepair: async () => {
        fs.writeFileSync(
          path.join(env.wsDir, 'src/target.ts'),
          'export const broken: number = "bad";\nexport const bad2 = error;\nexport const bad3 = error;\n',
          'utf-8'
        );
        return { touchedFiles: ['src/target.ts'] };
      },
    });

    expect(report.rolledBackCycles).toBe(1);
    expect(report.cycles[0].outcome).toBe('rolled_back');
    expect(fs.readFileSync(path.join(env.wsDir, 'src/target.ts'), 'utf-8')).toBe('export const broken: number = "bad";\n');
  });

  // 17
  it('17. verifica hashes SHA-256 restaurados en rollback y elimina archivos nuevos creados por reparación fallida', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    const initialText = 'export const orig = "bad";\n';
    writeFiles(env.wsDir, { 'src/target.ts': initialText });
    const expectedSha = sha256Text(initialText);

    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    const report = await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-17',
      projectPath: env.wsDir,
      runId: 'run-17',
      executionId: 'exec-17',
      allAgents: env.studioStore.listAgents('local'),
      limits: { maxRepairsPerRun: 1 },
      validateWorkspace: async () => {
        const hasStray = fs.existsSync(path.join(env.wsDir, 'src/stray.ts'));
        return {
          ok: false,
          errorLines: hasStray
            ? ['src/target.ts(1,1): error TS2322: e1', 'src/stray.ts(1,1): error TS2322: e2']
            : ['src/target.ts(1,1): error TS2322: e1'],
          failingFiles: hasStray ? ['src/target.ts', 'src/stray.ts'] : ['src/target.ts'],
        };
      },
      executeRepair: async () => {
        fs.writeFileSync(path.join(env.wsDir, 'src/target.ts'), 'export const brokenAgain = 1;\n', 'utf-8');
        fs.writeFileSync(path.join(env.wsDir, 'src/stray.ts'), 'export const stray = 1;\n', 'utf-8');
        return { touchedFiles: ['src/target.ts', 'src/stray.ts'] };
      },
    });

    const rbReport = report.cycles[0].rollbackReport!;
    expect(rbReport.allVerified).toBe(true);
    expect(rbReport.results.some((r) => r.relPath === 'src/target.ts' && r.actualSha256 === expectedSha)).toBe(true);
    expect(rbReport.results.some((r) => r.relPath === 'src/stray.ts' && r.deleted === true)).toBe(true);
    expect(fs.existsSync(path.join(env.wsDir, 'src/stray.ts'))).toBe(false);
  });

  // 18
  it('18. preserva intactos los cambios previos del usuario tras rollback de una reparación posterior', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    const userPriorFeature = '// Feature implementada previamente por el usuario\nexport const userV2 = true;\n';
    const targetBeforeRepair = '// Cambio previo usuario en modulo\nexport const broken: number = "bad";\n';
    writeFiles(env.wsDir, {
      'src/target.ts': targetBeforeRepair,
      'src/userFeature.ts': userPriorFeature,
    });

    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-18',
      projectPath: env.wsDir,
      runId: 'run-18',
      executionId: 'exec-18',
      allAgents: env.studioStore.listAgents('local'),
      limits: { maxRepairsPerRun: 1 },
      validateWorkspace: async () => {
        const text = fs.readFileSync(path.join(env.wsDir, 'src/target.ts'), 'utf-8');
        return {
          ok: false,
          errorLines: text.includes('extraErr')
            ? ['src/target.ts(1,1): error TS2322: 1', 'src/target.ts(2,1): error TS2322: 2']
            : ['src/target.ts(1,1): error TS2322: 1'],
          failingFiles: ['src/target.ts'],
        };
      },
      executeRepair: async () => {
        fs.writeFileSync(path.join(env.wsDir, 'src/target.ts'), 'extraErr', 'utf-8');
        return { touchedFiles: ['src/target.ts'] };
      },
    });

    expect(sha256Text(fs.readFileSync(path.join(env.wsDir, 'src/target.ts'), 'utf-8'))).toBe(
      sha256Text(targetBeforeRepair)
    );
    expect(sha256Text(fs.readFileSync(path.join(env.wsDir, 'src/userFeature.ts'), 'utf-8'))).toBe(
      sha256Text(userPriorFeature)
    );
  });

  // 19
  it('19. detecta modificación concurrente del usuario durante reparación y detiene rollback sin sobrescribir', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, {
      'src/shared.ts': 'export const count: number = "err";\n',
    });

    const userExternalContent = '// EDICION CONCURRENTE DEL USUARIO QUE NO DEBE PERDERSE\nexport const count: number = "still_err";\n';
    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    let validateCalls = 0;

    const report = await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-conc',
      projectPath: env.wsDir,
      runId: 'run-conc',
      executionId: 'exec-conc',
      allAgents: env.studioStore.listAgents('local'),
      validateWorkspace: async () => {
        validateCalls += 1;
        if (validateCalls === 2) {
          fs.writeFileSync(path.join(env.wsDir, 'src/shared.ts'), userExternalContent, 'utf-8');
          return {
            ok: false,
            errorLines: ['src/shared.ts(1,1): error TS2322: 1', 'src/shared.ts(2,1): error TS2322: 2'],
            failingFiles: ['src/shared.ts'],
          };
        }
        return {
          ok: false,
          errorLines: ['src/shared.ts(1,1): error TS2322: 1'],
          failingFiles: ['src/shared.ts'],
        };
      },
      executeRepair: async () => {
        fs.writeFileSync(path.join(env.wsDir, 'src/shared.ts'), 'export const count: number = "bad2";\n', 'utf-8');
        return { touchedFiles: ['src/shared.ts'] };
      },
    });

    expect(report.stopReason).toBe('concurrent_modification_detected');
    expect(report.cycles[0].outcome).toBe('halted_concurrent_edit');
    expect(fs.readFileSync(path.join(env.wsDir, 'src/shared.ts'), 'utf-8')).toBe(userExternalContent);
  });

  // 20
  it('20. bloquea repetir la misma reparación ya fallida sin nueva evidencia', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, { 'src/service.ts': 'export const s: number = "broken";\n' });

    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    const dupReport = await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-dup',
      projectPath: env.wsDir,
      runId: 'run-dup',
      executionId: 'exec-dup',
      allAgents: env.studioStore.listAgents('local'),
      limits: {
        maxRepairsPerRun: 10,
        maxDiagnosticsRepeats: 10,
        maxRepairsPerFile: 10,
        maxConsecutiveNoProgress: 10,
      },
      validateWorkspace: async () => ({
        ok: false,
        errorLines: ['src/service.ts(1,14): error TS2322: identical unbroken message'],
        failingFiles: ['src/service.ts'],
      }),
      executeRepair: async () => ({ touchedFiles: [] }),
    });

    expect(dupReport.resolved).toBe(false);
    expect(dupReport.duplicateRepairsBlocked).toBeGreaterThan(0);
    expect(dupReport.stopReason).toBe('duplicate_failed_repair_blocked');
  });

  // 21
  it('21. replanifica con nueva estrategia y agente alternativo tras un intento fallido', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, { 'src/service.ts': 'export const s: number = "broken";\n' });

    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    const usedStrategies: string[] = [];
    const usedAgents: string[] = [];
    const replanReasons: Array<string | undefined> = [];

    const replanReport = await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-replan',
      projectPath: env.wsDir,
      runId: 'run-replan',
      executionId: 'exec-replan',
      allAgents: env.studioStore.listAgents('local'),
      limits: { maxRepairsPerRun: 5, maxDiagnosticsRepeats: 4, maxConsecutiveNoProgress: 4 },
      validateWorkspace: async () => {
        const content = fs.readFileSync(path.join(env.wsDir, 'src/service.ts'), 'utf-8');
        if (content.includes('= 100')) {
          return { ok: true, errorLines: [], failingFiles: [] };
        }
        return {
          ok: false,
          errorLines: ['src/service.ts(1,14): error TS2322: Type string is not assignable to type number'],
          failingFiles: ['src/service.ts'],
        };
      },
      executeRepair: async (ctx) => {
        usedStrategies.push(ctx.strategy);
        usedAgents.push(ctx.agent.id);
        replanReasons.push(ctx.replanReason);
        if (ctx.cycleNumber === 1) {
          return { touchedFiles: [] };
        }
        fs.writeFileSync(path.join(env.wsDir, 'src/service.ts'), 'export const s: number = 100;\n', 'utf-8');
        return { touchedFiles: ['src/service.ts'] };
      },
    });

    expect(replanReport.resolved).toBe(true);
    expect(replanReport.replanCount).toBe(1);
    expect(replanReport.cycles[1].replanFromCycle).toBe(1);
    expect(usedStrategies[0]).not.toBe(usedStrategies[1]);
    expect(usedAgents[0]).not.toBe(usedAgents[1]);
    expect(replanReasons[1]).toContain('Replanificando');
  });

  // 22
  it('22. se detiene de forma controlada cuando se agota el presupuesto M-004', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, { 'src/a.ts': 'export const a = 1;\n' });

    env.budgetManager.setMode('local', 'CUSTOM', { maxExecutionCalls: 1 }, 'proj-budget');
    const effLimits = env.budgetManager.getEffectiveLimits('local', 'proj-budget');
    const usedRes = env.budgetManager.reserveBudget({
      identity: {
        ownerUid: 'local',
        projectId: 'proj-budget',
        canonicalProjectRoot: env.wsDir,
        runId: 'run-budget-stop',
        executionId: 'run-budget-stop',
      },
      estimatedTokens: 10,
      estimatedCalls: effLimits.maxExecutionCalls,
    });
    if (usedRes.reservationId) {
      env.budgetManager.settleUsage({
        reservationId: usedRes.reservationId,
        actualInputTokens: 5,
        actualOutputTokens: 5,
        actualTotalTokens: 10,
        completedCalls: effLimits.maxExecutionCalls,
      });
    }

    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    const report = await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-budget',
      projectPath: env.wsDir,
      runId: 'run-budget-stop',
      executionId: 'run-budget-stop',
      allAgents: env.studioStore.listAgents('local'),
      budgetManager: env.budgetManager,
      validateWorkspace: async () => ({
        ok: false,
        errorLines: ['src/a.ts(1,1): error TS2322: mismatch'],
        failingFiles: ['src/a.ts'],
      }),
      executeRepair: async () => {
        throw new Error('should not execute without budget');
      },
    });

    expect(report.stopReason).toBe('budget_exhausted');
    expect(report.cyclesAttempted).toBe(0);
  });

  // 23
  it('23. integra recuperación/fallback de proveedores M-005 durante una reparación real en GlobalOrchestrator', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, {
      'package.json': JSON.stringify({
        name: 'm005-rep',
        version: '1.0.0',
        type: 'module',
        scripts: { test: 'node --test tests/' },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true },
        include: ['src/**/*'],
      }),
      'src/app.ts': 'export const n: number = "broken";\n',
      'tests/app.test.mjs':
        'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => assert.equal(1, 1));\n',
    });

    env.studioStore.updateSettings({ freeModeOnly: false, allowPaidModels: true }, 'local');
    env.providers.upsert(
      'Pollinations',
      {
        url: 'https://text.pollinations.ai/openai',
        model: 'openai',
        enabled: true,
        key: '',
        priority: 1,
      },
      'local'
    );
    env.providers.upsert(
      'Groq',
      {
        url: 'https://api.groq.com/openai/v1/chat/completions',
        model: 'llama-3.3-70b-versatile',
        enabled: true,
        key: 'gsk_test_fake_groq_key_1234567890',
        priority: 2,
      },
      'local'
    );

    let firstFailedRepairProvider: string | null = null;
    env.providers.askStream = async function* (messages, providerName) {
      const userContent = messages.map((m) => m.content).join('\n');
      const isRepairStage = userContent.includes('REPARACIÓN AUTÓNOMA PROGRESIVA');
      if (isRepairStage) {
        if (!firstFailedRepairProvider) firstFailedRepairProvider = providerName;
        if (providerName === firstFailedRepairProvider) {
          throw Object.assign(new Error(`ERR_MODEL_RETIRED model_retired on ${providerName}`), {
            code: 'ERR_MODEL_RETIRED',
            status: 410,
          });
        }
      }
      const fixedAction = isRepairStage
        ? '```minato-actions\n{"files":[{"path":"src/app.ts","action":"modify","edits":[{"search":"\\"still_broken\\"","replace":"7"}]}]}\n```'
        : '```minato-actions\n{"files":[{"path":"src/app.ts","action":"modify","edits":[{"search":"\\"broken\\"","replace":"\\"still_broken\\""}]}]}\n```';
      yield { event: 'chunk', delta: fixedAction };
      yield { event: 'done', provider: providerName, model: 'test-model', response: fixedAction };
    } as typeof env.providers.askStream;

    const events: GlobalChatEvent[] = [];
    for await (const ev of env.orchestrator.runStream({
      instruction: 'Corrige src/app.ts',
      agentIds: ['agent-build-fixer'],
      mode: 'parallel',
      coordinationMode: 'manual',
      allowWorkspaceWrite: true,
      autoSelectAgents: false,
      allowPaid: true,
      maxRounds: 1,
      orchestratorProvider: 'Pollinations',
      orchestratorModel: 'openai',
      projectPath: env.wsDir,
      ownerUid: 'local',
    })) {
      events.push(ev);
    }

    const doneEv = events.find((e) => e.event === 'run_done');
    expect(doneEv?.event).toBe('run_done');
    if (doneEv?.event === 'run_done') {
      expect(firstFailedRepairProvider).toBeTruthy();
      expect(doneEv.run.recoveryLog?.length || 0).toBeGreaterThan(0);
      expect(doneEv.run.recoveryLog?.[0]?.fromProvider).toBe(firstFailedRepairProvider);
      expect(doneEv.run.recoveryLog?.[0]?.toProvider).not.toBe(firstFailedRepairProvider);
      expect(doneEv.run.engineering?.progressiveRepair?.resolved).toBe(true);
      expect(doneEv.run.engineering?.progressiveRepair?.acceptedCycles).toBe(1);
    }
    const repReportEv = events.find((e) => e.event === 'progressive_repair_report');
    expect(repReportEv?.event).toBe('progressive_repair_report');
    if (repReportEv?.event === 'progressive_repair_report') {
      expect(repReportEv.report.cycles[0]?.providerRecoveryCount).toBeGreaterThan(0);
    }
  }, 20_000);

  // 24
  it('24. cancela el ciclo progresivo de forma segura mediante AbortSignal', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, { 'src/x.ts': 'export const x = 1;\n' });

    const abortCtrl = new AbortController();
    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    const report = await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-abort',
      projectPath: env.wsDir,
      runId: 'run-abort',
      executionId: 'exec-abort',
      allAgents: env.studioStore.listAgents('local'),
      signal: abortCtrl.signal,
      validateWorkspace: async () => ({
        ok: false,
        errorLines: ['src/x.ts(1,1): error TS2322: bad'],
        failingFiles: ['src/x.ts'],
      }),
      executeRepair: async () => {
        abortCtrl.abort();
        return { touchedFiles: [] };
      },
    });

    expect(report.stopReason).toBe('cancelled');
  });

  // 25
  it('25. detiene el ciclo por límite de tiempo configurable (maxDurationMs)', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, { 'src/t.ts': 'export const t = 1;\n' });

    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    const report = await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-time',
      projectPath: env.wsDir,
      runId: 'run-time',
      executionId: 'exec-time',
      allAgents: env.studioStore.listAgents('local'),
      limits: { maxDurationMs: 25, maxRepairsPerRun: 10 },
      validateWorkspace: async () => ({
        ok: false,
        errorLines: ['src/t.ts(1,1): error TS2322: err'],
        failingFiles: ['src/t.ts'],
      }),
      executeRepair: async (ctx) => {
        await new Promise((r) => setTimeout(r, 35));
        fs.writeFileSync(path.join(env.wsDir, 'src/t.ts'), `export const t = ${ctx.cycleNumber};\n`, 'utf-8');
        return { touchedFiles: ['src/t.ts'] };
      },
    });

    expect(report.stopReason).toBe('timeout');
    expect(report.cyclesAttempted).toBeGreaterThanOrEqual(1);
    expect(report.cyclesAttempted).toBeLessThan(10);
  });

  // 26
  it('26. respeta límite máximo configurable de reparaciones y supera el antiguo tope fijo de 3 cuando hay progreso', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, {
      'src/f1.ts': 'err',
      'src/f2.ts': 'err',
      'src/f3.ts': 'err',
      'src/f4.ts': 'err',
      'src/f5.ts': 'err',
    });

    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });
    const report = await engine.runProgressiveRepairLoop({
      ownerUid: 'local',
      projectId: 'proj-limit',
      projectPath: env.wsDir,
      runId: 'run-limit',
      executionId: 'exec-limit',
      allAgents: env.studioStore.listAgents('local'),
      limits: { maxRepairsPerRun: 4, maxRepairsPerFile: 4, maxConsecutiveNoProgress: 4 },
      validateWorkspace: async () => {
        const remaining = ['src/f1.ts', 'src/f2.ts', 'src/f3.ts', 'src/f4.ts', 'src/f5.ts'].filter(
          (f) => fs.readFileSync(path.join(env.wsDir, f), 'utf-8') === 'err'
        );
        return {
          ok: remaining.length === 0,
          errorLines: remaining.map((f) => `${f}(1,1): error TS2322: bad`),
          failingFiles: remaining,
        };
      },
      executeRepair: async (ctx) => {
        fs.writeFileSync(path.join(env.wsDir, ctx.diagnosis.affectedFile), 'fixed', 'utf-8');
        return { touchedFiles: [ctx.diagnosis.affectedFile] };
      },
    });

    expect(report.cyclesAttempted).toBe(4);
    expect(report.acceptedCycles).toBe(4);
    expect(report.stopReason).toBe('max_repairs_reached');
    expect(report.remainingDiagnosticsCount).toBe(1);
  });

  // 27
  it('27. rechaza escritura/reparación en rutas fuera de raíz autorizada, path traversal, .env o symlinks externos', () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b4-outside-'));
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outsideDir, 'secret.ts'), 'secret', 'utf-8');
    fs.symlinkSync(path.join(outsideDir, 'secret.ts'), path.join(env.wsDir, 'escape-link.ts'));

    expect(validateSafeProjectWritePath('../outside.ts', env.wsDir).safe).toBe(false);
    expect(validateSafeProjectWritePath(path.join(outsideDir, 'secret.ts'), env.wsDir).safe).toBe(false);
    expect(validateSafeProjectWritePath('.env', env.wsDir).safe).toBe(false);
    expect(validateSafeProjectWritePath('firestore.rules', env.wsDir).safe).toBe(false);
    expect(validateSafeProjectWritePath('escape-link.ts', env.wsDir).safe).toBe(false);
    expect(validateSafeProjectWritePath('tests/unit.test.ts', env.wsDir, false).safe).toBe(false);
    expect(validateSafeProjectWritePath('src/valid.ts', env.wsDir).safe).toBe(true);
  });

  // 28
  it('28. impide que un usuario lea, verifique o restaure checkpoints o informes de otro usuario', () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, { 'src/priv.ts': 'export const secret = 1;\n' });

    const cpMgr = new ProgressiveCheckpointManager(env.dataDir);
    const cpA = cpMgr.createCheckpoint({
      ownerUid: 'user-A',
      projectId: 'proj-A',
      canonicalProjectRoot: env.wsDir,
      runId: 'run-A',
      executionId: 'exec-A',
      cycleNumber: 1,
      diagnosisIds: ['d1'],
      targetFiles: ['src/priv.ts'],
    });

    expect(cpMgr.getCheckpoint(cpA.checkpointId, 'user-A')).not.toBeNull();
    expect(cpMgr.getCheckpoint(cpA.checkpointId, 'user-B')).toBeNull();
    expect(cpMgr.listCheckpointsForRun('run-A', 'user-B')).toHaveLength(0);
    expect(cpMgr.verifyCheckpointRecoverability(cpA.checkpointId, 'user-B').recoverable).toBe(false);
    expect(cpMgr.rollbackCheckpoint(cpA.checkpointId, 'user-B').ok).toBe(false);
  });

  // 29
  it('29. integra verificación post-reparación con ExecutionCertificationBridge (M-002 / M-003)', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    writeFiles(env.wsDir, {
      'package.json': JSON.stringify({ name: 'cert-rep', version: '1.0.0', type: 'module' }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true },
        include: ['src/**/*'],
      }),
      'src/mod.ts': 'export const value: number = 42;\n',
    });

    const tsAfter = await runTypeScriptCheckStage({ projectPath: env.wsDir, runId: 'run-cert' });
    const cert = env.bridge.certifyRun({
      ownerUid: 'local',
      projectId: 'proj-cert',
      projectPath: env.wsDir,
      canonicalProjectRoot: env.wsDir,
      runId: 'run-cert',
      executionId: 'run-cert',
      instruction: 'Repara src/mod.ts',
      allowWorkspaceWrite: true,
      executions: [
        {
          agentId: 'agent-build-fixer',
          agentName: 'Build Fixer',
          role: 'developer',
          specialty: 'repair',
          providerName: 'Pollinations',
          modelId: 'openai',
          status: 'completed',
          task: 'Repair src/mod.ts',
          round: 1,
          progress: 100,
          output: 'Reparado',
          touchedFiles: ['src/mod.ts'],
          toolLogs: [
            {
              id: 't1',
              timestamp: new Date().toISOString(),
              agentId: 'agent-build-fixer',
              agentName: 'Build Fixer',
              tool: 'workspace_write',
              target: 'src/mod.ts',
              status: 'ok',
              summary: 'src/mod.ts reparado',
            },
          ],
        },
      ],
      touchedFiles: ['src/mod.ts'],
      validationSummary: {
        ok: tsAfter.ok === true,
        dependencyStatus: 'ok',
        missingPackages: [],
        crossModuleOk: true,
        crossModuleIssues: 0,
        webglOk: true,
        webglCheckedFiles: 0,
        testsExecuted: false,
        testsPassed: null,
        typecheckExecuted: tsAfter.executed,
        typecheckPassed: tsAfter.ok ?? null,
        buildExecuted: false,
        buildPassed: null,
        projectPath: env.wsDir,
        repairAttempts: 1,
        liveStudioReady: false,
      },
    });

    expect(cert.certification.certified).toBe(true);
    expect(cert.certification.unifiedState).toBe('SUCCEEDED');
    expect(cert.certification.validations.typecheck).toBe('PASS');
    expect(cert.certification.files[0].sha256).toBe(sha256Text('export const value: number = 42;\n'));
  }, 15_000);

  // 30
  it('30. ejecuta flujo completo de autorreparación progresiva en /api/global-chat/stream SSE y endpoint aislado', async () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);

    const projectInSandbox = fs.mkdtempSync(path.join(os.tmpdir(), `m007-b4-sse-${crypto.randomUUID().slice(0, 8)}-`));
    env.ws.authorizeProject(projectInSandbox, 'user-sse-a');
    cleanups.push(() => {
      fs.rmSync(projectInSandbox, { recursive: true, force: true });
    });

    writeFiles(projectInSandbox, {
      'package.json': JSON.stringify({
        name: 'sse-fix',
        version: '1.0.0',
        type: 'module',
        scripts: { test: 'node --test tests/' },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true },
        include: ['src/**/*'],
      }),
      'src/widget.ts': 'export const count: number = "bad";\n',
      'tests/widget.test.mjs':
        'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("smoke", () => assert.equal(1 + 1, 2));\n',
    });

    env.providers.askStream = async function* (messages, providerName) {
      const userText = messages.map((m) => m.content).join('\n');
      const isRepair = userText.includes('REPARACIÓN AUTÓNOMA PROGRESIVA');
      const reply = isRepair
        ? '```minato-actions\n{"files":[{"path":"src/widget.ts","action":"modify","edits":[{"search":"\\"still_bad\\"","replace":"99"}]}]}\n```'
        : '```minato-actions\n{"files":[{"path":"src/widget.ts","action":"modify","edits":[{"search":"\\"bad\\"","replace":"\\"still_bad\\""}]}]}\n```';
      yield { event: 'chunk', delta: reply };
      yield { event: 'done', provider: providerName, model: 'openai', response: reply };
    } as typeof env.providers.askStream;

    const app = express();
    app.use(express.json());
    app.use('/api', requireApiSession);
    app.use('/api', createGlobalChatRouter(env.studioStore, env.providers, env.orchestrator));

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(() => {
      server.close();
    });

    const sessionA = issueSessionToken('workspace', { uid: 'user-sse-a' });
    const sessionB = issueSessionToken('workspace', { uid: 'user-sse-b' });

    const sseRes = await fetch(`${baseUrl}/api/global-chat/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'MinatoStudio',
        'X-Minato-Session': sessionA.token,
        'X-Minato-CSRF': sessionA.csrfToken,
        Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionA.token)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(sessionA.csrfToken)}`,
      },
      body: JSON.stringify({
        instruction: 'Corrige src/widget.ts',
        agentIds: ['agent-build-fixer'],
        mode: 'parallel',
        coordinationMode: 'manual',
        allowWorkspaceWrite: true,
        autoSelectAgents: false,
        maxRounds: 1,
        orchestratorProvider: 'Pollinations',
        orchestratorModel: 'openai',
        projectPath: projectInSandbox,
        repairLimits: { maxRepairsPerRun: 5 },
      }),
    });

    expect(sseRes.status).toBe(200);
    const bodyText = await sseRes.text();
    const events: GlobalChatEvent[] = bodyText
      .split('\n\n')
      .map((chunk) => {
        const dataLine = chunk
          .split('\n')
          .find((l) => l.startsWith('data: '));
        if (!dataLine) return null;
        return JSON.parse(dataLine.slice(6)) as GlobalChatEvent;
      })
      .filter((e): e is GlobalChatEvent => Boolean(e));

    expect(events.some((e) => e.event === 'progressive_repair_event')).toBe(true);
    expect(events.some((e) => e.event === 'checkpoint_saved')).toBe(true);
    expect(events.some((e) => e.event === 'progressive_repair_report')).toBe(true);
    expect(events.some((e) => e.event === 'execution_certified')).toBe(true);

    const runDone = events.find((e) => e.event === 'run_done');
    expect(runDone?.event).toBe('run_done');
    const runId = runDone?.event === 'run_done' ? runDone.run.id : '';
    expect(runId).toBeTruthy();

    if (runDone?.event === 'run_done') {
      expect(runDone.run.status).toBe('completed');
      expect(runDone.run.engineering?.progressiveRepair?.resolved).toBe(true);
      expect(runDone.run.engineering?.certification?.certified).toBe(true);
    }

    const inspectA = await fetch(`${baseUrl}/api/global-chat/runs/${runId}/progressive-repair`, {
      headers: {
        'X-Minato-Session': sessionA.token,
        Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionA.token)}`,
      },
    });
    expect(inspectA.status).toBe(200);
    const jsonA = (await inspectA.json()) as {
      ok: boolean;
      progressiveRepair: { resolved: boolean; checkpointsCreated: number };
      checkpoints: Array<{ checkpointId: string }>;
    };
    expect(jsonA.ok).toBe(true);
    expect(jsonA.progressiveRepair.resolved).toBe(true);
    expect(jsonA.checkpoints.length).toBeGreaterThanOrEqual(1);

    const inspectB = await fetch(`${baseUrl}/api/global-chat/runs/${runId}/progressive-repair`, {
      headers: {
        'X-Minato-Session': sessionB.token,
        Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionB.token)}`,
      },
    });
    expect(inspectB.status).toBe(404);
  }, 20_000);

  // 31 (Bonus: Coordinación paralela sin conflictos de propiedad de archivos)
  it('31. coordina lotes paralelos de reparación separando diagnósticos con archivos o dependencias solapadas', () => {
    const env = createTempEnv();
    cleanups.push(env.cleanup);
    const engine = new ProgressiveRepairEngine({ dataRoot: env.dataDir });

    const diags = buildStructuredDiagnoses({
      projectId: 'proj-par',
      projectPath: env.wsDir,
      runId: 'run-par',
      executionId: 'exec-par',
      errorLines: [
        'src/a.ts(1,1): error TS2322: errA',
        'src/b.ts(2,1): error TS2322: errB',
        'src/a.ts(4,1): error TS2339: errA2',
      ],
      failingFiles: ['src/a.ts', 'src/b.ts'],
      dependencyMap: {
        'src/a.ts': ['src/shared.ts'],
        'src/b.ts': ['src/other.ts'],
      },
    });

    const batches = engine.partitionNonConflictingDiagnoses(diags, 2);
    expect(batches.length).toBeGreaterThanOrEqual(2);
    // First batch pairs src/a.ts + src/b.ts (disjoint), while second diagnosis on src/a.ts stays isolated in batch 2
    expect(batches[0].map((d) => d.affectedFile).sort()).toEqual(['src/a.ts', 'src/b.ts']);
  });
});
