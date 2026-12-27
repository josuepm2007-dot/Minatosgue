import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentBudgetManager } from '../autonomous/agentBudgetManager.ts';
import {
  computeFileSha256Safe,
  ExecutionVerifier,
} from '../autonomous/executionVerifier.ts';
import {
  canDeclarePipelineSucceeded,
  normalizePipelineState,
  verifyContextIdentityContinuity,
  type PipelineIdentitySnapshot,
  type UnifiedPipelineState,
} from '../autonomous/pipelineSemantics.ts';
import type {
  AutonomousTaskRecord,
  AutonomousTaskStatus,
  EvidenceItem,
  ExecutionReceipt,
  PermissionRiskLevel,
  SkillExecutionRecord,
  VerificationCheckResult,
} from '../autonomous/types.ts';
import type { LayeredValidationReport } from '../engineering/coordination/integrityInventory.ts';
import type { EvidenceClassificationKind } from '../engineering/types.ts';
import type {
  AgentToolExecutionLog,
  GlobalAgentExecution,
  GlobalChatRun,
  TeamAdaptationEvent,
} from '../types.ts';

export type ExecutionCertificationVerdict =
  | 'CERTIFIED'
  | 'PARTIAL'
  | 'PENDING_VALIDATION'
  | 'AI_ONLY_NO_EXECUTION'
  | 'VERIFICATION_FAILED'
  | 'FAILED'
  | 'CANCELLED'
  | 'BLOCKED';

export interface ScopedEvidenceCandidate {
  evidence: EvidenceItem;
  ownerUid?: string;
  projectId?: string;
  canonicalProjectRoot?: string;
  sessionId?: string;
  runId?: string;
  executionId?: string;
  agentId?: string;
  toolId?: string;
}

export interface CertifiedFileRecord {
  path: string;
  absolutePath?: string;
  action: 'created' | 'modified' | 'deleted' | 'failed' | 'blocked';
  verified: boolean;
  sha256?: string;
  previousSha256?: string;
  diffSummary?: string;
  withinAuthorizedRoot: boolean;
  reason?: string;
}

export interface CertifiedAgentTrace {
  agentId: string;
  agentName: string;
  role: string;
  status: GlobalAgentExecution['status'];
  critical: boolean;
  hasVerifiedEvidence: boolean;
  toolCallsOk: number;
  toolCallsError: number;
  toolCallsBlocked: number;
  filesVerifiedCount: number;
  reassignedToAgentId?: string;
  reassignedFromAgentId?: string;
}

export interface ReassignmentCertificationTrace {
  adaptationId: string;
  replacedAgentId: string;
  replacedAgentName?: string;
  replacementAgentId: string;
  replacementAgentName?: string;
  waveIndex?: number;
  roundNumber?: number;
  reason: string;
  originalError?: string;
  replacementStatus: GlobalAgentExecution['status'] | 'missing';
  preservedTraceability: boolean;
}

export interface RunExecutionCertificationSummary {
  certificationId: string;
  certified: boolean;
  verdict: ExecutionCertificationVerdict;
  unifiedState: UnifiedPipelineState;
  legacyStatus: AutonomousTaskStatus;
  taskId: string;
  receiptId?: string;
  receiptHash: string;
  identity: {
    ownerUid: string;
    projectId?: string;
    canonicalProjectRoot?: string;
    sessionId?: string;
    runId: string;
    executionId: string;
    identityVerified: boolean;
    mismatches: string[];
  };
  counts: {
    evidencesTotal: number;
    verifiedEvidences: number;
    failedChecks: number;
    passedChecks: number;
    foreignEvidenceRejected: number;
    rawAttempts: number;
    deduplicatedEvidences: number;
  };
  agents: CertifiedAgentTrace[];
  agentsWithoutEvidence: string[];
  criticalFailures: string[];
  secondaryFailures: string[];
  tools: {
    selected: string[];
    invoked: string[];
    succeeded: string[];
    failed: string[];
    blocked: string[];
    unexecutedSelected: string[];
  };
  files: CertifiedFileRecord[];
  unauthorizedPaths: string[];
  validations: {
    typecheck: 'PASS' | 'FAIL' | 'NOT_RUN';
    build: 'PASS' | 'FAIL' | 'NOT_RUN';
    tests: 'PASS' | 'FAIL' | 'NOT_RUN';
    lint: 'PASS' | 'FAIL' | 'NOT_RUN';
    esbuild: 'PASS' | 'FAIL' | 'NOT_RUN';
    pendingValidations: string[];
  };
  skills: {
    selectedIds: string[];
    injectedOnlyIds: string[];
    executedVerifiedIds: string[];
    failedIds: string[];
    blockedIds: string[];
  };
  reassignments: ReassignmentCertificationTrace[];
  retryDeduplication: {
    rawModelOrRetryAttempts: number;
    recoveryEventsCount: number;
    deduplicatedEvidenceCount: number;
    budgetConfirmedTokens?: number;
    budgetConfirmedCalls?: number;
    doubleCountingDetected: boolean;
  };
  evidenceBreakdown: {
    counts: Record<EvidenceClassificationKind, number>;
    aiOnlyAnalysis: boolean;
    readOnlyToolVerified: boolean;
    entries: Array<{
      kind: EvidenceClassificationKind;
      label: string;
      detail: string;
      provesExecution: boolean;
      verified: boolean;
    }>;
  };
  partial: boolean;
  cancelled: boolean;
  reasons: string[];
  certifiedAt: string;
}

export interface CertifyOrchestratorRunInput {
  ownerUid: string;
  projectId?: string;
  projectPath?: string;
  canonicalProjectRoot?: string;
  sessionId?: string;
  runId: string;
  executionId?: string;
  instruction: string;
  allowWorkspaceWrite: boolean;
  cancelled?: boolean;
  executions: GlobalAgentExecution[];
  touchedFiles?: string[];
  deletedFiles?: string[];
  preWriteSnapshots?: Map<string, string | null>;
  selectedToolsByAgent?: Record<string, string[]>;
  requiredTools?: string[];
  strictToolSelection?: boolean;
  dependencyMap?: Record<string, string[]>;
  criticalDependencyMap?: Record<string, string[]>;
  criticalAgentIds?: string[];
  teamAdaptations?: TeamAdaptationEvent[];
  recoveryLog?: GlobalChatRun['recoveryLog'];
  validationSummary?: NonNullable<GlobalChatRun['engineering']>['validationSummary'];
  layeredValidation?: LayeredValidationReport | null;
  pendingValidations?: string[];
  requireTypecheck?: boolean;
  requireBuild?: boolean;
  requireTests?: boolean;
  skillRecords?: SkillExecutionRecord[];
  externalEvidenceCandidates?: ScopedEvidenceCandidate[];
  budgetManager?: AgentBudgetManager;
  requireExecutionForSuccess?: boolean;
  strictAgentEvidence?: boolean;
  orchestratorCapabilitiesUsed?: string[];
}

export interface CertifyOrchestratorRunResult {
  certification: RunExecutionCertificationSummary;
  receipt: ExecutionReceipt;
  taskRecord: AutonomousTaskRecord;
  recommendedRunStatus: GlobalChatRun['status'];
}

function normalizePathSlashes(p: string): string {
  return String(p || '').replace(/\\/g, '/').trim();
}

