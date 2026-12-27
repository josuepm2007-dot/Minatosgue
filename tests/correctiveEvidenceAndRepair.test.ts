import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentBudgetManager } from '../server/autonomous/agentBudgetManager.ts';
import { ExecutionVerifier } from '../server/autonomous/executionVerifier.ts';
import { ProviderRetryManager } from '../server/autonomous/providerRetryManager.ts';
import { SkillExecutionEngine } from '../server/autonomous/skillExecutionEngine.ts';
import { ConsensusEngine } from '../server/engineering/consensus/engine.ts';
import { MinatoEngineeringCore } from '../server/engineering/core.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { extractMinatoActions, GlobalOrchestrator } from '../server/orchestrator.ts';
import { ExecutionCertificationBridge } from '../server/orchestrator/executionCertificationBridge.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { StudioStore } from '../server/studioStore.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import type { GlobalAgentExecution, GlobalChatEvent, GlobalChatRun } from '../server/types.ts';

function makeAgentExecution(
  agentId: string,
  agentName: string,
  role: GlobalAgentExecution['role'],
  partial?: Partial<GlobalAgentExecution>
): GlobalAgentExecution {
  const now = new Date().toISOString();
  return {
    agentId,
    agentName,
    role,
    providerName: 'Pollinations',
    modelId: 'openai',
    assignedTask: 'Test task',
    status: 'completed',
    progress: 100,
    output: 'Análisis técnico generado por el modelo.',
    startedAt: now,
    finishedAt: now,
    durationMs: 25,
    toolLogs: [],
    touchedFiles: [],
    ...partial,
  };
}

