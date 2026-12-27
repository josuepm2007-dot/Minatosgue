import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeCanonicalPathSafe,
  pathsMatchCanonical,
} from '../autonomous/memoryIsolation.ts';
import { redactSecrets } from '../cryptoVault.ts';
import { STUDIO_DATA_ROOT } from '../studioStore.ts';
import type {
  HonestProjectLifecycleState,
  LiveStudioProjectSyncState,
  ProjectContinuityCheckpointSummary,
  ProjectContinuityErrorRecord,
  ProjectContinuityHistoryEvent,
  ProjectContinuityMemory,
  ProjectContinuityRepairRecord,
  ProjectContinuityTechnicalDecision,
  ProjectContinuityTestRecord,
  ProjectContinuityValidationResults,
  ProjectContinuityVerificationReport,
  ProjectType,
} from '../types.ts';

const SCHEMA_VERSION = 1 as const;

function sanitizeOwnerSlug(ownerUid: string): string {
  const clean = ownerUid.trim().replace(/[^a-zA-Z0-9._-]+/g, '_');
  if (!clean || clean === '.' || clean === '..') {
    throw new Error('Acceso denegado: ownerUid inválido para memoria de continuidad.');
  }
  return clean.slice(0, 80);
}

function sanitizeProjectId(projectId: string): string {
  const clean = projectId.trim().replace(/[^a-zA-Z0-9._-]+/g, '_');
  if (!clean || clean === '.' || clean === '..') {
    throw new Error('Acceso denegado: projectId inválido para memoria de continuidad.');
  }
  return clean.slice(0, 120);
}

function sanitizeText(raw: string | undefined, maxLen = 600): string {
  return redactSecrets(String(raw || '').trim()).slice(0, maxLen);
}

function uniqueCap(items: Array<string | undefined | null>, cap = 40, maxLen = 240): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = sanitizeText(raw || '', maxLen);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= cap) break;
  }
  return out;
}

function atomicWritePrivateJson(targetPath: string, data: unknown): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.tmp-${crypto.randomUUID()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);
}

export function computeContinuityIntegrityDigest(
  record: Omit<ProjectContinuityMemory, 'integrityDigest'>
): string {
  const canonicalPayload = JSON.stringify({
    schemaVersion: record.schemaVersion,
    ownerUid: record.ownerUid,
    projectIdentity: record.projectIdentity,
    projectPath: record.projectPath,
    canonicalProjectRoot: record.canonicalProjectRoot,
    description: record.description,
    goal: record.goal,
    techStack: record.techStack,
    architecture: record.architecture,
    fileStructure: record.fileStructure,
    implementedFeatures: record.implementedFeatures,
    pendingFeatures: record.pendingFeatures,
    technicalDecisions: record.technicalDecisions,
    knownErrors: record.knownErrors,
    repairsPerformed: record.repairsPerformed,
    testsExecuted: record.testsExecuted,
    validationResults: record.validationResults,
    lastExecutionState: record.lastExecutionState,
    liveStudioState: record.liveStudioState,
    availableCheckpoints: record.availableCheckpoints,
    honestLifecycleState: record.honestLifecycleState,
    lastActivityAt: record.lastActivityAt,
    continuityHistory: record.continuityHistory,
  });
  return crypto.createHash('sha256').update(canonicalPayload, 'utf-8').digest('hex');
}

export function computeHonestLifecycleState(params: {
  filesCount: number;
  hasRunExecuted: boolean;
  runStatus?: 'running' | 'completed' | 'error' | 'cancelled';
  certificationVerdict?: string;
  validationOk?: boolean | null;
  pendingValidations?: string[];
  unresolvedErrorsCount?: number;
  buildExecuted?: boolean;
  testsExecuted?: boolean;
}): HonestProjectLifecycleState {
  const pendingCount = params.pendingValidations?.length || 0;
  const unresolvedErrors = params.unresolvedErrorsCount || 0;

  if (
    params.runStatus === 'error' ||
    params.certificationVerdict === 'FAILED' ||
    params.certificationVerdict === 'VERIFICATION_FAILED' ||
    params.certificationVerdict === 'BLOCKED' ||
    params.validationOk === false
  ) {
    return 'Con errores';
  }

  if (!params.hasRunExecuted && params.filesCount <= 2) {
    return 'Proyecto creado';
  }

  if (params.runStatus === 'running') {
    return 'Desarrollo en progreso';
  }

  if (
    params.certificationVerdict === 'CERTIFIED' &&
    pendingCount === 0 &&
    unresolvedErrors === 0 &&
    params.filesCount > 0
  ) {
    return 'Proyecto completado';
  }

  if (
    params.certificationVerdict === 'CERTIFIED' &&
    params.validationOk === true &&
    unresolvedErrors === 0
  ) {
    return 'Ejecución verificada';
  }

  if (
    params.certificationVerdict === 'PENDING_VALIDATION' ||
    pendingCount > 0 ||
    (params.filesCount > 0 && params.validationOk === null)
  ) {
    return 'Validación pendiente';
  }

  if (params.certificationVerdict === 'PARTIAL' || params.certificationVerdict === 'AI_ONLY_NO_EXECUTION') {
    return params.filesCount > 0 ? 'Validación pendiente' : 'Desarrollo en progreso';
  }

  if (params.validationOk === true && unresolvedErrors === 0 && (params.buildExecuted || params.testsExecuted)) {
    return 'Ejecución verificada';
  }

  return params.filesCount > 0 ? 'Desarrollo en progreso' : 'Proyecto creado';
}