export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  if (!candidatePath || !rootPath) return false;
  try {
    const resolvedRoot = fs.existsSync(rootPath)
      ? fs.realpathSync(rootPath)
      : path.resolve(rootPath);
    const resolvedTarget = path.isAbsolute(candidatePath)
      ? fs.existsSync(candidatePath)
        ? fs.realpathSync(candidatePath)
        : path.resolve(candidatePath)
      : path.resolve(resolvedRoot, candidatePath);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (!rel) return true;
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function isOutsideRootOrTraversalError(log: AgentToolExecutionLog): boolean {
  if (log.tool === 'protected_path_guard' || log.tool === 'invalid_filename_guard') {
    return true;
  }
  const text = `${log.tool} ${log.target || ''} ${log.summary || ''}`.toLowerCase();
  if (
    /fuera del proyecto|outside.*project|path traversal|ruta.*no autorizada|acceso denegado.*ruta|escapes.*root/.test(
      text
    )
  ) {
    return true;
  }
  const target = String(log.target || '').trim();
  if (target && (target.includes('..') || path.isAbsolute(target))) {
    return log.status === 'blocked' || log.status === 'error';
  }
  return false;
}

function isWriteFailureLog(log: AgentToolExecutionLog): boolean {
  const writeTools = new Set([
    'workspace_write',
    'save_file',
    'create_file',
    'delete_file',
    'patch_apply_error',
    'json_integrity_guard',
    'completeness_guard',
    'create_folder',
  ]);
  if (!writeTools.has(log.tool)) return false;
  if (log.status === 'error') return true;
  if (log.status === 'blocked') {
    // Non-writer / read-only agents emit a sandboxed proposal_only notice on workspace_write;
    // that is expected policy isolation, not a failed filesystem write.
    if (
      log.tool === 'workspace_write' &&
      /propuesta|escritura directa deshabilitada/i.test(log.summary || '')
    ) {
      return false;
    }
    return true;
  }
  return false;
}

function isAuditScannerFindingLog(log: AgentToolExecutionLog): boolean {
  if (log.status !== 'error') return false;
  if (
    ![
      'code_diagnostics',
      'security_scan',
      'cross_module',
      'webgl',
      'dependency_preflight',
      'typecheck',
    ].includes(log.tool)
  ) {
    return false;
  }
  return /Analizados\s+\d+\s+archivo|Escaneo de seguridad|Escaneo TypeScript|hallazgo\(s\)|\d+\s+error\(es\)/i.test(
    log.summary || ''
  );
}

const READ_INSPECTION_TOOL_IDS = new Set([
  'workspace_read',
  'workspace_inspect',
  'workspace_list',
  'code_diagnostics',
  'code_graph',
  'doc_search',
  'research_hub',
  'web_fetch',
  'security_scan',
  'cross_module',
  'webgl',
  'dependency_preflight',
]);

const COMMAND_EXECUTION_TOOL_IDS = new Set([
  'run_tests',
  'tests',
  'build_check',
  'typecheck',
  'lint',
]);

function projectHasNoTestSuite(projectRoot?: string): boolean {
  if (!projectRoot) return false;
  try {
    if (
      fs.existsSync(path.join(projectRoot, 'tests')) ||
      fs.existsSync(path.join(projectRoot, '__tests__'))
    ) {
      return false;
    }
    const pkgPath = path.join(projectRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
        scripts?: Record<string, string>;
      };
      if (pkg.scripts?.test && pkg.scripts.test.trim().length > 0) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function mapToolLogToCanonicalIds(log: AgentToolExecutionLog): string[] {
  const raw = String(log.tool || '').trim();
  const ids = new Set<string>();
  if (raw) ids.add(raw);
  switch (raw) {
    case 'save_file':
    case 'create_file':
    case 'delete_file':
    case 'workspace_write':
      ids.add('native:workspace.write');
      ids.add('workspace_write');
      break;
    case 'workspace_inspect':
    case 'workspace_list':
      ids.add('native:workspace.inspect');
      break;
    case 'workspace_read':
      ids.add('native:workspace.read');
      break;
    case 'code_diagnostics':
      ids.add('cap:truncation_detector');
      ids.add('cap:cross_module_verifier');
      break;
    case 'cross_module':
      ids.add('cap:cross_module_verifier');
      break;
    case 'security_scan':
      ids.add('cap:quality_classification_gate');
      break;
    case 'tests':
      ids.add('native:workspace.test_runner');
      break;
    case 'typecheck':
      ids.add('tsc');
      break;
    case 'webgl':
      ids.add('cap:webgl_three_validator');
      break;
    case 'code_graph':
    case 'dependency_preflight':
      ids.add('cap:dependency_preflight');
      break;
    default:
      break;
  }
  return Array.from(ids);
}

/**
 * M-007 Bloque 3 — Execution Certification Bridge.
 *
 * Bridges M-002 (ExecutionVerifier) + M-003 (pipelineSemantics) with GlobalOrchestrator
 * and `/api/global-chat/stream` so that no run can declare `SUCCEEDED` or `certified: true`
 * from AI narrative alone, unexecuted tools, failed writes, unauthorized paths,
 * pending validations, foreign-scope evidence, critical failures, or cancellations.
 */
export class ExecutionCertificationBridge {
  private readonly verifier: ExecutionVerifier;

  constructor(verifier?: ExecutionVerifier) {
    this.verifier = verifier || new ExecutionVerifier();
  }

  getVerifier(): ExecutionVerifier {
    return this.verifier;
  }

  /**
   * Filters external or persisted evidence candidates against the strict M-001/M-003
   * identity scope (ownerUid, projectId, canonicalProjectRoot, sessionId, runId, executionId).
   */
  filterScopedEvidence(
    expected: PipelineIdentitySnapshot,
    candidates: ScopedEvidenceCandidate[]
  ): {
    accepted: ScopedEvidenceCandidate[];
    rejected: Array<{ candidate: ScopedEvidenceCandidate; reason: string }>;
  } {
    const accepted: ScopedEvidenceCandidate[] = [];
    const rejected: Array<{ candidate: ScopedEvidenceCandidate; reason: string }> = [];

    for (const cand of candidates) {
      const candidateScope: PipelineIdentitySnapshot = {
        ownerUid: cand.ownerUid,
        projectId: cand.projectId,
        canonicalProjectRoot: cand.canonicalProjectRoot,
        sessionId: cand.sessionId,
        runId: cand.runId,
        executionId: cand.executionId,
      };
      const continuity = verifyContextIdentityContinuity(expected, candidateScope, {
        requireProject: Boolean(expected.projectId || expected.canonicalProjectRoot),
      });

      const runMismatch =
        Boolean(expected.runId) &&
        cand.runId !== undefined &&
        cand.runId !== expected.runId;
      const execMismatch =
        Boolean(expected.executionId) &&
        cand.executionId !== undefined &&
        cand.executionId !== expected.executionId;
      const missingRunBinding =
        Boolean(expected.runId) &&
        cand.runId === undefined &&
        cand.executionId === undefined;

      if (!continuity.ok || runMismatch || execMismatch || missingRunBinding) {
        const reason = !continuity.ok
          ? continuity.mismatches.join('; ')
          : runMismatch
            ? `runId mismatch: expected "${expected.runId}", got "${cand.runId}"`
            : execMismatch
              ? `executionId mismatch: expected "${expected.executionId}", got "${cand.executionId}"`
              : `evidencia sin runId/executionId explícito para la ejecución "${expected.runId}"`;
        rejected.push({ candidate: cand, reason });
        continue;
      }

      accepted.push(cand);
    }

    return { accepted, rejected };
  }

  certifyRun(input: CertifyOrchestratorRunInput): CertifyOrchestratorRunResult {
    const ownerUid = input.ownerUid?.trim() || 'local';
    const executionId = input.executionId?.trim() || input.runId;
    const rawProjectRoot = input.canonicalProjectRoot || input.projectPath || '';
    const canonicalProjectRoot = rawProjectRoot
      ? fs.existsSync(rawProjectRoot)
        ? fs.realpathSync(rawProjectRoot)
        : path.resolve(rawProjectRoot)
      : undefined;

    const expectedIdentity: PipelineIdentitySnapshot = {
      ownerUid,
      projectId: input.projectId,
      canonicalProjectRoot,
      sessionId: input.sessionId,
      runId: input.runId,
      executionId,
    };

    const taskRec = this.verifier.createTask({
      ownerUid,
      projectId: input.projectId,
      projectPath: input.projectPath || canonicalProjectRoot,
      canonicalProjectRoot,
      sessionId: input.sessionId,
      goal: input.instruction,
      engine: 'orchestrator',
      agentName: 'Orquestador Central',
      status: 'RUNNING',
      isReadOnly: !input.allowWorkspaceWrite,
      intentClassification: input.allowWorkspaceWrite ? 'MUTATION' : 'READ',
      riskLevel: input.allowWorkspaceWrite ? 'CONTROLLED' : 'LOW',
    });
    taskRec.executionId = executionId;
    taskRec.runId = input.runId;

    const reasons: string[] = [];
    const seenEvidenceKeys = new Set<string>();
    let rawAttempts = 0;

    const addDeduplicatedEvidence = (ev: EvidenceItem, dedupKey?: string): boolean => {
      const key =
        dedupKey ||
        `${ev.type}:${ev.label}:${ev.path || ''}:${ev.sha256 || ev.detail.slice(0, 120)}:${ev.verified}:${ev.verificationStatus || ''}`;
      if (seenEvidenceKeys.has(key)) {
        return false;
      }
      seenEvidenceKeys.add(key);
      this.verifier.updateTask(taskRec.id, { addEvidence: ev });
      return true;
    };

    const addCheck = (check: VerificationCheckResult) => {
      this.verifier.updateTask(taskRec.id, { addCheck: check });
    };

    // 1. Validate external / injected evidence candidates strictly against M-001/M-003 identity
    let foreignEvidenceRejected = 0;
    const identityMismatches: string[] = [];
    if (input.externalEvidenceCandidates && input.externalEvidenceCandidates.length > 0) {
      const filtered = this.filterScopedEvidence(expectedIdentity, input.externalEvidenceCandidates);
      foreignEvidenceRejected = filtered.rejected.length;
      for (const rej of filtered.rejected) {
        identityMismatches.push(rej.reason);
        reasons.push(`Evidencia externa rechazada: ${rej.reason}`);
        this.verifier.recordAuditEvent({
          ownerUid,
          actor: 'execution_certification_bridge',
          taskId: taskRec.id,
          capability: rej.candidate.toolId || 'external_evidence',
          decision: 'denied',
          riskLevel: 'SENSITIVE',
          payload: {
            runId: input.runId,
            expectedProjectId: input.projectId,
            candidateProjectId: rej.candidate.projectId,
            candidateOwnerUid: rej.candidate.ownerUid,
            candidateRunId: rej.candidate.runId,
            reason: rej.reason,
          },
        });
      }
      for (const acc of filtered.accepted) {
        rawAttempts += 1;
        addDeduplicatedEvidence(
          acc.evidence,
          `ext:${acc.evidence.id}:${acc.evidence.sha256 || acc.evidence.label}`
        );
      }
    }

    // 2. Inspect tool executions, failed writes, and unauthorized paths from agents
    const selectedToolsSet = new Set<string>(input.requiredTools || []);
    if (input.selectedToolsByAgent) {
      for (const toolList of Object.values(input.selectedToolsByAgent)) {
        for (const t of toolList || []) {
          if (t && t.trim()) selectedToolsSet.add(t.trim());
        }
      }
    }

    const invokedToolsSet = new Set<string>();
    const succeededToolsSet = new Set<string>();
    const failedToolsSet = new Set<string>();
    const blockedToolsSet = new Set<string>();
    const unauthorizedPaths = new Set<string>();
    const fileRecords: CertifiedFileRecord[] = [];
    const seenFilePaths = new Set<string>();

    if (input.orchestratorCapabilitiesUsed && input.orchestratorCapabilitiesUsed.length > 0) {
      for (const rawCap of input.orchestratorCapabilitiesUsed) {
        const cleanCap = String(rawCap || '').trim();
        if (!cleanCap) continue;
        const normalized = cleanCap.startsWith('cap:') ? cleanCap : `cap:${cleanCap}`;
        invokedToolsSet.add(cleanCap);
        invokedToolsSet.add(normalized);
        succeededToolsSet.add(cleanCap);
        succeededToolsSet.add(normalized);
        if (normalized === 'cap:repo_research_inspector') {
          invokedToolsSet.add('native:workspace.read');
          succeededToolsSet.add('native:workspace.read');
        }
      }
    }

    const finalWorkspaceValidatedOk = Boolean(
      input.validationSummary?.ok === true &&
        (!input.layeredValidation || input.layeredValidation.canDeclareCompleted)
    );
    const healedTouchedSet = new Set(
      [
        ...(input.touchedFiles || []),
        ...input.executions.flatMap((e) => e.touchedFiles || []),
      ].map(normalizePathSlashes)
    );

    for (const exec of input.executions) {
      const logs = exec.toolLogs || [];
      for (const log of logs) {
        rawAttempts += 1;
        const canonicalIds = mapToolLogToCanonicalIds(log);
        for (const cid of canonicalIds) {
          if (log.status !== 'blocked') invokedToolsSet.add(cid);
        }

        if (isOutsideRootOrTraversalError(log)) {
          const badTarget = log.target || log.summary || 'unknown_path';
          unauthorizedPaths.add(badTarget);
          blockedToolsSet.add(log.tool);
          const ev = this.verifier.createEvidence({
            type: 'file_verified',
            label: `Ruta no autorizada (${exec.agentName})`,
            verified: false,
            verificationStatus: 'verification_failed',
            path: log.target,
            detail: log.summary || `Ruta fuera del proyecto autorizado: ${badTarget}`,
          });
          addDeduplicatedEvidence(ev, `unauth:${exec.agentId}:${badTarget}`);
          addCheck({
            check: `authorized_path:${badTarget}`,
            passed: false,
            detail: ev.detail,
            evidenceId: ev.id,
          });
          fileRecords.push({
            path: badTarget,
            action: 'blocked',
            verified: false,
            withinAuthorizedRoot: false,
            reason: ev.detail,
          });
          seenFilePaths.add(normalizePathSlashes(badTarget));
          reasons.push(`Ruta fuera del proyecto autorizado bloqueada: ${badTarget}`);
          continue;
        }

        // Pre-repair completeness guard / continuation marker that was subsequently healed & validated cleanly on disk
        if (
          (log.tool === 'completeness_guard' ||
            ((log.tool === 'create_file' || log.tool === 'save_file' || log.tool === 'workspace_write') &&
              log.status === 'error' &&
              /requiere continuaci[oó]n|incompleto\/truncado/i.test(log.summary || ''))) &&
          finalWorkspaceValidatedOk &&
          log.target &&
          healedTouchedSet.has(normalizePathSlashes(log.target)) &&
          logs.some(
            (other) =>
              other !== log &&
              other.status === 'ok' &&
              normalizePathSlashes(other.target || '') === normalizePathSlashes(log.target || '')
          )
        ) {
          for (const cid of canonicalIds) succeededToolsSet.add(cid);
          const ev = this.verifier.createEvidence({
            type: 'tool_response',
            label: `${log.tool} resuelto tras continuación · ${exec.agentName}`,
            verified: true,
            verificationStatus: 'verified',
            path: log.target,
            detail: `${log.tool} (${log.target}): contenido completado y validado posteriormente.`,
          });
          addDeduplicatedEvidence(ev, `healed:${exec.agentId}:${log.tool}:${log.target}`);
          continue;
        }

        if (isWriteFailureLog(log)) {
          failedToolsSet.add(log.tool);
          const targetPath = log.target || 'workspace_write';
          const ev = this.verifier.createEvidence({
            type: 'file_verified',
            label: `Fallo de escritura (${exec.agentName})`,
            verified: false,
            verificationStatus: 'verification_failed',
            path: log.target,
            detail: log.summary || `Fallo escribiendo ${targetPath}`,
          });
          addDeduplicatedEvidence(ev, `write_fail:${exec.agentId}:${targetPath}:${log.tool}`);
          addCheck({
            check: `file_write:${targetPath}`,
            passed: false,
            detail: ev.detail,
            evidenceId: ev.id,
          });
          fileRecords.push({
            path: targetPath,
            action: 'failed',
            verified: false,
            withinAuthorizedRoot: true,
            reason: ev.detail,
          });
          reasons.push(`Escritura fallida en ${targetPath}: ${ev.detail}`);
          continue;
        }

        if (
          log.tool === 'run_tests' &&
          log.status === 'error' &&
          finalWorkspaceValidatedOk &&
          ((input.validationSummary?.testsExecuted && input.validationSummary?.testsPassed === true) ||
            (!input.validationSummary?.testsExecuted && projectHasNoTestSuite(canonicalProjectRoot)))
        ) {
          const ev = this.verifier.createEvidence({
            type: 'tool_response',
            label: `${log.tool} preliminar · ${exec.agentName}`,
            verified: false,
            verificationStatus: 'unverified',
            path: log.target,
            detail: input.validationSummary?.testsPassed
              ? `Ejecución preliminar de tests (${log.summary}) resuelta posteriormente con suite final aprobada.`
              : `No hay script/suite de pruebas configurada en el proyecto (${log.summary}).`,
          });
          addDeduplicatedEvidence(ev, `early_tests:${exec.agentId}:${log.summary}`);
          continue;
        }

        if (
          isAuditScannerFindingLog(log) &&
          (!input.allowWorkspaceWrite || finalWorkspaceValidatedOk)
        ) {
          // Audit/scanner tool executed cleanly and reported codebase diagnostics (in read-only audit or resolved post-repair)
          for (const cid of canonicalIds) succeededToolsSet.add(cid);
          const evHash = crypto
            .createHash('sha256')
            .update(`${input.runId}:${exec.agentId}:${log.tool}:${log.target || ''}:${log.summary}`)
            .digest('hex');
          const ev = this.verifier.createEvidence({
            type: 'tool_response',
            label: `${log.tool} (hallazgos auditados) · ${exec.agentName}`,
            verified: true,
            verificationStatus: 'verified',
            sha256: evHash,
            path: log.target,
            detail: `${log.tool}: ${log.summary}`,
          });
          addDeduplicatedEvidence(ev, `audit_ok:${exec.agentId}:${log.tool}:${evHash}`);
          continue;
        }

        if (log.degraded || log.nonBlocking) {
          const detailText = `${log.tool}${log.target ? ` (${log.target})` : ''}: ${log.summary || 'Servicio auxiliar degradado (no bloqueante)'}`;
          const evHash = crypto
            .createHash('sha256')
            .update(`${input.runId}:${exec.agentId}:${log.tool}:degraded:${log.summary}`)
            .digest('hex');
          const ev = this.verifier.createEvidence({
            type: 'tool_response',
            label: `${log.tool} (auxiliar no bloqueante) · ${exec.agentName}`,
            verified: true,
            verificationStatus: 'verified',
            sha256: evHash,
            path: log.target,
            detail: detailText,
          });
          addDeduplicatedEvidence(ev, `tool_aux:${exec.agentId}:${log.tool}:${evHash}`);
          continue;
        }

        if (log.status === 'ok') {
          for (const cid of canonicalIds) succeededToolsSet.add(cid);
          const detailText = `${log.tool}${log.target ? ` (${log.target})` : ''}: ${log.summary || 'OK'}`;
          const evHash = crypto
            .createHash('sha256')
            .update(`${input.runId}:${exec.agentId}:${log.tool}:${log.target || ''}:${log.summary}`)
            .digest('hex');
          const ev = this.verifier.createEvidence({
            type: 'tool_response',
            label: `${log.tool} · ${exec.agentName}`,
            verified: true,
            verificationStatus: 'verified',
            sha256: evHash,
            path: log.target,
            detail: detailText,
          });
          addDeduplicatedEvidence(
            ev,
            `tool_ok:${exec.agentId}:${log.tool}:${log.target || ''}:${evHash}`
          );
          addCheck({
            check: `tool:${log.tool}`,
            passed: true,
            detail: detailText,
            evidenceId: ev.id,
          });
        } else if (log.status === 'error') {
          failedToolsSet.add(log.tool);
          const detailText = `${log.tool}${log.target ? ` (${log.target})` : ''}: ${log.summary || 'Error en herramienta'}`;
          const ev = this.verifier.createEvidence({
            type: 'tool_response',
            label: `${log.tool} error · ${exec.agentName}`,
            verified: false,
            verificationStatus: 'verification_failed',
            path: log.target,
            detail: detailText,
          });
          addDeduplicatedEvidence(ev, `tool_err:${exec.agentId}:${log.tool}:${log.target || ''}`);
          addCheck({
            check: `tool:${log.tool}`,
            passed: false,
            detail: detailText,
            evidenceId: ev.id,
          });
          reasons.push(`Herramienta "${log.tool}" ejecutada con error: ${log.summary}`);
        } else if (log.status === 'blocked') {
          blockedToolsSet.add(log.tool);
          const ev = this.verifier.createEvidence({
            type: 'tool_response',
            label: `${log.tool} bloqueada · ${exec.agentName}`,
            verified: false,
            verificationStatus: 'unverified',
            path: log.target,
            detail: log.summary || 'Acción bloqueada por política',
          });
          addDeduplicatedEvidence(ev, `tool_blk:${exec.agentId}:${log.tool}:${log.target || ''}`);
        }
      }
    }

    // 3. Verify touched / deleted workspace files on disk with real SHA-256 & boundary check
    const allTouched = Array.from(
      new Set([
        ...(input.touchedFiles || []),
        ...input.executions.flatMap((e) => e.touchedFiles || []),
      ])
    );

    for (const rel of allTouched) {
      const normRel = normalizePathSlashes(rel);
      if (!normRel || seenFilePaths.has(normRel)) continue;
      seenFilePaths.add(normRel);
      rawAttempts += 1;

      if (!canonicalProjectRoot) {
        unauthorizedPaths.add(normRel);
        const ev = this.verifier.createEvidence({
          type: 'file_verified',
          label: `Archivo sin raíz autorizada: ${normRel}`,
          verified: false,
          verificationStatus: 'verification_failed',
          path: normRel,
          detail: 'No existe raíz de proyecto autorizada para verificar la escritura en disco.',
        });
        addDeduplicatedEvidence(ev, `no_root:${normRel}`);
        addCheck({ check: `file_boundary:${normRel}`, passed: false, detail: ev.detail, evidenceId: ev.id });
        fileRecords.push({
          path: normRel,
          action: 'blocked',
          verified: false,
          withinAuthorizedRoot: false,
          reason: ev.detail,
        });
        reasons.push(ev.detail);
        continue;
      }

      const absTarget = path.isAbsolute(normRel)
        ? path.resolve(normRel)
        : path.resolve(canonicalProjectRoot, normRel);
      const inside = !normRel.startsWith('..') && isPathInsideRoot(absTarget, canonicalProjectRoot);
      if (!inside) {
        unauthorizedPaths.add(normRel);
        const ev = this.verifier.createEvidence({
          type: 'file_verified',
          label: `Ruta fuera de proyecto: ${normRel}`,
          verified: false,
          verificationStatus: 'verification_failed',
          path: absTarget,
          detail: `Ruta fuera del proyecto autorizado (${canonicalProjectRoot}): ${normRel}`,
        });
        addDeduplicatedEvidence(ev, `out_root:${normRel}`);
        addCheck({ check: `file_boundary:${normRel}`, passed: false, detail: ev.detail, evidenceId: ev.id });
        fileRecords.push({
          path: normRel,
          absolutePath: absTarget,
          action: 'blocked',
          verified: false,
          withinAuthorizedRoot: false,
          reason: ev.detail,
        });
        reasons.push(ev.detail);
        continue;
      }

      const isDeleted = (input.deletedFiles || []).some((d) => normalizePathSlashes(d) === normRel);
      if (isDeleted || !fs.existsSync(absTarget)) {
        const prevContent = input.preWriteSnapshots?.get(normRel) ?? null;
        const prevSha =
          prevContent !== null && prevContent !== undefined
            ? crypto.createHash('sha256').update(prevContent, 'utf-8').digest('hex')
            : undefined;
        if (isDeleted) {
          const delCheck = this.verifier.verifyFileDeleted(absTarget, `Eliminación ${normRel}`, prevSha);
          addDeduplicatedEvidence(delCheck.evidence, `file_del:${normRel}:${delCheck.check.passed}`);
          addCheck(delCheck.check);
          fileRecords.push({
            path: normRel,
            absolutePath: absTarget,
            action: delCheck.check.passed ? 'deleted' : 'failed',
            verified: delCheck.check.passed,
            previousSha256: prevSha,
            diffSummary: delCheck.verification.diffSummary,
            withinAuthorizedRoot: true,
            reason: delCheck.verification.reason,
          });
        } else {
          const missingEv = this.verifier.createEvidence({
            type: 'file_verified',
            label: `Archivo esperado no encontrado: ${normRel}`,
            verified: false,
            verificationStatus: 'verification_failed',
            path: absTarget,
            detail: `El archivo "${normRel}" fue reportado como modificado pero no existe en disco.`,
          });
          addDeduplicatedEvidence(missingEv, `file_missing:${normRel}`);
          addCheck({
            check: `file_exists:${normRel}`,
            passed: false,
            detail: missingEv.detail,
            evidenceId: missingEv.id,
          });
          fileRecords.push({
            path: normRel,
            absolutePath: absTarget,
            action: 'failed',
            verified: false,
            withinAuthorizedRoot: true,
            reason: missingEv.detail,
          });
          reasons.push(missingEv.detail);
        }
        continue;
      }

      try {
        const diskContent = fs.readFileSync(absTarget, 'utf-8');
        const prevSnapshot = input.preWriteSnapshots?.has(normRel)
          ? (input.preWriteSnapshots.get(normRel) ?? null)
          : null;
        const writeCheck = this.verifier.verifyFileWritten(
          absTarget,
          diskContent,
          prevSnapshot,
          `Escritura ${normRel}`
        );
        const sha = writeCheck.verification.observedSha256 || computeFileSha256Safe(absTarget);
        addDeduplicatedEvidence(writeCheck.evidence, `file_write:${normRel}:${sha || 'none'}`);
        addCheck(writeCheck.check);
        succeededToolsSet.add('native:workspace.write');
        invokedToolsSet.add('native:workspace.write');
        fileRecords.push({
          path: normRel,
          absolutePath: absTarget,
          action: prevSnapshot !== null ? 'modified' : 'created',
          verified: writeCheck.check.passed,
          sha256: sha,
          previousSha256: writeCheck.verification.previousSha256,
          diffSummary: writeCheck.verification.diffSummary,
          withinAuthorizedRoot: true,
          reason: writeCheck.verification.reason,
        });
        if (!writeCheck.check.passed && writeCheck.verification.reason) {
          reasons.push(writeCheck.verification.reason);
        }
      } catch (readErr: unknown) {
        const msg = readErr instanceof Error ? readErr.message : String(readErr);
        const errEv = this.verifier.createEvidence({
          type: 'file_verified',
          label: `Error leyendo archivo ${normRel}`,
          verified: false,
          verificationStatus: 'verification_failed',
          path: absTarget,
          detail: msg,
        });
        addDeduplicatedEvidence(errEv, `file_read_err:${normRel}`);
        addCheck({ check: `file_verify:${normRel}`, passed: false, detail: msg, evidenceId: errEv.id });
        fileRecords.push({
          path: normRel,
          absolutePath: absTarget,
          action: 'failed',
          verified: false,
          withinAuthorizedRoot: true,
          reason: msg,
        });
        reasons.push(msg);
      }
    }

    // 4. Check selected tools vs actually invoked tools
    const unexecutedSelected: string[] = [];
    if (selectedToolsSet.size > 0 && (input.strictToolSelection || input.allowWorkspaceWrite)) {
      for (const selTool of selectedToolsSet) {
        if (!invokedToolsSet.has(selTool)) {
          unexecutedSelected.push(selTool);
        }
      }
      if (unexecutedSelected.length > 0 && (input.strictToolSelection || (input.allowWorkspaceWrite && succeededToolsSet.size === 0))) {
        const ev = this.verifier.createEvidence({
          type: 'tool_response',
          label: 'Herramienta seleccionada no ejecutada',
          verified: false,
          verificationStatus: 'verification_failed',
          detail: `Herramientas seleccionadas sin ejecución real: ${unexecutedSelected.join(', ')}`,
        });
        addDeduplicatedEvidence(ev, `unexec_tools:${unexecutedSelected.sort().join(',')}`);
        addCheck({
          check: 'selected_tools_executed',
          passed: false,
          detail: ev.detail,
          evidenceId: ev.id,
        });
        reasons.push(ev.detail);
      }
    }

    // 5. Validation gates: TypeScript, Build, Tests, Lint, Live Preview, and Pending Validations
    const vs = input.validationSummary;
    const lv = input.layeredValidation;
    const pendingValidations = new Set<string>(input.pendingValidations || []);

    const typecheckStatus: 'PASS' | 'FAIL' | 'NOT_RUN' = vs?.typecheckExecuted
      ? vs.typecheckPassed
        ? 'PASS'
        : 'FAIL'
      : 'NOT_RUN';
    const buildStatus: 'PASS' | 'FAIL' | 'NOT_RUN' = vs?.buildExecuted
      ? vs.buildPassed
        ? 'PASS'
        : 'FAIL'
      : 'NOT_RUN';
    const testsStatus: 'PASS' | 'FAIL' | 'NOT_RUN' = vs?.testsExecuted
      ? vs.testsPassed
        ? 'PASS'
        : 'FAIL'
      : 'NOT_RUN';
    const lintStatus: 'PASS' | 'FAIL' | 'NOT_RUN' = vs?.lintExecuted
      ? vs.lintPassed
        ? 'PASS'
        : 'FAIL'
      : 'NOT_RUN';
    const esbuildStatus: 'PASS' | 'FAIL' | 'NOT_RUN' =
      vs?.esbuildOk === true ? 'PASS' : vs?.esbuildOk === false ? 'FAIL' : 'NOT_RUN';

    if (typecheckStatus !== 'NOT_RUN') {
      rawAttempts += 1;
      const ok = typecheckStatus === 'PASS';
      const ev = this.verifier.createEvidence({
        type: 'build_result',
        label: 'Validación TypeScript',
        verified: ok,
        verificationStatus: ok ? 'verified' : 'verification_failed',
        sha256: crypto.createHash('sha256').update(`${input.runId}:tsc:${ok}`).digest('hex'),
        detail: ok ? 'TypeScript (tsc) aprobado sin errores.' : 'TypeScript reportó errores de compilación.',
      });
      addDeduplicatedEvidence(ev, `val:tsc:${ok}`);
      addCheck({ check: 'validation:typecheck', passed: ok, detail: ev.detail, evidenceId: ev.id });
      if (!ok) reasons.push(ev.detail);
    } else if (input.requireTypecheck) {
      pendingValidations.add('typecheck');
    }

    if (buildStatus !== 'NOT_RUN') {
      rawAttempts += 1;
      const ok = buildStatus === 'PASS';
      const ev = this.verifier.createEvidence({
        type: 'build_result',
        label: 'Build de producción',
        verified: ok,
        verificationStatus: ok ? 'verified' : 'verification_failed',
        sha256: crypto.createHash('sha256').update(`${input.runId}:build:${ok}`).digest('hex'),
        detail: ok ? 'Build de producción aprobado.' : 'El build de producción falló.',
      });
      addDeduplicatedEvidence(ev, `val:build:${ok}`);
      addCheck({ check: 'validation:build', passed: ok, detail: ev.detail, evidenceId: ev.id });
      if (!ok) reasons.push(ev.detail);
    } else if (input.requireBuild) {
      pendingValidations.add('build');
    }

    if (testsStatus !== 'NOT_RUN') {
      rawAttempts += 1;
      const ok = testsStatus === 'PASS';
      const ev = this.verifier.createEvidence({
        type: 'build_result',
        label: 'Suite de pruebas',
        verified: ok,
        verificationStatus: ok ? 'verified' : 'verification_failed',
        sha256: crypto.createHash('sha256').update(`${input.runId}:tests:${ok}`).digest('hex'),
        detail: ok ? 'Pruebas automatizadas aprobadas.' : 'La suite de pruebas falló.',
      });
      addDeduplicatedEvidence(ev, `val:tests:${ok}`);
      addCheck({ check: 'validation:tests', passed: ok, detail: ev.detail, evidenceId: ev.id });
      if (!ok) reasons.push(ev.detail);
    } else if (input.requireTests) {
      pendingValidations.add('tests');
    }

    if (esbuildStatus === 'FAIL') {
      const ev = this.verifier.createEvidence({
        type: 'build_result',
        label: 'Bundle Live Preview',
        verified: false,
        verificationStatus: 'verification_failed',
        detail: vs?.esbuildError || 'Error compilando bundle de Live Preview.',
      });
      addDeduplicatedEvidence(ev, 'val:esbuild:fail');
      addCheck({ check: 'validation:esbuild', passed: false, detail: ev.detail, evidenceId: ev.id });
      reasons.push(ev.detail);
    }

    if (vs && !vs.ok && typecheckStatus !== 'FAIL' && buildStatus !== 'FAIL' && testsStatus !== 'FAIL' && esbuildStatus !== 'FAIL') {
      const detail =
        !vs.crossModuleOk
          ? `Validación cruzada falló (${vs.crossModuleIssues} problema(s)).`
          : !vs.webglOk
            ? 'Validación WebGL/Three.js falló.'
            : vs.missingPackages.length > 0
              ? `Paquetes faltantes: ${vs.missingPackages.join(', ')}`
              : 'Validación del workspace falló.';
      const ev = this.verifier.createEvidence({
        type: 'build_result',
        label: 'Validación estructural de workspace',
        verified: false,
        verificationStatus: 'verification_failed',
        detail,
      });
      addDeduplicatedEvidence(ev, 'val:workspace:fail');
      addCheck({ check: 'validation:workspace', passed: false, detail, evidenceId: ev.id });
      reasons.push(detail);
    }

    if (lv && input.allowWorkspaceWrite) {
      for (const st of lv.stages) {
        if (st.critical && st.status === 'NOT_RUN') {
          pendingValidations.add(st.id);
        }
      }
      if (!lv.canDeclareCompleted && lv.blockingStages.length > 0) {
        for (const blk of lv.blockingStages) {
          if (/NOT_RUN|no ejecutado|pendiente/i.test(blk)) {
            pendingValidations.add(blk);
          }
        }
      }
    }

    const pendingValidationsList = Array.from(pendingValidations);
    if (pendingValidationsList.length > 0) {
      addCheck({
        check: 'pending_validations',
        passed: false,
        detail: `Validaciones pendientes sin ejecutar: ${pendingValidationsList.join(', ')}`,
      });
      reasons.push(`Proyecto con validaciones pendientes: ${pendingValidationsList.join(', ')}`);
    }

    // 6. Skills certification summary
    const skillRecords = input.skillRecords || [];
    const selectedSkillIds = skillRecords.map((s) => s.skillId);
    const injectedOnlyIds = skillRecords
      .filter((s) => s.state === 'INJECTED' || (s.state === 'SKIPPED' && !s.verifiedUsed))
      .map((s) => s.skillId);
    const executedVerifiedIds = skillRecords
      .filter((s) => s.verifiedUsed && (s.state === 'COMPLETED' || s.state === 'VERIFIED'))
      .map((s) => s.skillId);
    const failedSkillIds = skillRecords
      .filter((s) => s.state === 'FAILED')
      .map((s) => s.skillId);
    const blockedSkillIds = skillRecords
      .filter((s) => s.state === 'BLOCKED')
      .map((s) => s.skillId);

    for (const sk of skillRecords) {
      if (sk.verifiedUsed && (sk.state === 'COMPLETED' || sk.state === 'VERIFIED')) {
        const skEv = this.verifier.createEvidence({
          type: 'report',
          label: `Skill verificada: ${sk.skillId}`,
          verified: true,
          verificationStatus: 'verified',
          sha256:
            sk.verificationHash ||
            crypto.createHash('sha256').update(`${input.runId}:${sk.skillId}:verified`).digest('hex'),
          detail: `Skill "${sk.name}" ejecutada y verificada con evidencia especializada.`,
        });
        addDeduplicatedEvidence(skEv, `skill_ok:${sk.skillId}`);
      } else if (sk.state === 'BLOCKED') {
        const blkEv = this.verifier.createEvidence({
          type: 'report',
          label: `Skill bloqueada: ${sk.skillId}`,
          verified: false,
          verificationStatus: 'verification_failed',
          detail: sk.blockedReason || `Skill "${sk.name}" bloqueada por precondiciones/política.`,
        });
        addDeduplicatedEvidence(blkEv, `skill_blk:${sk.skillId}`);
        addCheck({
          check: `skill:${sk.skillId}`,
          passed: false,
          detail: blkEv.detail,
          evidenceId: blkEv.id,
        });
        reasons.push(blkEv.detail);
      } else if (sk.state === 'FAILED') {
        const failEv = this.verifier.createEvidence({
          type: 'report',
          label: `Skill fallida: ${sk.skillId}`,
          verified: false,
          verificationStatus: 'verification_failed',
          detail: sk.failureReason || `Skill "${sk.name}" falló durante la verificación.`,
        });
        addDeduplicatedEvidence(failEv, `skill_fail:${sk.skillId}`);
        addCheck({
          check: `skill:${sk.skillId}`,
          passed: false,
          detail: failEv.detail,
          evidenceId: failEv.id,
        });
        reasons.push(failEv.detail);
      }
    }

    // 7. Reassignments & agent criticality evaluation
    const execByAgent = new Map<string, GlobalAgentExecution>();
    for (const ex of input.executions) {
      execByAgent.set(ex.agentId, ex);
    }

    const reassignAdaptations = (input.teamAdaptations || []).filter(
      (a) => a.action === 'reassigned' && Boolean(a.replacedAgentId)
    );
    const replacedToNew = new Map<string, string>();
    const newToReplaced = new Map<string, string>();
    const reassignments: ReassignmentCertificationTrace[] = [];

    for (const ad of reassignAdaptations) {
      const origId = ad.replacedAgentId!;
      const repId = ad.agentId;
      replacedToNew.set(origId, repId);
      newToReplaced.set(repId, origId);
      const origExec = execByAgent.get(origId);
      const repExec = execByAgent.get(repId);
      reassignments.push({
        adaptationId: ad.id,
        replacedAgentId: origId,
        replacedAgentName: origExec?.agentName,
        replacementAgentId: repId,
        replacementAgentName: ad.agentName || repExec?.agentName,
        waveIndex: ad.waveIndex,
        roundNumber: ad.roundNumber,
        reason: ad.reason,
        originalError: origExec?.error,
        replacementStatus: repExec?.status || 'missing',
        preservedTraceability: Boolean(origExec && repExec),
      });
    }

    const criticalFailures: string[] = [];
    const secondaryFailures: string[] = [];
    const agentsWithoutEvidence: string[] = [];
    const agentTraces: CertifiedAgentTrace[] = [];

    const depValues = Object.values(input.dependencyMap || {}).flat();
    const critDepValues = Object.values(input.criticalDependencyMap || {}).flat();
    const dependedOnSet = new Set<string>([...depValues, ...critDepValues]);

    for (const ex of input.executions) {
      const logs = ex.toolLogs || [];
      const okLogs = logs.filter((l) => l.status === 'ok').length;
      const errLogs = logs.filter((l) => l.status === 'error').length;
      const blkLogs = logs.filter((l) => l.status === 'blocked').length;
      const verifiedFilesForAgent = (ex.touchedFiles || []).filter((f) => {
        const rec = fileRecords.find((fr) => normalizePathSlashes(fr.path) === normalizePathSlashes(f));
        return Boolean(rec?.verified);
      }).length;

      const hasVerifiedValidation =
        typecheckStatus === 'PASS' || buildStatus === 'PASS' || testsStatus === 'PASS';
      const hasVerifiedEvidenceForAgent =
        okLogs > 0 ||
        verifiedFilesForAgent > 0 ||
        (hasVerifiedValidation && ex.status === 'completed' && (ex.role === 'auditor' || ex.role === 'developer' || ex.role === 'architect'));

      const isDependedOn = dependedOnSet.has(ex.agentId);
      const isReplacedSuccessfully = (() => {
        const repId = replacedToNew.get(ex.agentId);
        if (!repId) return false;
        return execByAgent.get(repId)?.status === 'completed';
      })();
      const isProducerRole =
        ex.role === 'developer' || ex.role === 'architect' || ex.role === 'designer';
      const isCritical =
        Boolean(input.criticalAgentIds?.includes(ex.agentId)) ||
        (ex as GlobalAgentExecution & { critical?: boolean }).critical === true ||
        isDependedOn ||
        (ex.touchedFiles?.length || 0) > 0 ||
        (input.allowWorkspaceWrite && isProducerRole) ||
        input.executions.length === 1;

      if (ex.status === 'completed' && !hasVerifiedEvidenceForAgent) {
        agentsWithoutEvidence.push(ex.agentId);
      }

      if (ex.status === 'error' || ex.status === 'disconnected' || ex.status === 'blocked') {
        if (ex.status === 'error' && isReplacedSuccessfully) {
          // Resolved cleanly by standby reassignment — keep traceability without counting as unresolved failure
        } else if (isCritical || ex.status === 'blocked') {
          criticalFailures.push(ex.agentId);
          reasons.push(`Fallo en tarea crítica (${ex.agentName}): ${ex.error || ex.status}`);
        } else {
          secondaryFailures.push(ex.agentId);
          reasons.push(`Fallo en tarea secundaria (${ex.agentName}): ${ex.error || ex.status}`);
        }
      }

      agentTraces.push({
        agentId: ex.agentId,
        agentName: ex.agentName,
        role: ex.role,
        status: ex.status,
        critical: isCritical,
        hasVerifiedEvidence: hasVerifiedEvidenceForAgent,
        toolCallsOk: okLogs,
        toolCallsError: errLogs,
        toolCallsBlocked: blkLogs,
        filesVerifiedCount: verifiedFilesForAgent,
        reassignedToAgentId: replacedToNew.get(ex.agentId),
        reassignedFromAgentId: newToReplaced.get(ex.agentId),
      });
    }

    // 8. Retry & budget deduplication check (M-004 + M-005 continuity)
    const recoveryEventsCount =
      (input.recoveryLog?.length || 0) +
      input.executions.reduce((acc, ex) => acc + (ex.recoveryEvents?.length || 0), 0);
    const budgetSummary = input.budgetManager?.getSummarySnapshot({
      ownerUid,
      projectId: input.projectId,
      sessionId: input.sessionId,
      executionId,
    });
    const doubleCountingDetected = Boolean(
      budgetSummary &&
        budgetSummary.totals.completedCalls > 0 &&
        budgetSummary.totals.reservedTokens > 0
    );

    // 9. Aggregate evidence & evaluate M-002 + M-003 Certification Verdict
    const completedAgents = input.executions.filter((e) => e.status === 'completed');
    const cancelledAgents = input.executions.filter((e) => e.status === 'cancelled');
    const isCancelled =
      Boolean(input.cancelled) ||
      (cancelledAgents.length > 0 && completedAgents.length === 0);

    const currentTaskSnapshot = this.verifier.getTask(taskRec.id, ownerUid) || taskRec;
    const verifiedEvidences = currentTaskSnapshot.evidences.filter(
      (e) => e.verified && !e.simulated && e.verificationStatus !== 'verification_failed'
    );
    const failedChecks = currentTaskSnapshot.verificationChecks.filter((c) => !c.passed);
    const passedChecks = currentTaskSnapshot.verificationChecks.filter((c) => c.passed);

    const hasAiNarrative = completedAgents.some((e) => e.output.trim().length > 0);
    const hasWriteFailure = fileRecords.some((f) => f.action === 'failed');
    const hasUnauthorizedPath = unauthorizedPaths.size > 0;
    const hasAnyValidationFailure =
      typecheckStatus === 'FAIL' ||
      buildStatus === 'FAIL' ||
      testsStatus === 'FAIL' ||
      esbuildStatus === 'FAIL' ||
      Boolean(vs && !vs.ok);
    const hasPendingValidations = pendingValidationsList.length > 0;
    const hasBlockedSkill = blockedSkillIds.length > 0 || failedSkillIds.length > 0;
    const hasFailedTool = failedToolsSet.size > 0;
    const hasUnexecutedRequiredTools =
      unexecutedSelected.length > 0 &&
      (Boolean(input.strictToolSelection) || (input.allowWorkspaceWrite && succeededToolsSet.size === 0));
    const hasAiOnlyNoExecution =
      hasAiNarrative &&
      verifiedEvidences.length === 0 &&
      fileRecords.filter((f) => f.verified).length === 0 &&
      succeededToolsSet.size === 0;

    if (hasAiOnlyNoExecution) {
      addCheck({
        check: 'execution_evidence_present',
        passed: false,
        detail: 'Solo se produjo respuesta de IA sin evidencias reales de ejecución en herramientas, archivos o validaciones.',
      });
      reasons.push('Respuesta de IA sin evidencias reales de ejecución verificada.');
    }

    const verifiedFilesTotal = fileRecords.filter((f) => f.verified).length;
    const enforceAgentEvidenceCheck =
      Boolean(input.strictAgentEvidence) ||
      (input.allowWorkspaceWrite && input.executions.length === 1) ||
      (input.allowWorkspaceWrite && verifiedEvidences.length === 0 && verifiedFilesTotal === 0 && succeededToolsSet.size === 0);

    if (agentsWithoutEvidence.length > 0 && enforceAgentEvidenceCheck) {
      addCheck({
        check: 'agents_execution_evidence',
        passed: false,
        detail: `Agentes marcados completed sin evidencia verificada: ${agentsWithoutEvidence.join(', ')}`,
      });
      reasons.push(`Agente(s) completado(s) sin evidencia verificada: ${agentsWithoutEvidence.join(', ')}`);
    }

    const isPartialExecution =
      !isCancelled &&
      completedAgents.length > 0 &&
      (secondaryFailures.length > 0 ||
        (criticalFailures.length > 0 &&
          completedAgents.length > 0));

    let targetTaskStatus: AutonomousTaskStatus;
    let verdict: ExecutionCertificationVerdict;

    const currentTaskSnapshotPost = this.verifier.getTask(taskRec.id, ownerUid) || currentTaskSnapshot;
    const currentFailedChecksCount = currentTaskSnapshotPost.verificationChecks.filter((c) => !c.passed).length;

    if (isCancelled) {
      targetTaskStatus = 'CANCELLED';
      verdict = 'CANCELLED';
      reasons.push('Ejecución cancelada.');
    } else if (hasUnauthorizedPath || (hasBlockedSkill && verifiedEvidences.length === 0)) {
      targetTaskStatus = 'FAILED';
      verdict = 'BLOCKED';
    } else if (criticalFailures.length > 0 && completedAgents.length === 0) {
      targetTaskStatus = 'FAILED';
      verdict = 'FAILED';
    } else if (hasAnyValidationFailure || hasWriteFailure || hasFailedTool || hasBlockedSkill || hasUnexecutedRequiredTools) {
      targetTaskStatus = 'FAILED';
      verdict = 'VERIFICATION_FAILED';
    } else if (hasPendingValidations) {
      targetTaskStatus = 'VERIFICATION_REQUIRED';
      verdict = 'PENDING_VALIDATION';
    } else if (
      hasAiOnlyNoExecution ||
      (enforceAgentEvidenceCheck && agentsWithoutEvidence.length > 0)
    ) {
      targetTaskStatus = 'VERIFICATION_REQUIRED';
      verdict = 'AI_ONLY_NO_EXECUTION';
    } else if (isPartialExecution || criticalFailures.length > 0 || secondaryFailures.length > 0) {
      targetTaskStatus = 'PARTIALLY_COMPLETED';
      verdict = 'PARTIAL';
    } else if (
      foreignEvidenceRejected > 0 &&
      verifiedEvidences.length === 0
    ) {
      targetTaskStatus = 'FAILED';
      verdict = 'VERIFICATION_FAILED';
    } else if (verifiedEvidences.length > 0 && currentFailedChecksCount === 0) {
      targetTaskStatus = 'COMPLETED';
      verdict = 'CERTIFIED';
    } else {
      targetTaskStatus = 'VERIFICATION_REQUIRED';
      verdict = 'VERIFICATION_FAILED';
    }

    const updatedTask =
      this.verifier.updateTask(taskRec.id, {
        status: targetTaskStatus,
        resultSummary:
          reasons.length > 0
            ? `${verdict}: ${reasons.slice(0, 3).join(' | ')}`
            : `Certificación global verificada (${verifiedEvidences.length} evidencia(s), ${passedChecks.length} check(s) aprobados).`,
      }) || taskRec;

    // Enforce M-003 pipelineSemantics guard on final unified state
    const finalHasVerifiedEvidence = updatedTask.evidences.some(
      (e) => e.verified && !e.simulated && e.verificationStatus !== 'verification_failed'
    );
    const finalHasFailedCheck = updatedTask.verificationChecks.some((c) => !c.passed);
    const finalHasVerificationFailure = updatedTask.evidences.some(
      (e) => e.verificationStatus === 'verification_failed'
    );

    const succeedGate = canDeclarePipelineSucceeded({
      ok: targetTaskStatus === 'COMPLETED',
      verified: updatedTask.verified,
      simulated: false,
      hasVerifiedEvidence: finalHasVerifiedEvidence,
      hasFailedCheck: finalHasFailedCheck,
      hasVerificationFailure: finalHasVerificationFailure,
    });

    let finalUnifiedState: UnifiedPipelineState =
      verdict === 'BLOCKED'
        ? 'BLOCKED'
        : isCancelled
          ? 'CANCELLED'
          : targetTaskStatus === 'COMPLETED' && succeedGate.ok
            ? 'SUCCEEDED'
            : normalizePipelineState(updatedTask.status, {
                verified: false,
                hasVerifiedEvidence: finalHasVerifiedEvidence,
              });

    if (finalUnifiedState === 'SUCCEEDED' && !succeedGate.ok) {
      finalUnifiedState = succeedGate.fallbackState;
    }

    const certified =
      verdict === 'CERTIFIED' &&
      finalUnifiedState === 'SUCCEEDED' &&
      updatedTask.verified === true &&
      !isCancelled &&
      criticalFailures.length === 0 &&
      secondaryFailures.length === 0 &&
      pendingValidationsList.length === 0 &&
      !hasUnauthorizedPath &&
      !hasWriteFailure &&
      !hasAnyValidationFailure &&
      !hasFailedTool &&
      !hasBlockedSkill;

    const evidenceEntries: RunExecutionCertificationSummary['evidenceBreakdown']['entries'] = [];
    const seenBreakdownKeys = new Set<string>();
    const addBreakdownEntry = (
      entry: RunExecutionCertificationSummary['evidenceBreakdown']['entries'][number]
    ) => {
      const k = `${entry.kind}:${entry.label}:${entry.detail.slice(0, 120)}:${entry.verified}`;
      if (seenBreakdownKeys.has(k)) return;
      seenBreakdownKeys.add(k);
      evidenceEntries.push(entry);
    };

    for (const ex of input.executions) {
      if (ex.status === 'completed' && ex.output.trim().length > 0) {
        addBreakdownEntry({
          kind: 'AI_ANALYSIS',
          label: `${ex.agentName} (${ex.providerName}/${ex.modelId})`,
          detail: `Respuesta LLM real (${ex.output.trim().length} chars); demuestra análisis, no ejecución.`,
          provesExecution: false,
          verified: false,
        });
      }
      for (const log of ex.toolLogs || []) {
        const isAuditFinding =
          isAuditScannerFindingLog(log) && (!input.allowWorkspaceWrite || finalWorkspaceValidatedOk);
        if (
          READ_INSPECTION_TOOL_IDS.has(log.tool) ||
          (log.tool === 'typecheck' && isAuditFinding && !input.allowWorkspaceWrite)
        ) {
          addBreakdownEntry({
            kind: 'TOOL_EVIDENCE',
            label: `${log.tool} (${ex.agentName})`,
            detail: `${log.target ? `${log.target}: ` : ''}${log.summary || log.status}`,
            provesExecution: false,
            verified: log.status === 'ok' || isAuditFinding,
          });
        }
        if (COMMAND_EXECUTION_TOOL_IDS.has(log.tool)) {
          addBreakdownEntry({
            kind: 'EXECUTION_EVIDENCE',
            label: `${log.tool} (${log.target || ex.agentName})`,
            detail: `${log.summary || log.status}${typeof log.durationMs === 'number' ? ` (${log.durationMs}ms)` : ''}`,
            provesExecution: log.status === 'ok',
            verified: log.status === 'ok',
          });
        }
      }
    }

    for (const fr of fileRecords) {
      if (fr.verified) {
        addBreakdownEntry({
          kind: 'FILE_MODIFICATION',
          label: `${fr.action}: ${fr.path}`,
          detail: `${fr.diffSummary || fr.action} sha256=${fr.sha256 ? fr.sha256.slice(0, 12) : 'deleted'}`,
          provesExecution: true,
          verified: true,
        });
      }
    }

    if (typecheckStatus !== 'NOT_RUN') {
      addBreakdownEntry({
        kind: 'VALIDATION_EVIDENCE',
        label: 'typecheck',
        detail: `TypeScript ${typecheckStatus}`,
        provesExecution: true,
        verified: typecheckStatus === 'PASS',
      });
    }
    if (buildStatus !== 'NOT_RUN') {
      addBreakdownEntry({
        kind: 'VALIDATION_EVIDENCE',
        label: 'build',
        detail: `Build ${buildStatus}`,
        provesExecution: true,
        verified: buildStatus === 'PASS',
      });
    }
    if (testsStatus !== 'NOT_RUN') {
      addBreakdownEntry({
        kind: 'VALIDATION_EVIDENCE',
        label: 'tests',
        detail: `Tests ${testsStatus}`,
        provesExecution: true,
        verified: testsStatus === 'PASS',
      });
    }
    if (lintStatus !== 'NOT_RUN') {
      addBreakdownEntry({
        kind: 'VALIDATION_EVIDENCE',
        label: 'lint',
        detail: `Lint ${lintStatus}`,
        provesExecution: true,
        verified: lintStatus === 'PASS',
      });
    }
    if (esbuildStatus !== 'NOT_RUN') {
      addBreakdownEntry({
        kind: 'VALIDATION_EVIDENCE',
        label: 'esbuild',
        detail: `Live Preview esbuild ${esbuildStatus}`,
        provesExecution: true,
        verified: esbuildStatus === 'PASS',
      });
    }

    const evidenceCounts: Record<EvidenceClassificationKind, number> = {
      AI_ANALYSIS: evidenceEntries.filter((e) => e.kind === 'AI_ANALYSIS').length,
      TOOL_EVIDENCE: evidenceEntries.filter((e) => e.kind === 'TOOL_EVIDENCE' && e.verified).length,
      FILE_MODIFICATION: evidenceEntries.filter((e) => e.kind === 'FILE_MODIFICATION' && e.verified).length,
      EXECUTION_EVIDENCE: evidenceEntries.filter((e) => e.kind === 'EXECUTION_EVIDENCE').length,
      VALIDATION_EVIDENCE: evidenceEntries.filter((e) => e.kind === 'VALIDATION_EVIDENCE').length,
    };
    const aiOnlyAnalysis =
      evidenceCounts.AI_ANALYSIS > 0 &&
      evidenceCounts.TOOL_EVIDENCE === 0 &&
      evidenceCounts.FILE_MODIFICATION === 0 &&
      evidenceCounts.EXECUTION_EVIDENCE === 0 &&
      evidenceCounts.VALIDATION_EVIDENCE === 0;
    const readOnlyToolVerified =
      !input.allowWorkspaceWrite &&
      evidenceCounts.TOOL_EVIDENCE > 0 &&
      evidenceCounts.FILE_MODIFICATION === 0 &&
      !hasFailedTool;

    const receipt = this.verifier.computeReceipt(updatedTask, {
      receiptVersion: '3.0',
      executionId,
      runId: input.runId,
      executionMode: 'provider_ai',
      simulated: false,
      agentIds: input.executions.map((e) => e.agentId),
      skillIds: selectedSkillIds,
      toolIds: Array.from(invokedToolsSet),
      selectedTools: Array.from(selectedToolsSet),
      invokedTools: Array.from(invokedToolsSet),
      skillsSelected: selectedSkillIds,
      skillsInjected: injectedOnlyIds,
      skillsExecuted: executedVerifiedIds,
      skillsVerified: executedVerifiedIds,
      recoveryAttempts: recoveryEventsCount,
      riskLevel: (input.allowWorkspaceWrite ? 'CONTROLLED' : 'LOW') as PermissionRiskLevel,
      intentClassification: input.allowWorkspaceWrite ? 'MUTATION' : 'READ',
      agentExecutionSummaries: input.executions.map((ex) => ({
        subtaskId: `${input.runId}:${ex.agentId}`,
        agentId: ex.agentId,
        status:
          ex.status === 'completed'
            ? 'COMPLETED'
            : ex.status === 'cancelled'
              ? 'CANCELLED'
              : 'FAILED',
        executionMode: 'provider_ai',
        providerUsed: ex.providerName,
        modelUsed: ex.modelId,
        toolUsed: ex.toolLogs?.find((l) => l.status === 'ok')?.tool,
        retryCount: ex.recoveryEvents?.length || 0,
        budgetUsedTokens: ex.usage?.totalTokens,
        durationMs: ex.durationMs || 0,
      })),
      skillVerifications: skillRecords.map((sr) => ({
        skillId: sr.skillId,
        state: sr.state,
        verifiedUsed: Boolean(sr.verifiedUsed),
        evidencesCount: (sr.evidences || []).length,
        relatedOperations:
          sr.relatedOperations && sr.relatedOperations.length > 0
            ? [...sr.relatedOperations]
            : (sr.evidences || []).map((ev) => ev.label || ev.type),
        instructionsSha256: sr.instructionsSha256,
        appliedToAgents: [...(sr.appliedToAgents || [])],
        injections: sr.injections,
      })),
      summary: updatedTask.resultSummary,
      finishedAt: new Date().toISOString(),
    });

    this.verifier.recordAuditEvent({
      ownerUid,
      actor: 'execution_certification_bridge',
      taskId: updatedTask.id,
      capability: 'global_orchestrator_certification',
      decision: certified ? 'verified' : verdict === 'BLOCKED' ? 'denied' : 'verification_failed',
      riskLevel: input.allowWorkspaceWrite ? 'CONTROLLED' : 'LOW',
      payload: {
        runId: input.runId,
        executionId,
        projectId: input.projectId,
        verdict,
        unifiedState: finalUnifiedState,
        certified,
        verifiedEvidences: verifiedEvidences.length,
        failedChecks: updatedTask.verificationChecks.filter((c) => !c.passed).length,
        foreignEvidenceRejected,
        pendingValidations: pendingValidationsList,
        evidenceClassificationCounts: evidenceCounts,
        receiptHash: receipt.receiptHash,
      },
    });

    // Determine honest recommendedRunStatus for GlobalChatRun
    let recommendedRunStatus: GlobalChatRun['status'];
    if (isCancelled) {
      recommendedRunStatus = 'cancelled';
    } else if (
      hasUnauthorizedPath ||
      hasWriteFailure ||
      hasAnyValidationFailure ||
      hasPendingValidations ||
      hasFailedTool ||
      criticalFailures.length > 0 ||
      completedAgents.length === 0 ||
      (input.allowWorkspaceWrite && !certified && (input.requireExecutionForSuccess !== false))
    ) {
      recommendedRunStatus = 'error';
    } else if (input.requireExecutionForSuccess && !certified) {
      recommendedRunStatus = 'error';
    } else {
      // Read-only / conversational runs with completed outputs and zero errors keep 'completed'
      // while `certification.certified === false` and `unifiedState === 'VERIFICATION_FAILED'` honestly track non-execution
      recommendedRunStatus = 'completed';
    }

    const certification: RunExecutionCertificationSummary = {
      certificationId: `cert-${receipt.receiptHash.slice(0, 12)}`,
      certified,
      verdict,
      unifiedState: finalUnifiedState,
      legacyStatus: updatedTask.status,
      taskId: updatedTask.id,
      receiptId: receipt.receiptId,
      receiptHash: receipt.receiptHash,
      identity: {
        ownerUid,
        projectId: input.projectId,
        canonicalProjectRoot,
        sessionId: input.sessionId,
        runId: input.runId,
        executionId,
        identityVerified: identityMismatches.length === 0 && foreignEvidenceRejected === 0,
        mismatches: identityMismatches,
      },
      counts: {
        evidencesTotal: updatedTask.evidences.length,
        verifiedEvidences: updatedTask.evidences.filter(
          (e) => e.verified && !e.simulated && e.verificationStatus !== 'verification_failed'
        ).length,
        failedChecks: updatedTask.verificationChecks.filter((c) => !c.passed).length,
        passedChecks: updatedTask.verificationChecks.filter((c) => c.passed).length,
        foreignEvidenceRejected,
        rawAttempts,
        deduplicatedEvidences: seenEvidenceKeys.size,
      },
      agents: agentTraces,
      agentsWithoutEvidence,
      criticalFailures,
      secondaryFailures,
      tools: {
        selected: Array.from(selectedToolsSet),
        invoked: Array.from(invokedToolsSet),
        succeeded: Array.from(succeededToolsSet),
        failed: Array.from(failedToolsSet),
        blocked: Array.from(blockedToolsSet),
        unexecutedSelected,
      },
      files: fileRecords,
      unauthorizedPaths: Array.from(unauthorizedPaths),
      validations: {
        typecheck: typecheckStatus,
        build: buildStatus,
        tests: testsStatus,
        lint: lintStatus,
        esbuild: esbuildStatus,
        pendingValidations: pendingValidationsList,
      },
      skills: {
        selectedIds: selectedSkillIds,
        injectedOnlyIds,
        executedVerifiedIds,
        failedIds: failedSkillIds,
        blockedIds: blockedSkillIds,
      },
      reassignments,
      retryDeduplication: {
        rawModelOrRetryAttempts:
          input.executions.length + recoveryEventsCount,
        recoveryEventsCount,
        deduplicatedEvidenceCount: seenEvidenceKeys.size,
        budgetConfirmedTokens: budgetSummary?.totals.confirmedTokens,
        budgetConfirmedCalls: budgetSummary?.totals.completedCalls,
        doubleCountingDetected,
      },
      evidenceBreakdown: {
        counts: evidenceCounts,
        aiOnlyAnalysis,
        readOnlyToolVerified,
        entries: evidenceEntries,
      },
      partial: isPartialExecution,
      cancelled: isCancelled,
      reasons: Array.from(new Set(reasons)),
      certifiedAt: new Date().toISOString(),
    };

    return {
      certification,
      receipt,
      taskRecord: updatedTask,
      recommendedRunStatus,
    };
  }
}