function createTempOrchestratorEnv() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-corrective-test-'));
  const dataDir = path.join(rootDir, 'data');
  const wsDir = path.join(rootDir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  const prevDataDir = process.env.MINATO_DATA_DIR;
  process.env.MINATO_DATA_DIR = dataDir;

  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker, dataDir);
  const studioStore = new StudioStore(dataDir);
  const workspace = new WorkspaceManager();
  workspace.authorizeProject(wsDir);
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
    workspace,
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
  const bridge = new ExecutionCertificationBridge(verifier);

  return {
    rootDir,
    dataDir,
    wsDir,
    tracker,
    providers,
    workspace,
    studioStore,
    orchestrator,
    bridge,
    cleanup: () => {
      if (prevDataDir !== undefined) {
        process.env.MINATO_DATA_DIR = prevDataDir;
      } else {
        delete process.env.MINATO_DATA_DIR;
      }
      try {
        fs.rmSync(rootDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    },
  };
}

describe('Fase Correctiva — Evidencia 5-Categorías, Consenso y Autorreparación Real', () => {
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

  it('1. ConsensusEngine elimina falso Insufficient Evidence en análisis LLM real (AI_ANALYSIS) y lectura (TOOL_EVIDENCE) sin sobre-aprobar consenso', () => {
    const consensus = new ConsensusEngine();

    // Regla 7: LLM real sin tools/archivos no debe dar falso "Insufficient Evidence",
    // pero tampoco debe llegar a "Consensus Reached" (Regla 1 y 5).
    const aiOnlyEval = consensus.evaluate([
      {
        agentId: 'agent-architect',
        agentName: 'Arquitecto',
        role: 'architect',
        providerName: 'Pollinations',
        modelId: 'openai',
        diagnosis: 'El módulo src/calculator.ts asigna un string a una variable tipada como number.',
        rootCause: 'Error de tipo TS2322 en suma',
        proposedActions: [],
        affectedFiles: [],
        requiredTests: [],
        evidence: [],
        evidenceClassifications: {
          AI_ANALYSIS: ['LLM Pollinations/openai: 84 chars'],
        },
        aiAnalysisPresent: true,
        readOnlyAnalysis: true,
        riskScore: 2,
        confidence: 0.78,
      },
      {
        agentId: 'agent-developer',
        agentName: 'Programador',
        role: 'developer',
        providerName: 'Pollinations',
        modelId: 'openai-large',
        diagnosis: 'TS2322 en src/calculator.ts porque la suma concatena string en vez de number.',
        rootCause: 'Error de tipo TS2322 en suma',
        proposedActions: [],
        affectedFiles: [],
        requiredTests: [],
        evidence: [],
        evidenceClassifications: {
          AI_ANALYSIS: ['LLM Pollinations/openai-large: 82 chars'],
        },
        aiAnalysisPresent: true,
        readOnlyAnalysis: true,
        riskScore: 2,
        confidence: 0.78,
      },
    ]);

    expect(aiOnlyEval.status).not.toBe('Insufficient Evidence');
    expect(aiOnlyEval.status).toBe('Partial Consensus');
    expect(aiOnlyEval.evidenceScore).toBeGreaterThanOrEqual(0.35);
    expect(aiOnlyEval.evidenceBreakdown?.AI_ANALYSIS).toBe(2);
    expect(aiOnlyEval.evidenceBreakdown?.FILE_MODIFICATION).toBe(0);
    expect(aiOnlyEval.requiresHumanReview).toBe(true);

    // Regla 2: Consulta de lectura con TOOL_EVIDENCE e inspectedFiles aporta evidencia sin modificar archivos
    const readOnlyToolsEval = consensus.evaluate([
      {
        agentId: 'agent-auditor',
        agentName: 'Auditor',
        role: 'auditor',
        providerName: 'Pollinations',
        modelId: 'openai',
        diagnosis: 'Detectado TS2322 en src/calculator.ts mediante tsc --noEmit y code_diagnostics.',
        rootCause: 'Error de tipo TS2322 en src/calculator.ts:3',
        proposedActions: ['Analizar src/calculator.ts'],
        affectedFiles: [],
        inspectedFiles: ['src/calculator.ts'],
        requiredTests: ['typecheck'],
        evidence: ['code_diagnostics: Analizados 2 archivo(s): 1 error(es)', 'typecheck: Escaneo TypeScript: 1 hallazgo(s)'],
        evidenceClassifications: {
          AI_ANALYSIS: ['LLM Pollinations/openai'],
          TOOL_EVIDENCE: ['code_diagnostics', 'typecheck'],
          EXECUTION_EVIDENCE: ['typecheck (error): 1 hallazgo(s)'],
        },
        aiAnalysisPresent: true,
        readOnlyAnalysis: true,
        riskScore: 3,
        confidence: 0.82,
      },
    ]);

    expect(readOnlyToolsEval.status).not.toBe('Insufficient Evidence');
    expect(readOnlyToolsEval.evidenceScore).toBeGreaterThanOrEqual(0.5);
    expect(readOnlyToolsEval.evidenceBreakdown?.TOOL_EVIDENCE).toBeGreaterThanOrEqual(2);
    expect(readOnlyToolsEval.evidenceBreakdown?.FILE_MODIFICATION).toBe(0);

    // Cero propuestas mantiene Insufficient Evidence
    expect(consensus.evaluate([]).status).toBe('Insufficient Evidence');
  });

  it('2. ExecutionCertificationBridge diferencia las 5 categorías y mantiene AI_ONLY_NO_EXECUTION cuando solo existe AI_ANALYSIS', () => {
    const env = createTempOrchestratorEnv();
    try {
      const targetFile = path.join(env.wsDir, 'src/calculator.ts');
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.writeFileSync(
        targetFile,
        'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
        'utf-8'
      );

      // Caso A: Solo AI_ANALYSIS -> NUNCA SUCCEEDED, mantiene AI_ONLY_NO_EXECUTION
      const aiOnly = env.bridge.certifyRun({
        ownerUid: 'u-cert',
        projectId: 'p-cert',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 's-ai',
        runId: 'r-ai',
        instruction: 'Analiza la app',
        allowWorkspaceWrite: false,
        executions: [
          makeAgentExecution('agent-architect', 'Arquitecto', 'architect', {
            output: 'Análisis conceptual sin herramientas ejecutadas.',
            toolLogs: [],
            touchedFiles: [],
          }),
        ],
      });

      expect(aiOnly.certification.verdict).toBe('AI_ONLY_NO_EXECUTION');
      expect(aiOnly.certification.unifiedState).not.toBe('SUCCEEDED');
      expect(aiOnly.certification.certified).toBe(false);
      expect(aiOnly.certification.evidenceBreakdown.aiOnlyAnalysis).toBe(true);
      expect(aiOnly.certification.evidenceBreakdown.counts.AI_ANALYSIS).toBe(1);
      expect(aiOnly.certification.evidenceBreakdown.counts.TOOL_EVIDENCE).toBe(0);
      expect(aiOnly.certification.evidenceBreakdown.counts.FILE_MODIFICATION).toBe(0);

      // Caso B: Consulta de lectura con workspace_read + typecheck audit scan -> TOOL_EVIDENCE sin FILE_MODIFICATION
      const readVerified = env.bridge.certifyRun({
        ownerUid: 'u-cert',
        projectId: 'p-cert',
        projectPath: env.wsDir,
        canonicalProjectRoot: env.wsDir,
        sessionId: 's-read',
        runId: 'r-read',
        instruction: 'Detecta errores en src/calculator.ts sin escribir archivos',
        allowWorkspaceWrite: false,
        executions: [
          makeAgentExecution('agent-auditor', 'Auditor', 'auditor', {
            output: 'Detecté el archivo src/calculator.ts con tsc --noEmit.',
            toolLogs: [
              {
                id: 't1',
                timestamp: new Date().toISOString(),
                agentId: 'agent-auditor',
                agentName: 'Auditor',
                tool: 'workspace_read',
                target: 'src/calculator.ts',
                status: 'ok',
                summary: 'Leído src/calculator.ts',
              },
              {
                id: 't2',
                timestamp: new Date().toISOString(),
                agentId: 'agent-auditor',
                agentName: 'Auditor',
                tool: 'typecheck',
                target: 'tsconfig.json',
                status: 'error',
                durationMs: 120,
                summary: 'Escaneo TypeScript (tsc --noEmit): 1 hallazgo(s) detectado(s).',
              },
            ],
            touchedFiles: [],
          }),
        ],
      });

      expect(readVerified.certification.evidenceBreakdown.counts.AI_ANALYSIS).toBe(1);
      expect(readVerified.certification.evidenceBreakdown.counts.TOOL_EVIDENCE).toBeGreaterThanOrEqual(2);
      expect(readVerified.certification.evidenceBreakdown.counts.EXECUTION_EVIDENCE).toBe(1);
      expect(readVerified.certification.evidenceBreakdown.counts.FILE_MODIFICATION).toBe(0);
      expect(readVerified.certification.evidenceBreakdown.readOnlyToolVerified).toBe(true);
      expect(readVerified.certification.verdict).toBe('CERTIFIED');
      expect(readVerified.recommendedRunStatus).toBe('completed');
    } finally {
      env.cleanup();
    }
  });

  it('3. extractMinatoActions rechaza prose explicativa, JSON envolvente y unified diffs como código de archivo', () => {
    const proseOrJsonOutput = `
Para corregir \`src/calculator.ts\`, considera esta estructura:

\`\`\`json
{
  "diagnosis": "TS2322 en suma",
  "plan": ["Cambiar literal string por suma numérica"]
}
\`\`\`

Y en \`src/calculator.ts\` explica el cambio así:
\`\`\`text
Debes reemplazar el retorno por a + b y asegurarte de conservar multiply.
\`\`\`

Diff de referencia sobre \`src/calculator.ts\`:
\`\`\`diff
--- a/src/calculator.ts
+++ b/src/calculator.ts
@@ -1,3 +1,3 @@
-  const result: number = "bad";
+  const result: number = a + b;
\`\`\`
`;
    expect(extractMinatoActions(proseOrJsonOutput, true)).toBeNull();
    expect(extractMinatoActions(proseOrJsonOutput, false)).toBeNull();

    const validEditOutput = `
\`\`\`minato-actions
{
  "files": [
    {
      "path": "src/calculator.ts",
      "action": "modify",
      "edits": [
        { "search": "const total: number = \\"broken\\";", "replace": "const total: number = a + b;" }
      ]
    }
  ]
}
\`\`\`
`;
    const parsed = extractMinatoActions(validEditOutput, false);
    expect(parsed).not.toBeNull();
    expect(parsed!.files).toHaveLength(1);
    expect(parsed!.files[0].path).toBe('src/calculator.ts');
    expect(parsed!.files[0].edits).toHaveLength(1);
  });

  it('4. GlobalOrchestrator.runStream completa ciclo real de autorreparación TS + tests y preserva funciones existentes', async () => {
    const env = createTempOrchestratorEnv();
    try {
      fs.mkdirSync(path.join(env.wsDir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(env.wsDir, 'tests'), { recursive: true });
      fs.writeFileSync(
        path.join(env.wsDir, 'package.json'),
        JSON.stringify(
          {
            name: 'isolated-calc-test',
            version: '1.0.0',
            type: 'module',
            scripts: {
              test: 'node --test tests/calculator.test.mjs',
            },
          },
          null,
          2
        ),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(env.wsDir, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'bundler',
              strict: true,
              noEmit: true,
            },
            include: ['src/**/*'],
          },
          null,
          2
        ),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(env.wsDir, 'src/calculator.ts'),
        [
          'export function add(a: number, b: number): number {',
          '  const result: number = "not-a-number";',
          '  return result + a + b;',
          '}',
          '',
          'export function multiply(a: number, b: number): number {',
          '  return a * b;',
          '}',
          '',
        ].join('\n'),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(env.wsDir, 'tests/calculator.test.mjs'),
        [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          '',
          "const src = fs.readFileSync(path.resolve('src/calculator.ts'), 'utf-8');",
          '',
          "test('multiply stays implemented', () => {",
          "  assert.match(src, /export function multiply\\(a: number, b: number\\): number/);",
          "  assert.match(src, /return a \\* b;/);",
          '});',
          '',
          "test('add returns numeric sum without literal string bug', () => {",
          "  assert.doesNotMatch(src, /\"not-a-number\"/);",
          "  assert.match(src, /return a \\+ b;/);",
          '});',
          '',
        ].join('\n'),
        'utf-8'
      );

      let callIdx = 0;
      globalThis.fetch = vi.fn(async () => {
        callIdx += 1;
        // Call 1 (Round 1 agent): intentionally returns diagnosis prose WITHOUT applying fix yet
        // so ProgressiveRepairEngine is definitely exercised end-to-end!
        // Call 2 (ProgressiveRepairEngine cycle 1): returns valid surgical minato-actions patch.
        // Call 3 (Orchestrator synthesis): returns summary.
        let content = 'Diagnóstico: hay un error TS2322 en src/calculator.ts línea 2.';
        if (callIdx >= 2 && callIdx <= 3) {
          content = [
            'Aplico parche quirúrgico en `src/calculator.ts`:',
            '```minato-actions',
            JSON.stringify({
              files: [
                {
                  path: 'src/calculator.ts',
                  action: 'modify',
                  edits: [
                    {
                      search: '  const result: number = "not-a-number";\n  return result + a + b;',
                      replace: '  return a + b;',
                    },
                  ],
                },
              ],
            }),
            '```',
          ].join('\n');
        } else if (callIdx > 3) {
          content = 'Reparación verificada con tsc y pruebas aprobadas.';
        }

        return new Response(
          JSON.stringify({
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 40, completion_tokens: 35, total_tokens: 75 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch;

      env.workspace.authorizeProject(env.wsDir, 'user-repair');
      const events: GlobalChatEvent[] = [];
      let doneRun: GlobalChatRun | undefined;
      for await (const ev of env.orchestrator.runStream({
        instruction: 'Corrige automáticamente el error de TypeScript en src/calculator.ts sin dañar multiply.',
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
        ownerUid: 'user-repair',
      })) {
        events.push(ev);
        if (ev.event === 'run_done') doneRun = ev.run;
      }

      const fixedSrc = fs.readFileSync(path.join(env.wsDir, 'src/calculator.ts'), 'utf-8');
      expect(fixedSrc).toContain('export function multiply(a: number, b: number): number');
      expect(fixedSrc).toContain('return a * b;');
      expect(fixedSrc).toContain('return a + b;');
      expect(fixedSrc).not.toContain('not-a-number');

      const testOut = execFileSync('node', ['--test', 'tests/calculator.test.mjs'], {
        cwd: env.wsDir,
        encoding: 'utf-8',
      });
      expect(testOut).toContain('pass 2');

      const repReportEv = events.find((e) => e.event === 'progressive_repair_report');
      expect(repReportEv).toBeDefined();
      if (repReportEv && repReportEv.event === 'progressive_repair_report') {
        expect(repReportEv.report.resolved).toBe(true);
        expect(repReportEv.report.acceptedCycles).toBeGreaterThanOrEqual(1);
        expect(repReportEv.report.checkpointsCreated).toBeGreaterThanOrEqual(1);
      }

      expect(doneRun?.status).toBe('completed');
      expect(doneRun?.engineering?.consensus?.status).not.toBe('Insufficient Evidence');
      expect(doneRun?.engineering?.certification?.certified).toBe(true);
      expect(doneRun?.engineering?.certification?.verdict).toBe('CERTIFIED');
      expect(doneRun?.engineering?.unifiedPipelineState).toBe('SUCCEEDED');
      expect(doneRun?.engineering?.certification?.evidenceBreakdown.counts.FILE_MODIFICATION).toBeGreaterThanOrEqual(1);
      expect(doneRun?.engineering?.certification?.evidenceBreakdown.counts.VALIDATION_EVIDENCE).toBeGreaterThanOrEqual(2);
    } finally {
      env.cleanup();
    }
  }, 30000);

  it('5. ProgressiveRepairEngine revierte al checkpoint SHA-256 si un parche empeora TypeScript o rompe tests', async () => {
    const env = createTempOrchestratorEnv();
    try {
      fs.mkdirSync(path.join(env.wsDir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(env.wsDir, 'tests'), { recursive: true });
      fs.writeFileSync(
        path.join(env.wsDir, 'package.json'),
        JSON.stringify(
          {
            name: 'isolated-rollback-test',
            version: '1.0.0',
            type: 'module',
            scripts: {
              test: 'node --test tests/calculator.test.mjs',
            },
          },
          null,
          2
        ),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(env.wsDir, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'bundler',
              strict: true,
              noEmit: true,
            },
            include: ['src/**/*'],
          },
          null,
          2
        ),
        'utf-8'
      );
      const originalCalc = [
        'export function add(a: number, b: number): number {',
        '  const result: number = "not-a-number";',
        '  return result + a + b;',
        '}',
        '',
        'export function multiply(a: number, b: number): number {',
        '  return a * b;',
        '}',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(env.wsDir, 'src/calculator.ts'), originalCalc, 'utf-8');
      fs.writeFileSync(
        path.join(env.wsDir, 'tests/calculator.test.mjs'),
        [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          '',
          "const src = fs.readFileSync(path.resolve('src/calculator.ts'), 'utf-8');",
          '',
          "test('multiply stays implemented', () => {",
          "  assert.match(src, /export function multiply\\(a: number, b: number\\): number/);",
          "  assert.match(src, /return a \\* b;/);",
          '});',
          '',
        ].join('\n'),
        'utf-8'
      );

      let callIdx = 0;
      globalThis.fetch = vi.fn(async () => {
        callIdx += 1;
        // Call 1 (Round 1 agent): no repair yet.
        // Calls 2+: introduce MORE TS errors AND delete multiply (should trigger rollback to checkpoint).
        const content =
          callIdx === 1
            ? 'Diagnóstico: error TS2322 en src/calculator.ts.'
            : [
                '```minato-actions',
                JSON.stringify({
                  files: [
                    {
                      path: 'src/calculator.ts',
                      action: 'modify',
                      edits: [
                        {
                          search: '  return a * b;',
                          replace: '  const bad1: number = "broken1";\n  const bad2: boolean = 123;\n  return bad1 + bad2;',
                        },
                      ],
                    },
                  ],
                }),
                '```',
              ].join('\n');

        return new Response(
          JSON.stringify({
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 30, completion_tokens: 30, total_tokens: 60 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch;

      env.workspace.authorizeProject(env.wsDir, 'user-rollback');
      const events: GlobalChatEvent[] = [];
      for await (const ev of env.orchestrator.runStream({
        instruction: 'Corrige automáticamente el error TS en src/calculator.ts sin dañar multiply.',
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
        ownerUid: 'user-rollback',
        repairLimits: {
          maxCycles: 1,
          maxConsecutiveFailures: 1,
        },
      })) {
        events.push(ev);
      }

      const afterDisk = fs.readFileSync(path.join(env.wsDir, 'src/calculator.ts'), 'utf-8');
      expect(afterDisk).toBe(originalCalc);

      const repReportEv = events.find((e) => e.event === 'progressive_repair_report');
      expect(repReportEv).toBeDefined();
      if (repReportEv && repReportEv.event === 'progressive_repair_report') {
        expect(repReportEv.report.resolved).toBe(false);
        expect(repReportEv.report.rolledBackCycles).toBeGreaterThanOrEqual(1);
      }
    } finally {
      env.cleanup();
    }
  }, 30000);
});