export interface ProjectContinuityScope {
  ownerUid: string;
  projectId: string;
  projectPath?: string;
  canonicalProjectRoot?: string;
}

export interface InitializeContinuityInput extends ProjectContinuityScope {
  name: string;
  projectType: ProjectType;
  displayType?: string;
  templateId?: string;
  templateLabel?: string;
  description?: string;
  goal?: string;
  techStack?: string[];
  architectureSummary?: string;
  entryPoints?: string[];
  mainDirectories?: string[];
  filePaths?: string[];
  honestLifecycleState?: HonestProjectLifecycleState;
  historyEvent?: Omit<ProjectContinuityHistoryEvent, 'id' | 'timestamp'>;
}

export interface RecordRunContinuityInput extends ProjectContinuityScope {
  name: string;
  projectType: ProjectType;
  displayType?: string;
  templateId?: string;
  templateLabel?: string;
  description?: string;
  goal?: string;
  techStack?: string[];
  sessionId?: string;
  runId: string;
  executionId?: string;
  instruction: string;
  runStatus: 'running' | 'completed' | 'error' | 'cancelled';
  finalSynthesis?: string;
  agentsUsed?: string[];
  touchedFiles?: string[];
  allProjectFiles?: string[];
  implementedFeatures?: string[];
  pendingFeatures?: string[];
  technicalDecisions?: Array<Omit<ProjectContinuityTechnicalDecision, 'id' | 'timestamp'>>;
  knownErrors?: Array<{
    signature: string;
    message: string;
    file?: string;
    severity?: 'warning' | 'error' | 'critical';
    status: 'open' | 'resolved';
  }>;
  repairsPerformed?: Array<Omit<ProjectContinuityRepairRecord, 'id' | 'timestamp'>>;
  testsExecuted?: Array<Omit<ProjectContinuityTestRecord, 'id' | 'timestamp'>>;
  validationResults?: Partial<ProjectContinuityValidationResults>;
  certificationVerdict?: string;
  unifiedPipelineState?: string;
  receiptHash?: string;
  liveStudioContext?: Pick<
    LiveStudioProjectSyncState,
    | 'syncStatus'
    | 'compileState'
    | 'executionState'
    | 'previewState'
    | 'savedCodeState'
    | 'workspaceHash'
    | 'previewBuiltHash'
    | 'lastConfirmedAt'
  > | null;
  checkpoints?: ProjectContinuityCheckpointSummary[];
  architectureSummary?: string;
  entryPoints?: string[];
  mainDirectories?: string[];
  honestLifecycleState?: HonestProjectLifecycleState;
}

export class ProjectContinuityMemoryManager {
  private readonly baseDir: string;
  private readonly cache = new Map<string, ProjectContinuityMemory>();

  constructor(dataRoot = STUDIO_DATA_ROOT) {
    this.baseDir = path.join(dataRoot, 'continuity-memory');
    fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
  }

  private resolveStorageFile(ownerUid: string, projectId: string): string {
    const ownerSlug = sanitizeOwnerSlug(ownerUid);
    const projSlug = sanitizeProjectId(projectId);
    const ownerDir = path.join(this.baseDir, ownerSlug);
    const candidate = path.resolve(ownerDir, `${projSlug}.json`);
    const rootResolved = path.resolve(this.baseDir);
    if (!candidate.startsWith(rootResolved + path.sep)) {
      throw new Error('Acceso denegado: ruta fuera del almacén aislado de continuidad.');
    }
    return candidate;
  }

  private cacheKey(ownerUid: string, projectId: string): string {
    return `${ownerUid.trim()}::${projectId.trim()}`;
  }

  private assertScopeIdentity(scope: ProjectContinuityScope): {
    ownerUid: string;
    projectId: string;
    canonicalRoot: string;
  } {
    const ownerUid = String(scope.ownerUid || '').trim();
    if (!ownerUid || ownerUid === '*') {
      throw new Error('Acceso denegado: se requiere ownerUid verificable para memoria de continuidad.');
    }
    const projectId = String(scope.projectId || '').trim();
    if (!projectId) {
      throw new Error('Acceso denegado: se requiere projectId verificable para memoria de continuidad.');
    }
    const rawPath = (scope.canonicalProjectRoot || scope.projectPath || '').trim();
    if (!rawPath) {
      throw new Error('Acceso denegado: se requiere projectPath/canonicalProjectRoot verificable.');
    }
    const canonicalRoot = normalizeCanonicalPathSafe(rawPath) || path.resolve(rawPath);
    return { ownerUid, projectId, canonicalRoot };
  }

  private validateRecordMatchesScope(
    record: ProjectContinuityMemory,
    scope: { ownerUid: string; projectId: string; canonicalRoot: string }
  ): ProjectContinuityVerificationReport {
    const now = new Date().toISOString();
    if (record.ownerUid !== scope.ownerUid) {
      return {
        ok: false,
        exists: true,
        integrityOk: false,
        identityOk: false,
        tampered: false,
        reason: `Conflicto de aislamiento: la memoria pertenece al propietario "${record.ownerUid}", no a "${scope.ownerUid}".`,
        checkedAt: now,
      };
    }
    if (record.projectIdentity.projectId !== scope.projectId) {
      return {
        ok: false,
        exists: true,
        integrityOk: false,
        identityOk: false,
        tampered: false,
        reason: `Conflicto de aislamiento: projectId "${record.projectIdentity.projectId}" no coincide con "${scope.projectId}".`,
        checkedAt: now,
      };
    }
    if (!pathsMatchCanonical(record.canonicalProjectRoot || record.projectPath, scope.canonicalRoot)) {
      return {
        ok: false,
        exists: true,
        integrityOk: false,
        identityOk: false,
        tampered: false,
        reason: `Conflicto de aislamiento: la ruta canónica "${record.canonicalProjectRoot}" no coincide con "${scope.canonicalRoot}".`,
        checkedAt: now,
      };
    }
    const { integrityDigest, ...body } = record;
    const expected = computeContinuityIntegrityDigest(body);
    if (!integrityDigest || expected !== integrityDigest) {
      return {
        ok: false,
        exists: true,
        integrityOk: false,
        identityOk: true,
        tampered: true,
        expectedDigest: expected,
        actualDigest: integrityDigest,
        reason: 'Integridad comprometida: el hash SHA-256 de la memoria de continuidad no coincide.',
        checkedAt: now,
      };
    }
    return {
      ok: true,
      exists: true,
      integrityOk: true,
      identityOk: true,
      tampered: false,
      expectedDigest: expected,
      actualDigest: integrityDigest,
      reason: 'Identidad e integridad SHA-256 verificadas.',
      checkedAt: now,
    };
  }

  private saveRecord(recordBody: Omit<ProjectContinuityMemory, 'integrityDigest'>): ProjectContinuityMemory {
    const filePath = this.resolveStorageFile(
      recordBody.ownerUid,
      recordBody.projectIdentity.projectId
    );
    const integrityDigest = computeContinuityIntegrityDigest(recordBody);
    const fullRecord: ProjectContinuityMemory = {
      ...recordBody,
      integrityDigest,
    };
    atomicWritePrivateJson(filePath, fullRecord);
    this.cache.set(
      this.cacheKey(recordBody.ownerUid, recordBody.projectIdentity.projectId),
      fullRecord
    );
    return fullRecord;
  }

  private readRawRecord(ownerUid: string, projectId: string): ProjectContinuityMemory | null {
    const filePath = this.resolveStorageFile(ownerUid, projectId);
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ProjectContinuityMemory;
        if (parsed && typeof parsed === 'object' && parsed.projectIdentity?.projectId) {
          this.cache.set(this.cacheKey(ownerUid, projectId), parsed);
          return parsed;
        }
      } catch {
        return null;
      }
    }
    return this.cache.get(this.cacheKey(ownerUid, projectId)) || null;
  }

  verifyIntegrity(scope: ProjectContinuityScope): ProjectContinuityVerificationReport {
    const checked = this.assertScopeIdentity(scope);
    const filePath = this.resolveStorageFile(checked.ownerUid, checked.projectId);
    if (!fs.existsSync(filePath)) {
      return {
        ok: false,
        exists: false,
        integrityOk: false,
        identityOk: false,
        tampered: false,
        reason: 'Aún no existe memoria de continuidad persistida para este proyecto.',
        checkedAt: new Date().toISOString(),
      };
    }
    let parsed: ProjectContinuityMemory | null = null;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ProjectContinuityMemory;
    } catch {
      return {
        ok: false,
        exists: true,
        integrityOk: false,
        identityOk: false,
        tampered: true,
        reason: 'Memoria de continuidad corrupta (JSON inválido).',
        checkedAt: new Date().toISOString(),
      };
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.projectIdentity?.projectId) {
      return {
        ok: false,
        exists: true,
        integrityOk: false,
        identityOk: false,
        tampered: true,
        reason: 'Estructura de memoria de continuidad alterada o incompleta.',
        checkedAt: new Date().toISOString(),
      };
    }
    return this.validateRecordMatchesScope(parsed, checked);
  }

  getForProject(scope: ProjectContinuityScope): ProjectContinuityMemory | null {
    const checked = this.assertScopeIdentity(scope);
    const raw = this.readRawRecord(checked.ownerUid, checked.projectId);
    if (!raw) return null;
    const verification = this.validateRecordMatchesScope(raw, checked);
    if (!verification.ok) {
      throw new Error(verification.reason);
    }
    return JSON.parse(JSON.stringify(raw)) as ProjectContinuityMemory;
  }

  listByOwner(ownerUid: string): ProjectContinuityMemory[] {
    const cleanUid = String(ownerUid || '').trim();
    if (!cleanUid || cleanUid === '*') {
      throw new Error('Acceso denegado: ownerUid verificable requerido.');
    }
    const ownerDir = path.join(this.baseDir, sanitizeOwnerSlug(cleanUid));
    if (!fs.existsSync(ownerDir)) return [];
    const out: ProjectContinuityMemory[] = [];
    for (const file of fs.readdirSync(ownerDir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(ownerDir, file), 'utf-8')
        ) as ProjectContinuityMemory;
        if (!parsed?.projectIdentity?.projectId) continue;
        const check = this.validateRecordMatchesScope(parsed, {
          ownerUid: cleanUid,
          projectId: parsed.projectIdentity.projectId,
          canonicalRoot:
            normalizeCanonicalPathSafe(parsed.canonicalProjectRoot || parsed.projectPath) ||
            parsed.canonicalProjectRoot,
        });
        if (check.ok) {
          out.push(parsed);
        }
      } catch {
        // skip unreadable corrupted files in list view; verifyIntegrity catches them per project
      }
    }
    return out.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  }

  initializeProject(input: InitializeContinuityInput): ProjectContinuityMemory {
    const checked = this.assertScopeIdentity(input);
    const existing = this.readRawRecord(checked.ownerUid, checked.projectId);
    if (existing) {
      const check = this.validateRecordMatchesScope(existing, checked);
      if (!check.ok) {
        throw new Error(check.reason);
      }
      return existing;
    }

    const now = new Date().toISOString();
    const files = uniqueCap(input.filePaths || [], 120, 300);
    const mainDirectories =
      input.mainDirectories && input.mainDirectories.length > 0
        ? uniqueCap(input.mainDirectories, 25, 100)
        : uniqueCap(
            files.map((f) => (f.includes('/') ? f.split('/')[0] : '')).filter(Boolean),
            25,
            100
          );
    const entryPoints =
      input.entryPoints && input.entryPoints.length > 0
        ? uniqueCap(input.entryPoints, 10, 200)
        : files
            .filter((f) =>
              /^(index\.html|src\/main\.tsx?|src\/App\.tsx?|server\.ts|server\.js|main\.py|src\/main\.rs)$/i.test(
                f
              )
            )
            .slice(0, 8);

    const history: ProjectContinuityHistoryEvent[] = [
      {
        id: `cevt-${crypto.randomUUID().slice(0, 10)}`,
        timestamp: now,
        kind: input.historyEvent?.kind || 'project_created',
        summary:
          sanitizeText(input.historyEvent?.summary, 320) ||
          `Proyecto "${input.name}" inicializado (${input.displayType || input.projectType}).`,
        runId: input.historyEvent?.runId,
        sessionId: input.historyEvent?.sessionId,
        outcome: input.historyEvent?.outcome || 'ok',
      },
    ];

    return this.saveRecord({
      schemaVersion: SCHEMA_VERSION,
      ownerUid: checked.ownerUid,
      projectIdentity: {
        projectId: checked.projectId,
        name: sanitizeText(input.name, 140) || checked.projectId,
        projectType: input.projectType || 'web',
        displayType: sanitizeText(input.displayType || input.projectType, 80) || 'Web',
        ...(input.templateId ? { templateId: sanitizeText(input.templateId, 80) } : {}),
        ...(input.templateLabel ? { templateLabel: sanitizeText(input.templateLabel, 80) } : {}),
      },
      projectPath: input.projectPath ? path.resolve(input.projectPath) : checked.canonicalRoot,
      canonicalProjectRoot: checked.canonicalRoot,
      description: sanitizeText(input.description, 800),
      goal: sanitizeText(input.goal, 800),
      techStack: uniqueCap(input.techStack || [], 20, 60),
      architecture: {
        summary:
          sanitizeText(input.architectureSummary, 600) ||
          `Arquitectura modular ${(input.displayType || input.projectType || 'web').toLowerCase()} aislada en ${checked.canonicalRoot}.`,
        pattern: `${input.projectType || 'web'}-modular`,
        entryPoints,
        mainDirectories,
        lastUpdatedAt: now,
      },
      fileStructure: {
        totalFiles: files.length,
        sampleFiles: files.slice(0, 80),
        touchedInRuns: [],
      },
      implementedFeatures: [],
      pendingFeatures: input.goal ? [sanitizeText(input.goal, 220)] : [],
      technicalDecisions: [],
      knownErrors: [],
      repairsPerformed: [],
      testsExecuted: [],
      validationResults: {
        status: 'NOT_RUN',
        typecheck: 'NOT_RUN',
        build: 'NOT_RUN',
        tests: 'NOT_RUN',
        lint: 'NOT_RUN',
        esbuild: 'NOT_RUN',
        pendingValidations: ['Validación inicial pendiente tras implementación'],
        summary: 'Validación pendiente de ejecución.',
      },
      lastExecutionState: {
        status: 'idle',
        agentsUsed: [],
      },
      liveStudioState: {
        syncStatus: 'PENDIENTE',
        compileState: 'idle',
        executionState: 'idle',
        previewState: 'unavailable',
        savedCodeState: files.length > 0 ? 'saved' : 'empty',
        workspaceHash: '',
      },
      availableCheckpoints: [],
      honestLifecycleState: input.honestLifecycleState || 'Proyecto creado',
      lastActivityAt: now,
      continuityHistory: history,
      createdAt: now,
      updatedAt: now,
    });
  }

  recordRunOutcome(input: RecordRunContinuityInput): ProjectContinuityMemory {
    const checked = this.assertScopeIdentity(input);
    const existingRaw = this.readRawRecord(checked.ownerUid, checked.projectId);
    let base: ProjectContinuityMemory;
    if (existingRaw) {
      const check = this.validateRecordMatchesScope(existingRaw, checked);
      if (!check.ok) {
        throw new Error(check.reason);
      }
      base = existingRaw;
    } else {
      base = this.initializeProject({
        ownerUid: checked.ownerUid,
        projectId: checked.projectId,
        projectPath: input.projectPath,
        canonicalProjectRoot: checked.canonicalRoot,
        name: input.name,
        projectType: input.projectType,
        displayType: input.displayType,
        templateId: input.templateId,
        templateLabel: input.templateLabel,
        description: input.description,
        goal: input.goal,
        techStack: input.techStack,
        filePaths: input.allProjectFiles,
      });
    }

    const now = new Date().toISOString();
    const allFiles = uniqueCap(
      [...(input.allProjectFiles || []), ...(input.touchedFiles || [])],
      160,
      300
    );
    const mainDirectories =
      input.mainDirectories && input.mainDirectories.length > 0
        ? uniqueCap(input.mainDirectories, 25, 100)
        : uniqueCap(
            [
              ...base.architecture.mainDirectories,
              ...allFiles.map((f) => (f.includes('/') ? f.split('/')[0] : '')).filter(Boolean),
            ],
            25,
            100
          );
    const entryPoints =
      input.entryPoints && input.entryPoints.length > 0
        ? uniqueCap(input.entryPoints, 12, 200)
        : uniqueCap(
            [
              ...base.architecture.entryPoints,
              ...allFiles.filter((f) =>
                /^(index\.html|src\/main\.tsx?|src\/App\.tsx?|server\.ts|server\.js|main\.py|src\/main\.rs)$/i.test(
                  f
                )
              ),
            ],
            12,
            200
          );

    // Merge known errors deterministically by signature
    const errorMap = new Map<string, ProjectContinuityErrorRecord>();
    for (const prevErr of base.knownErrors) {
      errorMap.set(prevErr.signature, { ...prevErr });
    }
    for (const nextErr of input.knownErrors || []) {
      const sig = sanitizeText(nextErr.signature || nextErr.message, 160);
      if (!sig) continue;
      const existingErr = errorMap.get(sig);
      if (nextErr.status === 'resolved') {
        if (existingErr) {
          errorMap.set(sig, {
            ...existingErr,
            status: 'resolved',
            resolvedAt: existingErr.resolvedAt || now,
          });
        } else {
          errorMap.set(sig, {
            id: `cerr-${crypto.randomUUID().slice(0, 8)}`,
            signature: sig,
            message: sanitizeText(nextErr.message, 320),
            file: nextErr.file ? sanitizeText(nextErr.file, 200) : undefined,
            severity: nextErr.severity || 'error',
            status: 'resolved',
            detectedAt: now,
            resolvedAt: now,
          });
        }
      } else {
        errorMap.set(sig, {
          id: existingErr?.id || `cerr-${crypto.randomUUID().slice(0, 8)}`,
          signature: sig,
          message: sanitizeText(nextErr.message, 320),
          file: nextErr.file ? sanitizeText(nextErr.file, 200) : existingErr?.file,
          severity: nextErr.severity || existingErr?.severity || 'error',
          status: 'open',
          detectedAt: existingErr?.detectedAt || now,
        });
      }
    }
    const mergedErrors = Array.from(errorMap.values()).slice(-60);
    const openErrorsCount = mergedErrors.filter((e) => e.status === 'open').length;

    const mergedDecisions: ProjectContinuityTechnicalDecision[] = [
      ...base.technicalDecisions,
      ...(input.technicalDecisions || []).map((d) => ({
        id: `cdec-${crypto.randomUUID().slice(0, 8)}`,
        topic: sanitizeText(d.topic, 80),
        decision: sanitizeText(d.decision, 240),
        rationale: sanitizeText(d.rationale, 360),
        agentName: d.agentName ? sanitizeText(d.agentName, 80) : undefined,
        timestamp: now,
      })),
    ].slice(-40);

    const mergedRepairs: ProjectContinuityRepairRecord[] = [
      ...base.repairsPerformed,
      ...(input.repairsPerformed || []).map((r) => ({
        id: `crep-${crypto.randomUUID().slice(0, 8)}`,
        summary: sanitizeText(r.summary, 280),
        strategy: r.strategy ? sanitizeText(r.strategy, 80) : undefined,
        modifiedFiles: uniqueCap(r.modifiedFiles || [], 25, 200),
        outcome: r.outcome,
        runId: r.runId || input.runId,
        timestamp: now,
      })),
    ].slice(-40);

    const mergedTests: ProjectContinuityTestRecord[] = [
      ...base.testsExecuted,
      ...(input.testsExecuted || []).map((t) => ({
        id: `ctst-${crypto.randomUUID().slice(0, 8)}`,
        name: sanitizeText(t.name, 140),
        suite: sanitizeText(t.suite, 120),
        passed: t.passed,
        summary: sanitizeText(t.summary, 260),
        runId: t.runId || input.runId,
        timestamp: now,
      })),
    ].slice(-40);

    const nextValidation: ProjectContinuityValidationResults = {
      status: input.validationResults?.status || base.validationResults.status,
      typecheck: input.validationResults?.typecheck || base.validationResults.typecheck,
      build: input.validationResults?.build || base.validationResults.build,
      tests: input.validationResults?.tests || base.validationResults.tests,
      lint: input.validationResults?.lint || base.validationResults.lint,
      esbuild: input.validationResults?.esbuild || base.validationResults.esbuild,
      pendingValidations:
        input.validationResults?.pendingValidations !== undefined
          ? uniqueCap(input.validationResults.pendingValidations, 15, 160)
          : base.validationResults.pendingValidations,
      lastValidatedAt: input.validationResults?.lastValidatedAt || now,
      summary: sanitizeText(
        input.validationResults?.summary || base.validationResults.summary,
        320
      ),
    };

    const nextLiveStudio = input.liveStudioContext
      ? {
          syncStatus: input.liveStudioContext.syncStatus,
          compileState: input.liveStudioContext.compileState,
          executionState: input.liveStudioContext.executionState,
          previewState: input.liveStudioContext.previewState,
          savedCodeState: input.liveStudioContext.savedCodeState,
          workspaceHash: input.liveStudioContext.workspaceHash,
          previewBuiltHash: input.liveStudioContext.previewBuiltHash,
          lastConfirmedAt: input.liveStudioContext.lastConfirmedAt || now,
        }
      : base.liveStudioState;

    // Merge checkpoints uniquely by checkpointId
    const cpMap = new Map<string, ProjectContinuityCheckpointSummary>();
    for (const cp of base.availableCheckpoints) {
      cpMap.set(cp.checkpointId, cp);
    }
    for (const cp of input.checkpoints || []) {
      if (cp.checkpointId) cpMap.set(cp.checkpointId, cp);
    }
    const mergedCheckpoints = Array.from(cpMap.values()).slice(-30);

    const implementedSet = new Set(base.implementedFeatures);
    for (const f of input.implementedFeatures || []) {
      const clean = sanitizeText(f, 200);
      if (clean) implementedSet.add(clean);
    }

    const pendingFeatures =
      input.pendingFeatures !== undefined
        ? uniqueCap(input.pendingFeatures, 30, 220)
        : base.pendingFeatures.filter((p) => !implementedSet.has(p));

    const honestState =
      input.honestLifecycleState ||
      computeHonestLifecycleState({
        filesCount: allFiles.length,
        hasRunExecuted: true,
        runStatus: input.runStatus,
        certificationVerdict: input.certificationVerdict,
        validationOk:
          nextValidation.status === 'PASS'
            ? true
            : nextValidation.status === 'FAIL'
              ? false
              : null,
        pendingValidations: nextValidation.pendingValidations,
        unresolvedErrorsCount: openErrorsCount,
        buildExecuted: nextValidation.build !== 'NOT_RUN' || nextValidation.esbuild !== 'NOT_RUN',
        testsExecuted: nextValidation.tests !== 'NOT_RUN',
      });

    const historyOutcome: ProjectContinuityHistoryEvent['outcome'] =
      input.runStatus === 'error' || nextValidation.status === 'FAIL'
        ? 'error'
        : input.runStatus === 'cancelled' ||
            input.certificationVerdict === 'PARTIAL' ||
            input.certificationVerdict === 'PENDING_VALIDATION'
          ? 'partial'
          : 'ok';

    const nextHistory: ProjectContinuityHistoryEvent[] = [
      ...base.continuityHistory,
      {
        id: `cevt-${crypto.randomUUID().slice(0, 10)}`,
        timestamp: now,
        kind:
          (input.repairsPerformed?.length || 0) > 0
            ? ('repair_executed' as const)
            : ('run_completed' as const),
        summary: sanitizeText(
          `[${honestState}] ${input.instruction.slice(0, 120)} · ${(input.touchedFiles || []).length} archivo(s) · cert=${input.certificationVerdict || input.runStatus}`,
          320
        ),
        runId: input.runId,
        sessionId: input.sessionId,
        outcome: historyOutcome,
      },
    ].slice(-80);

    return this.saveRecord({
      schemaVersion: SCHEMA_VERSION,
      ownerUid: checked.ownerUid,
      projectIdentity: {
        ...base.projectIdentity,
        name: sanitizeText(input.name || base.projectIdentity.name, 140),
        projectType: input.projectType || base.projectIdentity.projectType,
        displayType: sanitizeText(
          input.displayType || base.projectIdentity.displayType,
          80
        ),
        templateId: input.templateId || base.projectIdentity.templateId,
        templateLabel: input.templateLabel || base.projectIdentity.templateLabel,
      },
      projectPath: input.projectPath ? path.resolve(input.projectPath) : base.projectPath,
      canonicalProjectRoot: checked.canonicalRoot,
      description: sanitizeText(input.description || base.description, 800),
      goal: sanitizeText(input.goal || base.goal, 800),
      techStack: uniqueCap([...(base.techStack || []), ...(input.techStack || [])], 24, 60),
      architecture: {
        summary:
          sanitizeText(input.architectureSummary, 600) ||
          base.architecture.summary,
        pattern: base.architecture.pattern,
        entryPoints,
        mainDirectories,
        lastUpdatedAt: now,
      },
      fileStructure: {
        totalFiles: allFiles.length,
        sampleFiles: allFiles.slice(0, 100),
        touchedInRuns: uniqueCap(
          [...(base.fileStructure.touchedInRuns || []), ...(input.touchedFiles || [])],
          100,
          240
        ),
      },
      implementedFeatures: Array.from(implementedSet).slice(-50),
      pendingFeatures,
      technicalDecisions: mergedDecisions,
      knownErrors: mergedErrors,
      repairsPerformed: mergedRepairs,
      testsExecuted: mergedTests,
      validationResults: nextValidation,
      lastExecutionState: {
        runId: input.runId,
        sessionId: input.sessionId,
        executionId: input.executionId || input.runId,
        status: input.runStatus,
        certificationVerdict: input.certificationVerdict,
        unifiedPipelineState: input.unifiedPipelineState,
        receiptHash: input.receiptHash,
        agentsUsed: uniqueCap(input.agentsUsed || [], 40, 80),
        summary: sanitizeText(input.finalSynthesis, 420),
        timestamp: now,
      },
      liveStudioState: nextLiveStudio,
      availableCheckpoints: mergedCheckpoints,
      honestLifecycleState: honestState,
      lastActivityAt: now,
      continuityHistory: nextHistory,
      createdAt: base.createdAt,
      updatedAt: now,
    });
  }

  addDecisionOrPendingNote(
    scope: ProjectContinuityScope,
    note: {
      decision?: { topic: string; decision: string; rationale: string };
      pendingFeature?: string;
      implementedFeature?: string;
    }
  ): ProjectContinuityMemory {
    const record = this.getForProject(scope);
    if (!record) {
      throw new Error('No existe memoria de continuidad inicializada para este proyecto.');
    }
    const now = new Date().toISOString();
    const nextDecisions = note.decision
      ? [
          ...record.technicalDecisions,
          {
            id: `cdec-${crypto.randomUUID().slice(0, 8)}`,
            topic: sanitizeText(note.decision.topic, 80),
            decision: sanitizeText(note.decision.decision, 240),
            rationale: sanitizeText(note.decision.rationale, 360),
            timestamp: now,
          },
        ].slice(-40)
      : record.technicalDecisions;

    const nextImplemented = note.implementedFeature
      ? uniqueCap([...record.implementedFeatures, note.implementedFeature], 50, 200)
      : record.implementedFeatures;
    const nextPending = note.pendingFeature
      ? uniqueCap([...record.pendingFeatures, note.pendingFeature], 30, 220)
      : record.pendingFeatures.filter((p) => p !== note.implementedFeature);

    const nextHistory: ProjectContinuityHistoryEvent[] = [
      ...record.continuityHistory,
      {
        id: `cevt-${crypto.randomUUID().slice(0, 10)}`,
        timestamp: now,
        kind: 'note_added' as const,
        summary: sanitizeText(
          note.decision
            ? `Decisión técnica: ${note.decision.decision}`
            : note.implementedFeature
              ? `Funcionalidad marcada como implementada: ${note.implementedFeature}`
              : `Pendiente agregado: ${note.pendingFeature || ''}`,
          300
        ),
        outcome: 'ok' as const,
      },
    ].slice(-80);

    const { integrityDigest: _drop, ...body } = record;
    return this.saveRecord({
      ...body,
      technicalDecisions: nextDecisions,
      implementedFeatures: nextImplemented,
      pendingFeatures: nextPending,
      lastActivityAt: now,
      updatedAt: now,
      continuityHistory: nextHistory,
    });
  }

  buildResumeContext(scope: ProjectContinuityScope, maxChars = 4200): string {
    const record = this.getForProject(scope);
    if (!record) return '';
    const openErrors = record.knownErrors.filter((e) => e.status === 'open').slice(-5);
    const recentRepairs = record.repairsPerformed.slice(-3);
    const recentDecisions = record.technicalDecisions.slice(-5);
    const recentTests = record.testsExecuted.slice(-3);

    const lines = [
      `MEMORIA DE CONTINUIDAD DEL PROYECTO (${record.projectIdentity.name} · ${record.projectIdentity.projectId})`,
      `- Estado actual del ciclo de vida: ${record.honestLifecycleState}`,
      `- Tipo y stack: ${record.projectIdentity.displayType} | ${record.techStack.join(', ') || 'TypeScript'}`,
      `- Ruta canónica: ${record.canonicalProjectRoot}`,
      `- Objetivo: ${record.goal || record.description || 'N/A'}`,
      `- Arquitectura: ${record.architecture.summary} (directorios: ${record.architecture.mainDirectories.join(', ') || 'raíz'}; entradas: ${record.architecture.entryPoints.join(', ') || 'por definir'})`,
      `- Archivos registrados (${record.fileStructure.totalFiles}): ${record.fileStructure.sampleFiles.slice(0, 20).join(', ') || 'sin archivos aún'}`,
      record.implementedFeatures.length > 0
        ? `- Funcionalidades implementadas: ${record.implementedFeatures.slice(-8).join(' | ')}`
        : '',
      record.pendingFeatures.length > 0
        ? `- Funcionalidades pendientes: ${record.pendingFeatures.slice(0, 8).join(' | ')}`
        : '',
      recentDecisions.length > 0
        ? `- Decisiones técnicas previas: ${recentDecisions.map((d) => `[${d.topic}] ${d.decision}`).join(' | ')}`
        : '',
      openErrors.length > 0
        ? `- Errores abiertos conocidos: ${openErrors.map((e) => `${e.file ? e.file + ': ' : ''}${e.message}`).join(' | ')}`
        : '- Errores abiertos conocidos: ninguno',
      recentRepairs.length > 0
        ? `- Reparaciones realizadas: ${recentRepairs.map((r) => `${r.summary} (${r.outcome})`).join(' | ')}`
        : '',
      recentTests.length > 0
        ? `- Pruebas recientes: ${recentTests.map((t) => `${t.name}=${t.passed === true ? 'PASS' : t.passed === false ? 'FAIL' : 'NOT_RUN'}`).join(' | ')}`
        : '',
      `- Validación vigente: ${record.validationResults.status} (typecheck=${record.validationResults.typecheck}, build=${record.validationResults.build}, tests=${record.validationResults.tests}, esbuild=${record.validationResults.esbuild})${record.validationResults.pendingValidations.length ? ` · Pendientes: ${record.validationResults.pendingValidations.join(', ')}` : ''}`,
      `- Live Studio: sync=${record.liveStudioState.syncStatus}, compile=${record.liveStudioState.compileState}, preview=${record.liveStudioState.previewState}`,
      record.lastExecutionState.runId
        ? `- Última ejecución: run=${record.lastExecutionState.runId}, estado=${record.lastExecutionState.status}, cert=${record.lastExecutionState.certificationVerdict || 'N/A'}`
        : '',
      `- Checkpoints disponibles: ${record.availableCheckpoints.length} | Integridad SHA-256: ${record.integrityDigest.slice(0, 16)}...`,
    ].filter(Boolean);

    const combined = lines.join('\n');
    return combined.length <= maxChars ? combined : `${combined.slice(0, maxChars - 3)}...`;
  }
}
