import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentBudgetManager } from '../autonomous/agentBudgetManager.ts';
import type { SkillExecutionEngine } from '../autonomous/skillExecutionEngine.ts';
import type { SkillExecutionRecord } from '../autonomous/types.ts';
import { redactSecrets } from '../cryptoVault.ts';
import { validateAgentActionPermission } from '../engineering/agents/catalog.ts';
import {
  checkProtectedRepairPath,
  executeVerifiedRollback,
  IncrementalRepairLedger,
  type RollbackSnapshotInput,
  type RollbackVerificationReport,
} from '../engineering/incrementalRepair.ts';
import type { SkillRegistry } from '../engineering/skills/registry.ts';
import type { AgentProfile } from '../types.ts';
import { isPathInsideRoot } from './executionCertificationBridge.ts';
import {
  recordOrchestratorSkillEvidence,
  resolveRouteForAgent,
  type AgentRouteBinding,
} from './intelligentRoutingCoordinator.ts';

// ---------------------------------------------------------------------------
// 1. Types — 14-Category Structured Diagnosis, Checkpoints, Comparison & Loop
// ---------------------------------------------------------------------------

export const PROGRESSIVE_ERROR_CATEGORIES = [
  'syntax',
  'typescript',
  'compilation',
  'runtime',
  'dependencies',
  'integration',
  'api',
  'routes',
  'imports',
  'components',
  'state',
  'persistence',
  'tests',
  'configuration',
] as const;

export type ProgressiveErrorCategory = (typeof PROGRESSIVE_ERROR_CATEGORIES)[number];

export type DiagnosisSeverity = 'critical' | 'high' | 'medium' | 'low';

export type RepairStrategyId =
  | 'surgical_patch'
  | 'type_contract_alignment'
  | 'import_export_resolution'
  | 'dependency_manifest_repair'
  | 'route_context_repair'
  | 'component_state_repair'
  | 'persistence_schema_repair'
  | 'runtime_guard_repair'
  | 'config_repair'
  | 'test_alignment_repair';

export interface StructuredRepairDiagnosis {
  problemId: string;
  signature: string;
  category: ProgressiveErrorCategory;
  projectId: string;
  projectPath: string;
  runId: string;
  executionId: string;
  affectedFile: string;
  approxLocation?: {
    line?: number;
    column?: number;
    symbol?: string;
  };
  originalMessage: string;
  probableCause: string;
  confirmedCause?: string;
  causeStatus: 'probable' | 'confirmed';
  evidence: string[];
  severity: DiagnosisSeverity;
  priorityScore: number;
  affectedDependencies: string[];
  repairStrategy: RepairStrategyId;
}

export interface CheckpointFileEntry {
  relPath: string;
  existed: boolean;
  content: string;
  sha256: string | null;
  mtimeMs: number | null;
  size: number;
}

export interface ProgressiveCheckpointRecord {
  checkpointId: string;
  ownerUid: string;
  projectId: string;
  canonicalProjectRoot: string;
  sessionId?: string;
  runId: string;
  executionId: string;
  cycleNumber: number;
  createdAt: string;
  diagnosisIds: string[];
  files: CheckpointFileEntry[];
  testBaselineHashes: Record<string, string>;
  manifestSha256: string;
  recoverable: boolean;
  recoverabilityReason: string;
  status: 'active' | 'accepted' | 'rolled_back' | 'halted_conflict' | 'unrecoverable';
  postRepairExpectedHashes?: Record<string, string | null>;
  rollbackReport?: RollbackVerificationReport;
}

export interface ValidationSnapshot {
  capturedAt: string;
  ok: boolean;
  tsErrorCount: number;
  compileErrorCount: number;
  failedTestCount: number;
  runtimeErrorCount: number;
  pendingValidationCount: number;
  totalIssues: number;
  integrityOk: boolean;
  criticalTaskStatus: 'ok' | 'degraded' | 'failed';
  certificationOk?: boolean;
  certificationVerdict?: string;
  errorSignatures: string[];
  diagnoses: StructuredRepairDiagnosis[];
  testFilesCount: number;
  testBaselineHashes: Record<string, string>;
  assertionsCount: number;
  fileIntegrityOk: boolean;
  functionalChecksPassed?: number;
  functionalChecksFailed?: number;
}

export type ComparisonVerdict = 'improved' | 'equivalent' | 'regressed';

export interface RepairComparisonResult {
  verdict: ComparisonVerdict;
  accepted: boolean;
  reasons: string[];
  resolvedSignatures: string[];
  remainingSignatures: string[];
  newlyIntroducedSignatures: string[];
  testTamperingDetected: boolean;
  functionalRegressionDetected: boolean;
  certificationRegressed: boolean;
  deltas: {
    tsErrors: number;
    compileErrors: number;
    failedTests: number;
    runtimeErrors: number;
    pendingValidations: number;
    totalIssues: number;
  };
}

export interface AgentSkillSelectionResult {
  ok: boolean;
  agent?: AgentProfile;
  routeBinding?: AgentRouteBinding;
  selectedSkillIds: string[];
  rejectedAgents: Array<{ agentId: string; reason: string }>;
  rejectedSkills: Array<{ skillId: string; reason: string }>;
  selectionReason: string;
}

export interface ProgressiveRepairLimits {
  /** Configurable max repair cycles per run (NO fixed universal 3-attempt cap). */
  maxRepairsPerRun: number;
  /** Maximum elapsed wall-clock ms for the progressive repair loop. */
  maxDurationMs: number;
  /** Maximum times the exact same diagnostic signature can trigger attempts without new evidence. */
  maxDiagnosticsRepeats: number;
  /** Maximum repairs touching the same affectedFile in one run. */
  maxRepairsPerFile: number;
  /** Maximum concurrent non-conflicting agents per parallel wave. */
  maxConcurrentAgents: number;
  /** Maximum consecutive cycles without net improvement before halting. */
  maxConsecutiveNoProgress: number;
  /** Allow editing test files (false by default to prevent faking passes). */
  allowTestEdits: boolean;
  /** Block high-risk structural changes without explicit approval. */
  requireApprovalForHighRisk: boolean;
  /** Optional explicit approval token/flag when high-risk repairs are pre-approved. */
  highRiskApproved: boolean;
}

export const DEFAULT_PROGRESSIVE_REPAIR_LIMITS: ProgressiveRepairLimits = {
  maxRepairsPerRun: 6,
  maxDurationMs: 300_000,
  maxDiagnosticsRepeats: 2,
  maxRepairsPerFile: 4,
  maxConcurrentAgents: 2,
  maxConsecutiveNoProgress: 2,
  allowTestEdits: false,
  requireApprovalForHighRisk: false,
  highRiskApproved: false,
};

export type ProgressiveRepairStopReason =
  | 'resolved'
  | 'budget_exhausted'
  | 'timeout'
  | 'max_repairs_reached'
  | 'max_file_repairs_reached'
  | 'diagnostic_repeat_limit'
  | 'no_compatible_agent'
  | 'approval_required'
  | 'high_risk_blocked'
  | 'checkpoint_unrecoverable'
  | 'concurrent_modification_detected'
  | 'duplicate_failed_repair_blocked'
  | 'no_improvement_limit'
  | 'cancelled';

export interface ProgressiveRepairCycleRecord {
  cycleNumber: number;
  startedAt: string;
  finishedAt: string;
  diagnosesTargeted: StructuredRepairDiagnosis[];
  agentId: string;
  agentName: string;
  selectedSkillIds: string[];
  rejectedAgents: Array<{ agentId: string; reason: string }>;
  strategy: RepairStrategyId;
  replanFromCycle?: number;
  checkpointId: string;
  touchedFiles: string[];
  blockedFiles: Array<{ path: string; reason: string }>;
  outcome:
    | 'accepted'
    | 'rolled_back'
    | 'skipped_duplicate'
    | 'halted_concurrent_edit'
    | 'halted_unrecoverable_checkpoint'
    | 'provider_error'
    | 'no_changes';
  comparison?: RepairComparisonResult;
  rollbackReport?: RollbackVerificationReport;
  providerRecoveryCount: number;
  notes: string[];
}

export interface ProgressiveRepairFinalReport {
  reportId: string;
  ownerUid: string;
  projectId: string;
  projectPath: string;
  sessionId?: string;
  runId: string;
  executionId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  limits: ProgressiveRepairLimits;
  initialDiagnosticsCount: number;
  remainingDiagnosticsCount: number;
  resolvedDiagnosticsCount: number;
  cyclesAttempted: number;
  acceptedCycles: number;
  rolledBackCycles: number;
  checkpointsCreated: number;
  duplicateRepairsBlocked: number;
  replanCount: number;
  stopReason: ProgressiveRepairStopReason;
  resolved: boolean;
  initialSnapshot: ValidationSnapshot;
  finalSnapshot: ValidationSnapshot;
  remainingDiagnoses: StructuredRepairDiagnosis[];
  cycles: ProgressiveRepairCycleRecord[];
  certificationVerdictBefore?: string;
  certificationVerdictAfter?: string;
}

export type ProgressiveRepairEvent =
  | {
      type: 'repair_detected';
      runId: string;
      executionId: string;
      diagnosesCount: number;
      diagnoses: StructuredRepairDiagnosis[];
    }
  | {
      type: 'repair_cycle_started';
      runId: string;
      executionId: string;
      cycleNumber: number;
      targetDiagnosis: StructuredRepairDiagnosis;
      agentId: string;
      agentName: string;
      selectedSkillIds: string[];
      strategy: RepairStrategyId;
      replanFromCycle?: number;
    }
  | {
      type: 'repair_checkpoint_created';
      runId: string;
      executionId: string;
      cycleNumber: number;
      checkpointId: string;
      recoverable: boolean;
      filesCount: number;
    }
  | {
      type: 'repair_applied';
      runId: string;
      executionId: string;
      cycleNumber: number;
      touchedFiles: string[];
    }
  | {
      type: 'repair_compared';
      runId: string;
      executionId: string;
      cycleNumber: number;
      verdict: ComparisonVerdict;
      accepted: boolean;
      reasons: string[];
    }
  | {
      type: 'repair_rolled_back';
      runId: string;
      executionId: string;
      cycleNumber: number;
      checkpointId: string;
      allVerified: boolean;
      reasons: string[];
    }
  | {
      type: 'repair_completed';
      runId: string;
      executionId: string;
      stopReason: ProgressiveRepairStopReason;
      resolved: boolean;
      cyclesAttempted: number;
      acceptedCycles: number;
      rolledBackCycles: number;
    };

// ---------------------------------------------------------------------------
// 2. Helpers: Hashing, Normalization & Safe Path Checks
// ---------------------------------------------------------------------------

export function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeRelPath(p: string): string {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

function isTestFilePath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).toLowerCase();
  return (
    /(^|\/)(tests|__tests__|spec)\//i.test(norm) ||
    /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(norm)
  );
}

function countTestAssertions(content: string): number {
  const matches = content.match(/\b(expect\s*\(|assert(?:\.[a-zA-Z_]+|\s*\()|it\s*\(|test\s*\()/g);
  return matches ? matches.length : 0;
}

export function validateSafeProjectWritePath(
  candidatePath: string,
  canonicalProjectRoot: string,
  allowTestEdits = false
): { safe: boolean; normalizedRel: string; absPath?: string; reason?: string } {
  const raw = String(candidatePath || '').trim();
  if (!raw) {
    return { safe: false, normalizedRel: '', reason: 'Ruta vacía no permitida.' };
  }
  if (raw.includes('\0')) {
    return { safe: false, normalizedRel: raw, reason: 'Carácter nulo detectado en ruta.' };
  }

  // Explicitly block absolute outside-root or '..' traversal before normalization
  const cleanRoot = fs.existsSync(canonicalProjectRoot)
    ? fs.realpathSync(canonicalProjectRoot)
    : path.resolve(canonicalProjectRoot);

  const absTarget = path.isAbsolute(raw)
    ? path.resolve(raw)
    : path.resolve(cleanRoot, raw);

  if (!isPathInsideRoot(absTarget, cleanRoot)) {
    return {
      safe: false,
      normalizedRel: raw,
      absPath: absTarget,
      reason: `Ruta fuera del proyecto autorizado (${cleanRoot}): ${raw}`,
    };
  }

  // Reject symlink escape if parent or file itself is a symlink leaving root
  try {
    if (fs.existsSync(absTarget)) {
      const lstat = fs.lstatSync(absTarget);
      if (lstat.isSymbolicLink()) {
        const real = fs.realpathSync(absTarget);
        if (!isPathInsideRoot(real, cleanRoot)) {
          return {
            safe: false,
            normalizedRel: raw,
            absPath: absTarget,
            reason: `Symlink apunta fuera de la raíz autorizada: ${raw}`,
          };
        }
      }
    }
  } catch {
    // ignore stat race
  }

  const rel = normalizeRelPath(path.relative(cleanRoot, absTarget));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { safe: false, normalizedRel: raw, reason: `Intento de path traversal bloqueado: ${raw}` };
  }

  const protectedCheck = checkProtectedRepairPath(rel, cleanRoot);
  if (protectedCheck.blocked) {
    return {
      safe: false,
      normalizedRel: rel,
      absPath: absTarget,
      reason: protectedCheck.reason || `Ruta protegida bloqueada: ${rel}`,
    };
  }

  if (!allowTestEdits && isTestFilePath(rel)) {
    return {
      safe: false,
      normalizedRel: rel,
      absPath: absTarget,
      reason: `Edición o eliminación de archivo de pruebas bloqueada sin autorización explícita: ${rel}`,
    };
  }

  return { safe: true, normalizedRel: rel, absPath: absTarget };
}

// ---------------------------------------------------------------------------
// 3. 14-Category Classifier & Structured Evidence-Based Diagnosis
// ---------------------------------------------------------------------------

const CATEGORY_BASE_PRIORITY: Record<ProgressiveErrorCategory, number> = {
  configuration: 96,
  syntax: 94,
  compilation: 90,
  dependencies: 86,
  imports: 82,
  typescript: 78,
  routes: 74,
  api: 72,
  components: 68,
  state: 65,
  persistence: 62,
  runtime: 58,
  integration: 54,
  tests: 48,
};

const CATEGORY_DEFAULT_STRATEGY: Record<ProgressiveErrorCategory, RepairStrategyId> = {
  syntax: 'surgical_patch',
  typescript: 'type_contract_alignment',
  compilation: 'surgical_patch',
  runtime: 'runtime_guard_repair',
  dependencies: 'dependency_manifest_repair',
  integration: 'import_export_resolution',
  api: 'type_contract_alignment',
  routes: 'route_context_repair',
  imports: 'import_export_resolution',
  components: 'component_state_repair',
  state: 'component_state_repair',
  persistence: 'persistence_schema_repair',
  tests: 'test_alignment_repair',
  configuration: 'config_repair',
};

const SEVERITY_BONUS: Record<DiagnosisSeverity, number> = {
  critical: 30,
  high: 20,
  medium: 10,
  low: 0,
};

export function classifyErrorCategory(message: string, fileHint?: string): ProgressiveErrorCategory {
  const msg = String(message || '');
  const lower = msg.toLowerCase();
  const fileLower = normalizeRelPath(fileHint || '').toLowerCase();

  if (
    /undeclared_dependency|wrong_dependency_section|paquetes no declarados|missing.*package|cannot find package|err_module_not_found.*node_modules|no está declarad[oa] en package\.json|no está declared en package\.json/i.test(
      lower
    )
  ) {
    return 'dependencies';
  }
  if (
    /invalid_package_json|tsconfig\.json|vite\.config|eslint\.config|\[live studio html\]|script local no encontrado|hoja de estilo.*no encontrad|module_system_mismatch|malformed json|unexpected end of json/i.test(
      lower
    ) ||
    (fileLower === 'package.json' && /\b(?:invalid|malformed|syntax|script|type|module|config)\b/i.test(lower)) ||
    fileLower.endsWith('tsconfig.json')
  ) {
    return 'configuration';
  }
  if (
    /syntaxerror|unexpected token|unterminated|unbalanced|expected ['"`)\]}]|parsing error|\[análisis estático\].*(?:llave|paréntesis|sintaxis)/i.test(
      lower
    )
  ) {
    return 'syntax';
  }
  if (
    /missing_export|no matching export|does not provide an export named|esm_default_import|\[import cruzado\]|cannot find module ['"]\.|failed to resolve import|unresolved import|has no exported member/i.test(
      lower
    )
  ) {
    return 'imports';
  }
  if (
    /\[typescript|\[typecheck|\bts\d{4}\b|property .* does not exist on type|type .* is not assignable to type|cannot find name\b|argument of type .* is not assignable/i.test(
      lower
    )
  ) {
    return 'typescript';
  }
  if (
    /\[live studio esbuild\]|\[build exit=|\[completitud\]|vite build|esbuild|transform failed|rollup|truncamiento|incompleto/i.test(
      lower
    )
  ) {
    return 'compilation';
  }
  if (
    /react_router_context|duplicate_router|usenavigate|uselocation|useparams|useroutes|<browserrouter>|<routerprovider>|express.*route|404 not found.*route|route mismatch/i.test(
      lower
    )
  ) {
    return 'routes';
  }
  if (
    /\[http tests\]|status 4\d\d|status 5\d\d|fetch.*failed|api.*contract|endpoint.*error|request handler|json response invalid/i.test(
      lower
    )
  ) {
    return 'api';
  }
  if (
    /\[webgl\/three\.js\]|react_context|invalid hook call|hooks can only be called|jsx|component.*render|three\.js|webgl/i.test(
      lower
    )
  ) {
    return 'components';
  }
  if (
    /usestate|usereducer|store.*state|redux|zustand|stale state|cannot update a component|state.*corrupt|context\.provider/i.test(
      lower
    )
  ) {
    return 'state';
  }
  if (
    /localstorage|indexeddb|sqlite|firestore|persistence|ebusy|enoent.*persist|storage quota|corrupted.*store|serialization/i.test(
      lower
    )
  ) {
    return 'persistence';
  }
  if (
    /\[tests exit=|vitest|assert\.|assertionerror|expected .* to (be|equal)|test suite failed|failing test/i.test(
      lower
    ) ||
    isTestFilePath(fileLower)
  ) {
    return 'tests';
  }
  if (
    /\[integración|\[módulos funcionales\]|architecture_conflict|duplicate_file_conflict|contract mismatch/i.test(
      lower
    )
  ) {
    return 'integration';
  }
  if (
    /typeerror:|referenceerror:|rangeerror:|uncaught|runtime|is not a function|cannot read propert|null is not an object|undefined is not/i.test(
      lower
    )
  ) {
    return 'runtime';
  }
  return 'runtime';
}

function extractLocationAndFile(
  line: string,
  fallbackFiles: string[]
): { file: string; line?: number; column?: number; symbol?: string } {
  const clean = redactSecrets(String(line || ''));
  // Match tsc-like path(line,col) or path:line:col or relative path token
  const tscMatch = clean.match(
    /([A-Za-z0-9_./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|html|css))\((\d+),(\d+)\)/
  );
  if (tscMatch) {
    return {
      file: normalizeRelPath(tscMatch[1]),
      line: Number(tscMatch[2]),
      column: Number(tscMatch[3]),
    };
  }
  const colonMatch = clean.match(
    /([A-Za-z0-9_./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|html|css)):(\d+)(?::(\d+))?/
  );
  if (colonMatch) {
    return {
      file: normalizeRelPath(colonMatch[1]),
      line: Number(colonMatch[2]),
      column: colonMatch[3] ? Number(colonMatch[3]) : undefined,
    };
  }
  const fileToken = clean.match(
    /((?:src|server|app|pages|components|routes|hooks|lib|utils|tests|public)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+|package\.json|tsconfig\.json|index\.html)/
  );
  if (fileToken?.[1]) {
    return { file: normalizeRelPath(fileToken[1]) };
  }
  return {
    file: normalizeRelPath(fallbackFiles[0] || 'unknown'),
  };
}

export function buildStructuredDiagnoses(input: {
  projectId: string;
  projectPath: string;
  runId: string;
  executionId: string;
  errorLines: string[];
  failingFiles: string[];
  dependencyMap?: Record<string, string[]>;
  workspaceFiles?: string[];
}): StructuredRepairDiagnosis[] {
  const diagnoses: StructuredRepairDiagnosis[] = [];
  const seenSignatures = new Set<string>();

  const rawLines = input.errorLines
    .flatMap((block) => String(block || '').split('\n'))
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('[Reparación automática') && !l.startsWith('[Rollback de reparación'));

  for (const rawLine of rawLines) {
    const cleanMsg = redactSecrets(rawLine);
    const loc = extractLocationAndFile(cleanMsg, input.failingFiles);
    const category = classifyErrorCategory(cleanMsg, loc.file);

    let severity: DiagnosisSeverity = 'medium';
    if (
      category === 'configuration' ||
      category === 'syntax' ||
      category === 'compilation' ||
      /critical|fatal|package\.json inválido|duplicate_file_conflict/i.test(cleanMsg)
    ) {
      severity = 'critical';
    } else if (
      category === 'dependencies' ||
      category === 'imports' ||
      category === 'typescript' ||
      category === 'routes' ||
      category === 'api' ||
      category === 'runtime'
    ) {
      severity = 'high';
    } else if (category === 'tests') {
      severity = 'medium';
    }

    // Determine confirmed vs probable cause strictly based on concrete evidence
    const evidence: string[] = [];
    let causeStatus: 'probable' | 'confirmed' = 'probable';
    let probableCause = `Posible defecto en categoría "${category}" reportado en validación.`;
    let confirmedCause: string | undefined;

    const absFile =
      loc.file !== 'unknown' && input.projectPath
        ? path.resolve(input.projectPath, loc.file)
        : undefined;
    const fileExistsOnDisk = Boolean(
      absFile && isPathInsideRoot(absFile, input.projectPath) && fs.existsSync(absFile)
    );

    if (loc.file !== 'unknown' && fileExistsOnDisk) {
      evidence.push(`Archivo existente en disco: ${loc.file}`);
    }
    if (typeof loc.line === 'number') {
      evidence.push(`Ubicación exacta reportada: línea ${loc.line}${loc.column ? `:${loc.column}` : ''}`);
    }
    const tsCodeMatch = cleanMsg.match(/\bTS(\d{4})\b/);
    if (tsCodeMatch) {
      evidence.push(`Código compilador TypeScript TS${tsCodeMatch[1]}`);
    }
    if (/\[Live Studio esbuild\]|\[TypeScript|\[Tests exit=|SyntaxError:|ReferenceError:|TypeError:/i.test(cleanMsg)) {
      evidence.push(`Salida directa de herramienta de validación/runtime`);
    }

    // Cause is ONLY confirmed when backed by exact file presence + line or concrete compiler/tool trace
    const hasCompilerOrRuntimeProof =
      Boolean(tsCodeMatch) ||
      (fileExistsOnDisk && typeof loc.line === 'number') ||
      (fileExistsOnDisk &&
        /UNDECLARED_DEPENDENCY|INVALID_PACKAGE_JSON|MISSING_EXPORT|DUPLICATE_FILE_CONFLICT|SyntaxError|esbuild/i.test(
          cleanMsg
        ));

    if (category === 'typescript') {
      probableCause = 'Desajuste de tipos, propiedades o firma de contrato en TypeScript.';
      if (hasCompilerOrRuntimeProof) {
        causeStatus = 'confirmed';
        confirmedCause = `Error de compilación TypeScript confirmado en ${loc.file}${loc.line ? `:${loc.line}` : ''}: ${cleanMsg.slice(0, 180)}`;
      }
    } else if (category === 'syntax') {
      probableCause = 'Token inesperado, delimitador sin cerrar o sintaxis inválida en el código fuente.';
      if (hasCompilerOrRuntimeProof) {
        causeStatus = 'confirmed';
        confirmedCause = `Error de sintaxis confirmado en ${loc.file}${loc.line ? `:${loc.line}` : ''}.`;
      }
    } else if (category === 'imports') {
      probableCause = 'Import relativo roto, símbolo exportado ausente o incompatibilidad ESM/default export.';
      if (hasCompilerOrRuntimeProof) {
        causeStatus = 'confirmed';
        confirmedCause = `Resolución de import/export fallida en ${loc.file}.`;
      }
    } else if (category === 'dependencies') {
      probableCause = 'Dependencia no declarada o ubicada en sección incorrecta de package.json.';
      if (hasCompilerOrRuntimeProof) {
        causeStatus = 'confirmed';
        confirmedCause = `Manifiesto package.json con dependencia faltante o inválida.`;
      }
    } else if (category === 'configuration') {
      probableCause = 'Archivo de configuración (package.json, tsconfig, HTML o bundler) malformado o inconsistente.';
      if (hasCompilerOrRuntimeProof) {
        causeStatus = 'confirmed';
        confirmedCause = `Configuración inválida verificada en ${loc.file}.`;
      }
    } else if (category === 'compilation') {
      probableCause = 'Fallo de empaquetado/compilación o archivo incompleto detectado durante build.';
      if (hasCompilerOrRuntimeProof) {
        causeStatus = 'confirmed';
        confirmedCause = `Fallo de compilación/bundle confirmado en ${loc.file}.`;
      }
    } else if (category === 'routes') {
      probableCause = 'Router duplicado, consumidor de hooks de ruta fuera de contexto o ruta HTTP inexistente.';
    } else if (category === 'api') {
      probableCause = 'Desajuste en endpoint HTTP, código de estado o payload de respuesta.';
    } else if (category === 'components') {
      probableCause = 'Error de montaje/contexto en componente React o ciclo WebGL/Three.js.';
    } else if (category === 'state') {
      probableCause = 'Inconsistencia en manejo de estado React/store o actualización fuera de ciclo.';
    } else if (category === 'persistence') {
      probableCause = 'Error de lectura/escritura o esquema inválido en almacenamiento persistente.';
    } else if (category === 'tests') {
      probableCause = 'Fallo en aserción o expectativa de prueba automatizada.';
    } else if (category === 'integration') {
      probableCause = 'Incompatibilidad entre módulos integrados o conflicto estructural entre archivos.';
    } else {
      probableCause = 'Excepción en tiempo de ejecución por referencia nula, símbolo no definido o contrato roto.';
    }

    const normSignature = sha256Text(
      `${category}::${loc.file}::${cleanMsg.replace(/\bline \d+\b|\(\d+,\d+\)|:\d+:\d+/g, '').slice(0, 220)}`
    ).slice(0, 16);

    if (seenSignatures.has(normSignature)) continue;
    seenSignatures.add(normSignature);

    const priorityScore = CATEGORY_BASE_PRIORITY[category] + SEVERITY_BONUS[severity];
    const mentionedPaths = Array.from(
      cleanMsg.matchAll(/((?:src|server|app|pages|components|routes|hooks|lib|utils|tests)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/g)
    )
      .map((m) => normalizeRelPath(m[1]))
      .filter((f) => f !== loc.file);
    const affectedDependencies = Array.from(
      new Set([
        ...(input.dependencyMap?.[loc.file] || []).map(normalizeRelPath),
        ...mentionedPaths,
      ])
    ).filter((f) => f !== loc.file);

    diagnoses.push({
      problemId: `diag-${normSignature}`,
      signature: normSignature,
      category,
      projectId: input.projectId,
      projectPath: input.projectPath,
      runId: input.runId,
      executionId: input.executionId,
      affectedFile: loc.file,
      approxLocation: loc.line ? { line: loc.line, column: loc.column, symbol: loc.symbol } : undefined,
      originalMessage: cleanMsg.slice(0, 500),
      probableCause,
      confirmedCause,
      causeStatus,
      evidence: evidence.length > 0 ? evidence : [`Mensaje de validación: ${cleanMsg.slice(0, 160)}`],
      severity,
      priorityScore,
      affectedDependencies,
      repairStrategy: CATEGORY_DEFAULT_STRATEGY[category],
    });
  }

  // Also synthesize a fallback diagnosis if failingFiles exist without parsed errorLines
  if (diagnoses.length === 0 && input.failingFiles.length > 0) {
    const file = normalizeRelPath(input.failingFiles[0]);
    const sig = sha256Text(`compilation::${file}::unspecified`).slice(0, 16);
    diagnoses.push({
      problemId: `diag-${sig}`,
      signature: sig,
      category: 'compilation',
      projectId: input.projectId,
      projectPath: input.projectPath,
      runId: input.runId,
      executionId: input.executionId,
      affectedFile: file,
      originalMessage: `Validación fallida reportada para ${file}`,
      probableCause: 'Posible incompatibilidad estructural o error pendiente en el archivo afectado.',
      causeStatus: 'probable',
      evidence: [`Archivo marcado como failingFile: ${file}`],
      severity: 'high',
      priorityScore: CATEGORY_BASE_PRIORITY.compilation + SEVERITY_BONUS.high,
      affectedDependencies: (input.dependencyMap?.[file] || []).map(normalizeRelPath).filter((f) => f !== file),
      repairStrategy: 'surgical_patch',
    });
  }

  return diagnoses.sort((a, b) => b.priorityScore - a.priorityScore);
}

// ---------------------------------------------------------------------------
// 4. Specialist Agent & Skill Routing for Repairs
// ---------------------------------------------------------------------------

const CATEGORY_PREFERRED_AGENTS: Record<ProgressiveErrorCategory, string[]> = {
  syntax: ['agent-build-fixer', 'agent-developer', 'agent-frontend-dev', 'agent-backend-dev'],
  typescript: ['agent-build-fixer', 'agent-frontend-dev', 'agent-backend-dev', 'agent-developer'],
  compilation: ['agent-build-fixer', 'agent-frontend-dev', 'agent-backend-dev', 'agent-devops-eng'],
  dependencies: ['agent-build-fixer', 'agent-devops-eng', 'agent-release-manager', 'agent-backend-dev'],
  configuration: ['agent-devops-eng', 'agent-build-fixer', 'agent-release-manager', 'agent-backend-dev'],
  imports: ['agent-refactoring-specialist', 'agent-build-fixer', 'agent-frontend-dev', 'agent-backend-dev'],
  routes: ['agent-frontend-dev', 'agent-api-dev', 'agent-backend-dev', 'agent-build-fixer'],
  api: ['agent-api-dev', 'agent-backend-dev', 'agent-integration-specialist', 'agent-developer'],
  components: ['agent-frontend-dev', 'agent-designer', 'agent-mobile-dev', 'agent-build-fixer'],
  state: ['agent-frontend-dev', 'agent-developer', 'agent-refactoring-specialist', 'agent-build-fixer'],
  persistence: ['agent-database-eng', 'agent-backend-dev', 'agent-data-engineer', 'agent-developer'],
  runtime: ['agent-sre-reliability', 'agent-build-fixer', 'agent-backend-dev', 'agent-frontend-dev'],
  integration: ['agent-integration-specialist', 'agent-backend-dev', 'agent-refactoring-specialist', 'agent-build-fixer'],
  tests: ['agent-build-fixer', 'agent-sre-reliability', 'agent-developer', 'agent-backend-dev'],
};

const CATEGORY_PREFERRED_SKILLS: Record<ProgressiveErrorCategory, string[]> = {
  syntax: ['skill-build-fix-surgical', 'skill-incremental-anti-truncation'],
  typescript: ['skill-ts-strict-engineering', 'skill-build-fix-surgical'],
  compilation: ['skill-build-fix-surgical', 'skill-live-studio-diagnostics'],
  dependencies: ['skill-build-fix-surgical', 'skill-release-readiness'],
  configuration: ['skill-release-readiness', 'skill-build-fix-surgical'],
  imports: ['skill-architecture-modular', 'skill-build-fix-surgical'],
  routes: ['skill-react-tailwind-ui', 'skill-express-api-hardening'],
  api: ['skill-express-api-hardening', 'skill-api-integration-oauth'],
  components: ['skill-react-tailwind-ui', 'skill-threejs-webgl-3d'],
  state: ['skill-react-tailwind-ui', 'skill-build-fix-surgical'],
  persistence: ['skill-sql-safe-migrations', 'skill-data-pipeline-integrity'],
  runtime: ['skill-resilience-recovery', 'skill-build-fix-surgical'],
  integration: ['skill-api-integration-oauth', 'skill-architecture-modular'],
  tests: ['skill-tdd-red-green-refactor', 'skill-build-fix-surgical'],
};

const ALTERNATIVE_STRATEGIES: Record<RepairStrategyId, RepairStrategyId[]> = {
  surgical_patch: ['type_contract_alignment', 'import_export_resolution'],
  type_contract_alignment: ['surgical_patch', 'import_export_resolution'],
  import_export_resolution: ['type_contract_alignment', 'dependency_manifest_repair', 'surgical_patch'],
  dependency_manifest_repair: ['config_repair', 'import_export_resolution'],
  route_context_repair: ['component_state_repair', 'surgical_patch'],
  component_state_repair: ['route_context_repair', 'type_contract_alignment'],
  persistence_schema_repair: ['runtime_guard_repair', 'surgical_patch'],
  runtime_guard_repair: ['type_contract_alignment', 'surgical_patch'],
  config_repair: ['dependency_manifest_repair', 'surgical_patch'],
  test_alignment_repair: ['runtime_guard_repair', 'type_contract_alignment'],
};

export function selectRepairAgentAndSkills(input: {
  diagnosis: StructuredRepairDiagnosis;
  allAgents: AgentProfile[];
  excludedAgentIds?: Set<string>;
  ownerUid: string;
  projectId?: string;
  canonicalProjectRoot?: string;
  sessionId?: string;
  runId: string;
  budgetManager?: AgentBudgetManager;
  skillRegistry?: SkillRegistry;
  skillEngine?: SkillExecutionEngine;
}): AgentSkillSelectionResult {
  const rejectedAgents: Array<{ agentId: string; reason: string }> = [];
  const rejectedSkills: Array<{ skillId: string; reason: string }> = [];
  const excluded = input.excludedAgentIds || new Set<string>();

  const preferredOrder = CATEGORY_PREFERRED_AGENTS[input.diagnosis.category] || ['agent-build-fixer'];

  const scoredCandidates: Array<{
    agent: AgentProfile;
    routeBinding: AgentRouteBinding;
    score: number;
    reason: string;
  }> = [];

  for (const agent of input.allAgents) {
    if (!agent.enabled) {
      rejectedAgents.push({ agentId: agent.id, reason: 'Agente deshabilitado en el catálogo.' });
      continue;
    }
    if (excluded.has(agent.id)) {
      rejectedAgents.push({
        agentId: agent.id,
        reason: 'Excluido en replanificación tras fallo/rollback previo en esta firma de diagnóstico.',
      });
      continue;
    }

    const perm = validateAgentActionPermission(agent, 'write_workspace');
    if (!agent.canWriteFiles || !perm.allowed) {
      rejectedAgents.push({
        agentId: agent.id,
        reason: perm.reason || `Rol "${agent.role}" de solo lectura no autorizado para editar archivos en disco.`,
      });
      continue;
    }

    if (input.budgetManager) {
      const budgetCheck = input.budgetManager.inspectPreFlightAllowance({
        identity: {
          ownerUid: input.ownerUid,
          projectId: input.projectId,
          canonicalProjectRoot: input.canonicalProjectRoot,
          sessionId: input.sessionId,
          runId: input.runId,
          executionId: input.runId,
          agentId: agent.id,
          agentName: agent.name,
        },
        estimatedTokens: 0,
        estimatedCalls: 1,
      });
      if (!budgetCheck.allowed) {
        rejectedAgents.push({
          agentId: agent.id,
          reason: budgetCheck.reason || 'Presupuesto M-004 agotado para este agente.',
        });
        continue;
      }
    }

    const { route, source } = resolveRouteForAgent(agent);
    let score = 10;
    const prefIdx = preferredOrder.indexOf(agent.id);
    if (prefIdx >= 0) {
      score += 100 - prefIdx * 15;
    }

    const fileLower = input.diagnosis.affectedFile.toLowerCase();
    if (
      /\.(tsx|jsx|css|scss|html)$/i.test(fileLower) &&
      (agent.id === 'agent-frontend-dev' || agent.id === 'agent-designer')
    ) {
      score += 20;
    } else if (
      /(server|api|routes|controller|db|sql)/i.test(fileLower) &&
      (agent.id === 'agent-backend-dev' || agent.id === 'agent-api-dev' || agent.id === 'agent-database-eng')
    ) {
      score += 20;
    }

    if (agent.id === 'agent-build-fixer') {
      score += 15;
    }

    const routeBinding: AgentRouteBinding = {
      agentId: agent.id,
      agentName: agent.name,
      role: agent.role,
      specializedRole: agent.specializedRole,
      domain: agent.domain,
      routeToolId: route.toolId,
      routeFocus: route.focus,
      routeTier: route.tier,
      routeSource: source,
      toolReady: true,
      toolReadinessState: 'READY',
      budgetAllowed: true,
      assignedSkillIds: [],
    };

    scoredCandidates.push({
      agent,
      routeBinding,
      score,
      reason: `Especialista compatible para "${input.diagnosis.category}" (${route.focus}, permiso escritura verificado)`,
    });
  }

  scoredCandidates.sort((a, b) => b.score - a.score);
  const chosen = scoredCandidates[0];
  if (!chosen) {
    return {
      ok: false,
      selectedSkillIds: [],
      rejectedAgents,
      rejectedSkills,
      selectionReason: `Ningún agente habilitado con capacidad de escritura y presupuesto disponible para "${input.diagnosis.category}".`,
    };
  }

  // Select compatible Skills from catalog (preserving existing 25 Skills registry)
  const preferredSkills = CATEGORY_PREFERRED_SKILLS[input.diagnosis.category] || ['skill-build-fix-surgical'];
  const allSkills = input.skillRegistry ? input.skillRegistry.list() : [];
  const selectedSkillIds: string[] = [];

  for (const skId of preferredSkills) {
    const found = allSkills.find((s) => s.id === skId);
    if (allSkills.length > 0 && !found) {
      rejectedSkills.push({ skillId: skId, reason: 'Skill no registrada en catálogo activo.' });
      continue;
    }
    if (found && found.status === 'deprecated') {
      rejectedSkills.push({ skillId: skId, reason: 'Skill marcada como deprecated.' });
      continue;
    }
    selectedSkillIds.push(skId);
  }

  // Record explicitly why unrelated skills (like threejs on backend persistence error) aren't forced
  if (input.diagnosis.category !== 'components' && allSkills.some((s) => s.id === 'skill-threejs-webgl-3d')) {
    rejectedSkills.push({
      skillId: 'skill-threejs-webgl-3d',
      reason: `Skill especializada en WebGL/Three.js no compatible con categoría "${input.diagnosis.category}".`,
    });
  }

  chosen.routeBinding.assignedSkillIds = selectedSkillIds;

  return {
    ok: true,
    agent: chosen.agent,
    routeBinding: chosen.routeBinding,
    selectedSkillIds,
    rejectedAgents,
    rejectedSkills,
    selectionReason: chosen.reason,
  };
}

// ---------------------------------------------------------------------------
// 5. Verifiable Checkpoint Manager (SHA-256, Isolation, Concurrent Edit Guard)
// ---------------------------------------------------------------------------

export class ProgressiveCheckpointManager {
  private readonly checkpoints = new Map<string, ProgressiveCheckpointRecord>();
  private readonly storeDir?: string;

  constructor(dataRoot?: string) {
    if (dataRoot && dataRoot.trim()) {
      this.storeDir = path.join(dataRoot, 'repair-checkpoints');
      try {
        fs.mkdirSync(this.storeDir, { recursive: true });
      } catch {
        this.storeDir = undefined;
      }
    }
  }

  private persistCheckpoint(cp: ProgressiveCheckpointRecord): void {
    if (!this.storeDir) return;
    try {
      const target = path.join(this.storeDir, `${cp.checkpointId}.json`);
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(cp, null, 2), 'utf-8');
      fs.renameSync(tmp, target);
    } catch {
      // keep in-memory copy
    }
  }

  private loadCheckpointFromDisk(checkpointId: string): ProgressiveCheckpointRecord | null {
    if (!this.storeDir) return null;
    try {
      const target = path.join(this.storeDir, `${checkpointId}.json`);
      if (!fs.existsSync(target)) return null;
      return JSON.parse(fs.readFileSync(target, 'utf-8')) as ProgressiveCheckpointRecord;
    } catch {
      return null;
    }
  }

  /**
   * Captures hashes & assertions of all existing test files in the workspace
   * so test tampering (deletion or assertion stripping) can be detected deterministically.
   */
  captureTestBaseline(projectRoot: string): {
    testFilesCount: number;
    testBaselineHashes: Record<string, string>;
    assertionsCount: number;
  } {
    const testBaselineHashes: Record<string, string> = {};
    let assertionsCount = 0;
    const cleanRoot = fs.existsSync(projectRoot) ? fs.realpathSync(projectRoot) : path.resolve(projectRoot);
    const skip = new Set(['node_modules', '.git', 'dist', '.minato-audit-baseline', '.minato-worktrees']);

    const walk = (dir: string, depth: number) => {
      if (depth > 6 || !fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skip.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          const rel = normalizeRelPath(path.relative(cleanRoot, full));
          if (isTestFilePath(rel)) {
            try {
              const content = fs.readFileSync(full, 'utf-8');
              testBaselineHashes[rel] = sha256Text(content);
              assertionsCount += countTestAssertions(content);
            } catch {
              // ignore unreadable test file
            }
          }
        }
      }
    };

    walk(cleanRoot, 0);
    return {
      testFilesCount: Object.keys(testBaselineHashes).length,
      testBaselineHashes,
      assertionsCount,
    };
  }

  createCheckpoint(input: {
    ownerUid: string;
    projectId: string;
    canonicalProjectRoot: string;
    sessionId?: string;
    runId: string;
    executionId: string;
    cycleNumber: number;
    diagnosisIds: string[];
    targetFiles: string[];
    allowTestEdits?: boolean;
  }): ProgressiveCheckpointRecord {
    const ownerUid = input.ownerUid?.trim() || 'local';
    const cleanRoot = fs.existsSync(input.canonicalProjectRoot)
      ? fs.realpathSync(input.canonicalProjectRoot)
      : path.resolve(input.canonicalProjectRoot);

    const files: CheckpointFileEntry[] = [];
    const seen = new Set<string>();

    for (const rawFile of input.targetFiles) {
      const check = validateSafeProjectWritePath(
        rawFile,
        cleanRoot,
        Boolean(input.allowTestEdits || isTestFilePath(rawFile))
      );
      // Skip invalid/outside paths rather than crashing; write guard blocks writes separately
      if (!check.safe || !check.absPath || seen.has(check.normalizedRel)) continue;
      seen.add(check.normalizedRel);

      if (fs.existsSync(check.absPath)) {
        const st = fs.statSync(check.absPath);
        const content = fs.readFileSync(check.absPath, 'utf-8');
        files.push({
          relPath: check.normalizedRel,
          existed: true,
          content,
          sha256: sha256Text(content),
          mtimeMs: st.mtimeMs,
          size: Buffer.byteLength(content, 'utf-8'),
        });
      } else {
        files.push({
          relPath: check.normalizedRel,
          existed: false,
          content: '',
          sha256: null,
          mtimeMs: null,
          size: 0,
        });
      }
    }

    const testBaseline = this.captureTestBaseline(cleanRoot);
    const manifestSha256 = sha256Text(
      JSON.stringify({
        ownerUid,
        projectId: input.projectId,
        canonicalProjectRoot: cleanRoot,
        runId: input.runId,
        cycleNumber: input.cycleNumber,
        files: files.map((f) => ({ relPath: f.relPath, existed: f.existed, sha256: f.sha256, size: f.size })),
        testBaselineHashes: testBaseline.testBaselineHashes,
      })
    );

    const cp: ProgressiveCheckpointRecord = {
      checkpointId: `cp-${crypto.randomUUID().slice(0, 10)}`,
      ownerUid,
      projectId: input.projectId,
      canonicalProjectRoot: cleanRoot,
      sessionId: input.sessionId,
      runId: input.runId,
      executionId: input.executionId,
      cycleNumber: input.cycleNumber,
      createdAt: new Date().toISOString(),
      diagnosisIds: [...input.diagnosisIds],
      files,
      testBaselineHashes: testBaseline.testBaselineHashes,
      manifestSha256,
      recoverable: true,
      recoverabilityReason: 'Verificación inicial pendiente.',
      status: 'active',
    };

    const verification = this.verifyCheckpointRecordRecoverability(cp);
    cp.recoverable = verification.recoverable;
    cp.recoverabilityReason = verification.reason;
    if (!verification.recoverable) {
      cp.status = 'unrecoverable';
    }

    this.checkpoints.set(cp.checkpointId, cp);
    this.persistCheckpoint(cp);
    return cp;
  }

  getCheckpoint(checkpointId: string, ownerUid: string): ProgressiveCheckpointRecord | null {
    const cleanOwner = ownerUid?.trim() || 'local';
    const found = this.checkpoints.get(checkpointId) || this.loadCheckpointFromDisk(checkpointId);
    if (!found) return null;
    if (found.ownerUid !== cleanOwner) {
      return null; // Fail-closed M-001 cross-user isolation
    }
    this.checkpoints.set(found.checkpointId, found);
    return found;
  }

  listCheckpointsForRun(runId: string, ownerUid: string): ProgressiveCheckpointRecord[] {
    const cleanOwner = ownerUid?.trim() || 'local';
    return Array.from(this.checkpoints.values()).filter(
      (cp) => cp.ownerUid === cleanOwner && cp.runId === runId
    );
  }

  /**
   * Ensures a checkpoint can genuinely recover the captured files BEFORE applying a repair.
   */
  verifyCheckpointRecoverability(
    checkpointId: string,
    ownerUid: string
  ): { recoverable: boolean; reason: string; checkpoint?: ProgressiveCheckpointRecord } {
    const cp = this.getCheckpoint(checkpointId, ownerUid);
    if (!cp) {
      return {
        recoverable: false,
        reason: 'Checkpoint inaccesible o denegado por aislamiento de propietario (M-001).',
      };
    }
    if (this.storeDir) {
      const diskPath = path.join(this.storeDir, `${checkpointId}.json`);
      if (fs.existsSync(diskPath)) {
        const fromDisk = this.loadCheckpointFromDisk(checkpointId);
        if (!fromDisk) {
          cp.recoverable = false;
          cp.status = 'unrecoverable';
          cp.recoverabilityReason = 'El archivo de checkpoint en disco está corrupto o es ilegible.';
          return { recoverable: false, reason: cp.recoverabilityReason, checkpoint: cp };
        }
        const diskCheck = this.verifyCheckpointRecordRecoverability(fromDisk);
        if (!diskCheck.recoverable) {
          cp.recoverable = false;
          cp.status = 'unrecoverable';
          cp.recoverabilityReason = diskCheck.reason;
          return { recoverable: false, reason: diskCheck.reason, checkpoint: cp };
        }
      }
    }
    const res = this.verifyCheckpointRecordRecoverability(cp);
    cp.recoverable = res.recoverable;
    cp.recoverabilityReason = res.reason;
    if (!res.recoverable) cp.status = 'unrecoverable';
    this.persistCheckpoint(cp);
    return { ...res, checkpoint: cp };
  }

  private verifyCheckpointRecordRecoverability(cp: ProgressiveCheckpointRecord): {
    recoverable: boolean;
    reason: string;
  } {
    if (!cp.canonicalProjectRoot || !fs.existsSync(cp.canonicalProjectRoot)) {
      return { recoverable: false, reason: 'La raíz del proyecto asociada al checkpoint no existe.' };
    }
    const recomputedManifest = sha256Text(
      JSON.stringify({
        ownerUid: cp.ownerUid,
        projectId: cp.projectId,
        canonicalProjectRoot: cp.canonicalProjectRoot,
        runId: cp.runId,
        cycleNumber: cp.cycleNumber,
        files: cp.files.map((f) => ({ relPath: f.relPath, existed: f.existed, sha256: f.sha256, size: f.size })),
        testBaselineHashes: cp.testBaselineHashes,
      })
    );
    if (recomputedManifest !== cp.manifestSha256) {
      return {
        recoverable: false,
        reason: 'Integridad del manifiesto del checkpoint comprometida (discrepancia SHA-256).',
      };
    }
    for (const file of cp.files) {
      const absTarget = path.resolve(cp.canonicalProjectRoot, file.relPath);
      if (!isPathInsideRoot(absTarget, cp.canonicalProjectRoot)) {
        return {
          recoverable: false,
          reason: `Archivo del checkpoint fuera del proyecto autorizado: ${file.relPath}`,
        };
      }
      if (file.existed) {
        if (typeof file.content !== 'string' || sha256Text(file.content) !== file.sha256) {
          return {
            recoverable: false,
            reason: `Contenido corrupto en checkpoint para "${file.relPath}" (SHA-256 no coincide).`,
          };
        }
      }
    }
    return {
      recoverable: true,
      reason: `Checkpoint íntegro y recuperable (${cp.files.length} archivo(s) verificados por SHA-256).`,
    };
  }

  /**
   * Registers newly touched files created/modified during a repair cycle into the active checkpoint
   * and records their expected post-repair SHA-256 hashes for concurrent-edit detection on rollback.
   */
  recordPostRepairFileStates(
    checkpointId: string,
    ownerUid: string,
    touchedFiles: string[]
  ): ProgressiveCheckpointRecord | null {
    const cp = this.getCheckpoint(checkpointId, ownerUid);
    if (!cp) return null;

    const expected: Record<string, string | null> = { ...(cp.postRepairExpectedHashes || {}) };
    for (const rawFile of touchedFiles) {
      const rel = normalizeRelPath(rawFile);
      if (!rel) continue;
      const abs = path.resolve(cp.canonicalProjectRoot, rel);
      if (!isPathInsideRoot(abs, cp.canonicalProjectRoot)) continue;

      if (!cp.files.some((f) => f.relPath === rel)) {
        // Newly created during repair (did not exist at checkpoint time)
        cp.files.push({
          relPath: rel,
          existed: false,
          content: '',
          sha256: null,
          mtimeMs: null,
          size: 0,
        });
      }

      if (fs.existsSync(abs)) {
        try {
          expected[rel] = sha256Text(fs.readFileSync(abs, 'utf-8'));
        } catch {
          expected[rel] = null;
        }
      } else {
        expected[rel] = null;
      }
    }

    // Recompute manifest SHA-256 after adding newly created tracked files
    cp.manifestSha256 = sha256Text(
      JSON.stringify({
        ownerUid: cp.ownerUid,
        projectId: cp.projectId,
        canonicalProjectRoot: cp.canonicalProjectRoot,
        runId: cp.runId,
        cycleNumber: cp.cycleNumber,
        files: cp.files.map((f) => ({ relPath: f.relPath, existed: f.existed, sha256: f.sha256, size: f.size })),
        testBaselineHashes: cp.testBaselineHashes,
      })
    );
    cp.postRepairExpectedHashes = expected;
    this.persistCheckpoint(cp);
    return cp;
  }

  /**
   * Detects whether an external process or the user modified any tracked file concurrently
   * compared to expected hashes (either pre-repair before write, or post-repair before rollback).
   */
  detectConcurrentModifications(
    checkpointId: string,
    ownerUid: string,
    phase: 'pre_write' | 'pre_rollback',
    targetFiles?: string[]
  ): {
    hasConflicts: boolean;
    conflicts: Array<{ relPath: string; expectedSha256: string | null; actualSha256: string | null }>;
  } {
    const cp = this.getCheckpoint(checkpointId, ownerUid);
    if (!cp) {
      return {
        hasConflicts: true,
        conflicts: [{ relPath: '*', expectedSha256: null, actualSha256: 'checkpoint_missing' }],
      };
    }

    const filterSet = targetFiles ? new Set(targetFiles.map(normalizeRelPath)) : null;
    const conflicts: Array<{ relPath: string; expectedSha256: string | null; actualSha256: string | null }> = [];

    for (const entry of cp.files) {
      if (filterSet && !filterSet.has(entry.relPath)) continue;
      const expectedSha =
        phase === 'pre_rollback' && cp.postRepairExpectedHashes && entry.relPath in cp.postRepairExpectedHashes
          ? cp.postRepairExpectedHashes[entry.relPath]
          : entry.existed
            ? entry.sha256
            : null;

      const abs = path.resolve(cp.canonicalProjectRoot, entry.relPath);
      if (!isPathInsideRoot(abs, cp.canonicalProjectRoot)) continue;

      let actualSha: string | null = null;
      if (fs.existsSync(abs)) {
        try {
          actualSha = sha256Text(fs.readFileSync(abs, 'utf-8'));
        } catch {
          actualSha = 'unreadable';
        }
      }

      if (actualSha !== expectedSha) {
        conflicts.push({
          relPath: entry.relPath,
          expectedSha256: expectedSha,
          actualSha256: actualSha,
        });
      }
    }

    return { hasConflicts: conflicts.length > 0, conflicts };
  }

  /**
   * Restores exclusively the files captured in this checkpoint using verified SHA-256 checks,
   * refusing to overwrite files modified concurrently outside the repair cycle.
   */
  rollbackCheckpoint(
    checkpointId: string,
    ownerUid: string,
    options?: {
      onlyFiles?: string[];
      forceIgnoreConcurrentCheck?: boolean;
    }
  ): {
    ok: boolean;
    haltedByConcurrentModification: boolean;
    conflicts: Array<{ relPath: string; expectedSha256: string | null; actualSha256: string | null }>;
    report?: RollbackVerificationReport;
    reason: string;
  } {
    const cp = this.getCheckpoint(checkpointId, ownerUid);
    if (!cp) {
      return {
        ok: false,
        haltedByConcurrentModification: false,
        conflicts: [],
        reason: 'Checkpoint no encontrado o acceso denegado (aislamiento M-001).',
      };
    }

    const integrity = this.verifyCheckpointRecordRecoverability(cp);
    if (!integrity.recoverable) {
      cp.status = 'unrecoverable';
      this.persistCheckpoint(cp);
      return {
        ok: false,
        haltedByConcurrentModification: false,
        conflicts: [],
        reason: integrity.reason,
      };
    }

    const targetSet = options?.onlyFiles
      ? new Set(options.onlyFiles.map(normalizeRelPath))
      : null;

    if (!options?.forceIgnoreConcurrentCheck) {
      const concurrent = this.detectConcurrentModifications(
        checkpointId,
        ownerUid,
        'pre_rollback',
        options?.onlyFiles
      );
      if (concurrent.hasConflicts) {
        cp.status = 'halted_conflict';
        this.persistCheckpoint(cp);
        return {
          ok: false,
          haltedByConcurrentModification: true,
          conflicts: concurrent.conflicts,
          reason: `Modificación concurrente detectada durante rollback en ${concurrent.conflicts.map((c) => c.relPath).join(', ')}. Restauración detenida para preservar cambios externos.`,
        };
      }
    }

    const snapshotsToRestore: RollbackSnapshotInput[] = cp.files
      .filter((f) => (!targetSet || targetSet.has(f.relPath)) && (!f.existed || f.sha256 !== cp.postRepairExpectedHashes?.[f.relPath]))
      .map((f) => ({
        relPath: f.relPath,
        existed: f.existed,
        originalContent: f.content,
      }));

    if (snapshotsToRestore.length === 0) {
      cp.status = 'rolled_back';
      const emptyReport: RollbackVerificationReport = {
        allVerified: true,
        totalFiles: 0,
        verifiedCount: 0,
        failedFiles: [],
        results: [],
      };
      cp.rollbackReport = emptyReport;
      this.persistCheckpoint(cp);
      return {
        ok: true,
        haltedByConcurrentModification: false,
        conflicts: [],
        report: emptyReport,
        reason: 'Sin cambios en disco que revertir.',
      };
    }

    const report = executeVerifiedRollback(snapshotsToRestore, {
      exists: (relPath) => {
        const abs = path.resolve(cp.canonicalProjectRoot, relPath);
        return isPathInsideRoot(abs, cp.canonicalProjectRoot) && fs.existsSync(abs);
      },
      readFile: (relPath) => {
        const abs = path.resolve(cp.canonicalProjectRoot, relPath);
        return fs.readFileSync(abs);
      },
      restoreFile: (relPath, content) => {
        const abs = path.resolve(cp.canonicalProjectRoot, relPath);
        if (!isPathInsideRoot(abs, cp.canonicalProjectRoot)) {
          throw new Error(`Rollback bloqueado fuera del proyecto: ${relPath}`);
        }
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf-8');
      },
      deleteFile: (relPath) => {
        const abs = path.resolve(cp.canonicalProjectRoot, relPath);
        if (!isPathInsideRoot(abs, cp.canonicalProjectRoot)) {
          throw new Error(`Eliminación de rollback bloqueada fuera del proyecto: ${relPath}`);
        }
        if (fs.existsSync(abs)) {
          fs.unlinkSync(abs);
        }
      },
    });

    cp.rollbackReport = report;
    cp.status = report.allVerified ? 'rolled_back' : 'unrecoverable';
    this.persistCheckpoint(cp);

    return {
      ok: report.allVerified,
      haltedByConcurrentModification: false,
      conflicts: [],
      report,
      reason: report.allVerified
        ? `Rollback completado y verificado por SHA-256 en ${report.verifiedCount} archivo(s).`
        : `Rollback incompleto en: ${report.failedFiles.join(', ')}.`,
    };
  }
}

// ---------------------------------------------------------------------------
// 6. Evidence-Based Comparison Engine
// ---------------------------------------------------------------------------

export function buildValidationSnapshot(input: {
  ok: boolean;
  diagnoses: StructuredRepairDiagnosis[];
  errorLines: string[];
  integrityOk?: boolean;
  pendingValidationCount?: number;
  criticalTaskStatus?: 'ok' | 'degraded' | 'failed';
  certificationOk?: boolean;
  certificationVerdict?: string;
  testFilesCount: number;
  testBaselineHashes: Record<string, string>;
  assertionsCount: number;
  fileIntegrityOk?: boolean;
  testsPassed?: boolean | null;
  typecheckPassed?: boolean | null;
  buildPassed?: boolean | null;
  esbuildOk?: boolean | null;
  functionalChecksPassed?: number;
  functionalChecksFailed?: number;
}): ValidationSnapshot {
  const tsErrorCount = input.diagnoses.filter((d) => d.category === 'typescript').length;
  const compileErrorCount = input.diagnoses.filter(
    (d) => d.category === 'compilation' || d.category === 'syntax'
  ).length + (input.buildPassed === false ? 1 : 0) + (input.esbuildOk === false ? 1 : 0);
  const failedTestCount =
    input.diagnoses.filter((d) => d.category === 'tests').length +
    (input.testsPassed === false && !input.diagnoses.some((d) => d.category === 'tests') ? 1 : 0);
  const runtimeErrorCount = input.diagnoses.filter(
    (d) => d.category === 'runtime' || d.category === 'routes' || d.category === 'api'
  ).length;

  const totalIssues = Math.max(input.diagnoses.length, input.ok ? 0 : Math.max(1, input.errorLines.length));

  return {
    capturedAt: new Date().toISOString(),
    ok: input.ok,
    tsErrorCount,
    compileErrorCount,
    failedTestCount,
    runtimeErrorCount,
    pendingValidationCount: input.pendingValidationCount ?? 0,
    totalIssues,
    integrityOk: input.integrityOk ?? true,
    criticalTaskStatus: input.criticalTaskStatus ?? (input.ok ? 'ok' : 'degraded'),
    certificationOk: input.certificationOk,
    certificationVerdict: input.certificationVerdict,
    errorSignatures: input.diagnoses.map((d) => d.signature),
    diagnoses: input.diagnoses,
    testFilesCount: input.testFilesCount,
    testBaselineHashes: { ...input.testBaselineHashes },
    assertionsCount: input.assertionsCount,
    fileIntegrityOk: input.fileIntegrityOk ?? true,
    functionalChecksPassed: input.functionalChecksPassed,
    functionalChecksFailed: input.functionalChecksFailed,
  };
}

export function compareValidationSnapshots(
  before: ValidationSnapshot,
  after: ValidationSnapshot,
  options?: { allowTestEdits?: boolean; targetDiagnosisSignature?: string }
): RepairComparisonResult {
  const reasons: string[] = [];
  const beforeSet = new Set(before.errorSignatures);
  const afterSet = new Set(after.errorSignatures);

  const resolvedSignatures = before.errorSignatures.filter((s) => !afterSet.has(s));
  const newlyIntroducedSignatures = after.errorSignatures.filter((s) => !beforeSet.has(s));
  const remainingSignatures = after.errorSignatures;

  const deltas = {
    tsErrors: after.tsErrorCount - before.tsErrorCount,
    compileErrors: after.compileErrorCount - before.compileErrorCount,
    failedTests: after.failedTestCount - before.failedTestCount,
    runtimeErrors: after.runtimeErrorCount - before.runtimeErrorCount,
    pendingValidations: after.pendingValidationCount - before.pendingValidationCount,
    totalIssues: after.totalIssues - before.totalIssues,
  };

  let testTamperingDetected = false;
  if (!options?.allowTestEdits) {
    for (const [testFile, beforeHash] of Object.entries(before.testBaselineHashes)) {
      const afterHash = after.testBaselineHashes[testFile];
      if (!afterHash) {
        testTamperingDetected = true;
        reasons.push(`Archivo de pruebas eliminado durante la reparación: ${testFile}`);
      } else if (afterHash !== beforeHash) {
        testTamperingDetected = true;
        reasons.push(`Archivo de pruebas alterado durante la reparación sin autorización: ${testFile}`);
      }
    }
    if (after.testFilesCount < before.testFilesCount || after.assertionsCount < before.assertionsCount) {
      testTamperingDetected = true;
      reasons.push(
        `Reducción detectada en pruebas/aserciones (${before.assertionsCount} -> ${after.assertionsCount}).`
      );
    }
  }

  let functionalRegressionDetected = false;
  if (!after.fileIntegrityOk) {
    functionalRegressionDetected = true;
    reasons.push('Integridad de archivos comprometida después de la reparación.');
  }
  if (before.integrityOk && !after.integrityOk) {
    functionalRegressionDetected = true;
    reasons.push('La integridad estructural del proyecto pasó de válida a fallida.');
  }
  if (after.criticalTaskStatus === 'failed' && before.criticalTaskStatus !== 'failed') {
    functionalRegressionDetected = true;
    reasons.push('Tarea crítica funcional pasó a estado FAILED aunque cambiara el conteo de errores.');
  }
  if (
    typeof before.functionalChecksFailed === 'number' &&
    typeof after.functionalChecksFailed === 'number' &&
    after.functionalChecksFailed > before.functionalChecksFailed
  ) {
    functionalRegressionDetected = true;
    reasons.push(
      `Aumentaron los fallos funcionales críticos (${before.functionalChecksFailed} -> ${after.functionalChecksFailed}).`
    );
  }
  if (
    typeof before.functionalChecksPassed === 'number' &&
    typeof after.functionalChecksPassed === 'number' &&
    after.functionalChecksPassed < before.functionalChecksPassed
  ) {
    functionalRegressionDetected = true;
    reasons.push(
      `Disminuyeron las comprobaciones funcionales aprobadas (${before.functionalChecksPassed} -> ${after.functionalChecksPassed}).`
    );
  }
  if (deltas.failedTests > 0) {
    functionalRegressionDetected = true;
    reasons.push(`Aumentaron las pruebas fallidas (${before.failedTestCount} -> ${after.failedTestCount}).`);
  }
  if (deltas.pendingValidations > 0) {
    functionalRegressionDetected = true;
    reasons.push(
      `Aumentaron las validaciones pendientes (${before.pendingValidationCount} -> ${after.pendingValidationCount}).`
    );
  }

  let certificationRegressed = false;
  if (before.certificationOk === true && after.certificationOk === false) {
    certificationRegressed = true;
    reasons.push(
      `Certificación M-002/M-003 degradada (${before.certificationVerdict || 'CERTIFIED'} -> ${after.certificationVerdict || 'FAILED'}).`
    );
  }

  if (testTamperingDetected || functionalRegressionDetected || certificationRegressed) {
    return {
      verdict: 'regressed',
      accepted: false,
      reasons,
      resolvedSignatures,
      remainingSignatures,
      newlyIntroducedSignatures,
      testTamperingDetected,
      functionalRegressionDetected,
      certificationRegressed,
      deltas,
    };
  }

  if (
    deltas.totalIssues > 0 ||
    deltas.compileErrors > 0 ||
    deltas.tsErrors > 0 ||
    deltas.runtimeErrors > 0
  ) {
    reasons.push(
      `La reparación empeoró métricas clave (total ${before.totalIssues} -> ${after.totalIssues}, TS ${before.tsErrorCount} -> ${after.tsErrorCount}, compilación ${before.compileErrorCount} -> ${after.compileErrorCount}).`
    );
    return {
      verdict: 'regressed',
      accepted: false,
      reasons,
      resolvedSignatures,
      remainingSignatures,
      newlyIntroducedSignatures,
      testTamperingDetected: false,
      functionalRegressionDetected: false,
      certificationRegressed: false,
      deltas,
    };
  }

  // Note: If totalIssues decreased only by deleting code or introducing new critical errors, check net progress
  if (after.ok && !before.ok) {
    reasons.push('Todas las validaciones del proyecto pasaron correctamente tras la reparación.');
    return {
      verdict: 'improved',
      accepted: true,
      reasons,
      resolvedSignatures,
      remainingSignatures,
      newlyIntroducedSignatures,
      testTamperingDetected: false,
      functionalRegressionDetected: false,
      certificationRegressed: false,
      deltas,
    };
  }

  const targetResolved =
    Boolean(options?.targetDiagnosisSignature) &&
    resolvedSignatures.includes(options!.targetDiagnosisSignature!);

  if (
    deltas.totalIssues < 0 ||
    resolvedSignatures.length > 0 ||
    targetResolved
  ) {
    if (newlyIntroducedSignatures.length > resolvedSignatures.length && resolvedSignatures.length > 0) {
      reasons.push('Se introdujeron más firmas de error nuevas que las resueltas.');
      return {
        verdict: 'regressed',
        accepted: false,
        reasons,
        resolvedSignatures,
        remainingSignatures,
        newlyIntroducedSignatures,
        testTamperingDetected: false,
        functionalRegressionDetected: false,
        certificationRegressed: false,
        deltas,
      };
    }
    reasons.push(
      `Mejora verificada: ${resolvedSignatures.length} problema(s) resuelto(s), total de hallazgos ${before.totalIssues} -> ${after.totalIssues}.`
    );
    return {
      verdict: 'improved',
      accepted: true,
      reasons,
      resolvedSignatures,
      remainingSignatures,
      newlyIntroducedSignatures,
      testTamperingDetected: false,
      functionalRegressionDetected: false,
      certificationRegressed: false,
      deltas,
    };
  }

  reasons.push('Resultado equivalente sin reducción real ni resolución de errores pendientes.');
  return {
    verdict: 'equivalent',
    accepted: false,
    reasons,
    resolvedSignatures,
    remainingSignatures,
    newlyIntroducedSignatures,
    testTamperingDetected: false,
    functionalRegressionDetected: false,
    certificationRegressed: false,
    deltas,
  };
}

// ---------------------------------------------------------------------------
// 7. Progressive Self-Repair Engine (Controlled Loop & Parallel Coordination)
// ---------------------------------------------------------------------------

export interface RepairValidationHookResult {
  ok: boolean;
  errorLines: string[];
  failingFiles: string[];
  integrityOk?: boolean;
  pendingValidationCount?: number;
  criticalTaskStatus?: 'ok' | 'degraded' | 'failed';
  certificationOk?: boolean;
  certificationVerdict?: string;
  testsPassed?: boolean | null;
  typecheckPassed?: boolean | null;
  buildPassed?: boolean | null;
  esbuildOk?: boolean | null;
  functionalChecksPassed?: number;
  functionalChecksFailed?: number;
}

export interface RepairAttemptExecutionResult {
  touchedFiles: string[];
  blockedFiles?: Array<{ path: string; reason: string }>;
  providerRecoveryCount?: number;
  error?: string;
  highRiskDetected?: boolean;
  notes?: string[];
}

export interface ProgressiveRepairLoopInput {
  ownerUid: string;
  projectId: string;
  projectPath: string;
  sessionId?: string;
  runId: string;
  executionId: string;
  allAgents: AgentProfile[];
  limits?: Partial<ProgressiveRepairLimits>;
  dependencyMap?: Record<string, string[]>;
  signal?: AbortSignal;
  budgetManager?: AgentBudgetManager;
  skillRegistry?: SkillRegistry;
  skillEngine?: SkillExecutionEngine;
  skillRecords?: SkillExecutionRecord[];
  checkpointManager?: ProgressiveCheckpointManager;
  ledger?: IncrementalRepairLedger;
  validateWorkspace: () => Promise<RepairValidationHookResult>;
  executeRepair: (params: {
    cycleNumber: number;
    diagnosis: StructuredRepairDiagnosis;
    strategy: RepairStrategyId;
    agent: AgentProfile;
    routeBinding: AgentRouteBinding;
    selectedSkillIds: string[];
    checkpoint: ProgressiveCheckpointRecord;
    fileSnippets: Record<string, string>;
    replanReason?: string;
  }) => Promise<RepairAttemptExecutionResult>;
  onEvent?: (event: ProgressiveRepairEvent) => void;
}

export class ProgressiveRepairEngine {
  private readonly checkpointManager: ProgressiveCheckpointManager;
  private readonly ledger?: IncrementalRepairLedger;

  constructor(options?: {
    dataRoot?: string;
    checkpointManager?: ProgressiveCheckpointManager;
    ledger?: IncrementalRepairLedger;
  }) {
    this.checkpointManager =
      options?.checkpointManager || new ProgressiveCheckpointManager(options?.dataRoot);
    this.ledger =
      options?.ledger ||
      (options?.dataRoot ? new IncrementalRepairLedger(options.dataRoot) : undefined);
  }

  getCheckpointManager(): ProgressiveCheckpointManager {
    return this.checkpointManager;
  }

  async runProgressiveRepairLoop(
    input: ProgressiveRepairLoopInput
  ): Promise<ProgressiveRepairFinalReport> {
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const ownerUid = input.ownerUid?.trim() || 'local';
    const canonicalRoot = fs.existsSync(input.projectPath)
      ? fs.realpathSync(input.projectPath)
      : path.resolve(input.projectPath);

    const limits: ProgressiveRepairLimits = {
      ...DEFAULT_PROGRESSIVE_REPAIR_LIMITS,
      ...(input.limits || {}),
    };
    const cpMgr = input.checkpointManager || this.checkpointManager;

    const toSnapshot = (val: RepairValidationHookResult): ValidationSnapshot => {
      const diagnoses = buildStructuredDiagnoses({
        projectId: input.projectId,
        projectPath: canonicalRoot,
        runId: input.runId,
        executionId: input.executionId,
        errorLines: val.errorLines,
        failingFiles: val.failingFiles,
        dependencyMap: input.dependencyMap,
      });
      const testBaseline = cpMgr.captureTestBaseline(canonicalRoot);
      return buildValidationSnapshot({
        ok: val.ok,
        diagnoses,
        errorLines: val.errorLines,
        integrityOk: val.integrityOk ?? true,
        pendingValidationCount: val.pendingValidationCount ?? 0,
        criticalTaskStatus: val.criticalTaskStatus,
        certificationOk: val.certificationOk,
        certificationVerdict: val.certificationVerdict,
        testFilesCount: testBaseline.testFilesCount,
        testBaselineHashes: testBaseline.testBaselineHashes,
        assertionsCount: testBaseline.assertionsCount,
        fileIntegrityOk: true,
        testsPassed: val.testsPassed,
        typecheckPassed: val.typecheckPassed,
        buildPassed: val.buildPassed,
        esbuildOk: val.esbuildOk,
        functionalChecksPassed: val.functionalChecksPassed,
        functionalChecksFailed: val.functionalChecksFailed,
      });
    };

    const initialVal = await input.validateWorkspace();
    const initialSnapshot = toSnapshot(initialVal);
    let currentSnapshot = initialSnapshot;

    input.onEvent?.({
      type: 'repair_detected',
      runId: input.runId,
      executionId: input.executionId,
      diagnosesCount: initialSnapshot.diagnoses.length,
      diagnoses: initialSnapshot.diagnoses,
    });

    const cycles: ProgressiveRepairCycleRecord[] = [];
    const failedAttemptsBySig = new Map<
      string,
      Array<{
        cycle: number;
        agentId: string;
        strategy: RepairStrategyId;
        evidenceHash: string;
        note?: string;
      }>
    >();
    const signatureRepeatCounts = new Map<string, number>();
    const fileRepairCounts = new Map<string, number>();
    const fileLocks = new Set<string>();

    let stopReason: ProgressiveRepairStopReason = currentSnapshot.ok ? 'resolved' : 'max_repairs_reached';
    let cyclesAttempted = 0;
    let acceptedCycles = 0;
    let rolledBackCycles = 0;
    let checkpointsCreated = 0;
    let duplicateRepairsBlocked = 0;
    let replanCount = 0;
    let consecutiveNoProgress = 0;

    while (!currentSnapshot.ok && currentSnapshot.diagnoses.length > 0) {
      if (input.signal?.aborted) {
        stopReason = 'cancelled';
        break;
      }
      if (Date.now() - startedMs >= limits.maxDurationMs) {
        stopReason = 'timeout';
        break;
      }
      if (cyclesAttempted >= limits.maxRepairsPerRun) {
        stopReason = 'max_repairs_reached';
        break;
      }
      if (consecutiveNoProgress >= limits.maxConsecutiveNoProgress) {
        stopReason = 'no_improvement_limit';
        break;
      }

      if (input.budgetManager) {
        const preFlight = input.budgetManager.inspectPreFlightAllowance({
          identity: {
            ownerUid,
            projectId: input.projectId,
            canonicalProjectRoot: canonicalRoot,
            sessionId: input.sessionId,
            runId: input.runId,
            executionId: input.executionId,
          },
          estimatedTokens: 0,
          estimatedCalls: 1,
        });
        if (!preFlight.allowed) {
          stopReason = 'budget_exhausted';
          break;
        }
      }

      // Pick highest-priority actionable diagnosis whose signature/file hasn't exceeded repeat caps
      let targetDiag: StructuredRepairDiagnosis | undefined;
      let candidateStrategy: RepairStrategyId | undefined;
      let excludedAgentsForDiag = new Set<string>();
      let replanFromCycle: number | undefined;
      let blockedReason: ProgressiveRepairStopReason | undefined;

      for (const diag of currentSnapshot.diagnoses) {
        const repeats = signatureRepeatCounts.get(diag.signature) || 0;
        if (repeats >= limits.maxDiagnosticsRepeats) {
          blockedReason = 'diagnostic_repeat_limit';
          continue;
        }
        const fileCount = fileRepairCounts.get(diag.affectedFile) || 0;
        if (fileCount >= limits.maxRepairsPerFile) {
          blockedReason = 'max_file_repairs_reached';
          continue;
        }

        const priorFailures = failedAttemptsBySig.get(diag.signature) || [];
        const evidenceHash = sha256Text(
          `${diag.originalMessage}|${diag.evidence.join('|')}|${diag.affectedFile}`
        );

        // Build candidate strategies (primary + replanned alternatives)
        const strategyQueue: RepairStrategyId[] = [
          diag.repairStrategy,
          ...(ALTERNATIVE_STRATEGIES[diag.repairStrategy] || []),
        ];

        let chosenStrat: RepairStrategyId | undefined;
        for (const strat of strategyQueue) {
          const sameFailedNoNewEvidence = priorFailures.some(
            (f) => f.strategy === strat && f.evidenceHash === evidenceHash
          );
          if (!sameFailedNoNewEvidence) {
            chosenStrat = strat;
            break;
          }
        }

        if (!chosenStrat) {
          duplicateRepairsBlocked += 1;
          blockedReason = 'duplicate_failed_repair_blocked';
          continue;
        }

        targetDiag = diag;
        candidateStrategy = chosenStrat;
        if (priorFailures.length > 0) {
          replanFromCycle = priorFailures[priorFailures.length - 1].cycle;
          replanCount += 1;
          excludedAgentsForDiag = new Set(priorFailures.map((f) => f.agentId));
        }
        break;
      }

      if (!targetDiag || !candidateStrategy) {
        stopReason = blockedReason || 'duplicate_failed_repair_blocked';
        break;
      }

      // Check high-risk approval gate if configured
      if (
        limits.requireApprovalForHighRisk &&
        !limits.highRiskApproved &&
        (targetDiag.severity === 'critical' &&
          (targetDiag.category === 'configuration' || targetDiag.category === 'persistence'))
      ) {
        stopReason = 'approval_required';
        break;
      }

      // Select specialist agent & compatible Skills
      let routing = selectRepairAgentAndSkills({
        diagnosis: targetDiag,
        allAgents: input.allAgents,
        excludedAgentIds: excludedAgentsForDiag,
        ownerUid,
        projectId: input.projectId,
        canonicalProjectRoot: canonicalRoot,
        sessionId: input.sessionId,
        runId: input.runId,
        budgetManager: input.budgetManager,
        skillRegistry: input.skillRegistry,
        skillEngine: input.skillEngine,
      });

      // If replanning excluded all compatible agents, fall back to allowing highest-scoring agent with the new strategy
      if (!routing.ok && excludedAgentsForDiag.size > 0) {
        routing = selectRepairAgentAndSkills({
          diagnosis: targetDiag,
          allAgents: input.allAgents,
          excludedAgentIds: new Set<string>(),
          ownerUid,
          projectId: input.projectId,
          canonicalProjectRoot: canonicalRoot,
          sessionId: input.sessionId,
          runId: input.runId,
          budgetManager: input.budgetManager,
          skillRegistry: input.skillRegistry,
          skillEngine: input.skillEngine,
        });
      }

      if (!routing.ok || !routing.agent || !routing.routeBinding) {
        stopReason = 'no_compatible_agent';
        break;
      }

      // Enforce per-file ownership lock for safe coordination
      const lockKey = targetDiag.affectedFile;
      if (fileLocks.has(lockKey)) {
        stopReason = 'concurrent_modification_detected';
        break;
      }
      fileLocks.add(lockKey);

      cyclesAttempted += 1;
      const cycleNumber = cyclesAttempted;
      const cycleStarted = new Date().toISOString();

      try {
        signatureRepeatCounts.set(
          targetDiag.signature,
          (signatureRepeatCounts.get(targetDiag.signature) || 0) + 1
        );

        input.onEvent?.({
          type: 'repair_cycle_started',
          runId: input.runId,
          executionId: input.executionId,
          cycleNumber,
          targetDiagnosis: targetDiag,
          agentId: routing.agent.id,
          agentName: routing.agent.name,
          selectedSkillIds: routing.selectedSkillIds,
          strategy: candidateStrategy,
          replanFromCycle,
        });

        // Build target file set for checkpointing (affected file + dependencies + failing files)
        const targetFilesForCp = Array.from(
          new Set(
            [
              targetDiag.affectedFile,
              ...targetDiag.affectedDependencies,
              ...initialVal.failingFiles,
            ].filter((f) => f && f !== 'unknown')
          )
        );

        const cp = cpMgr.createCheckpoint({
          ownerUid,
          projectId: input.projectId,
          canonicalProjectRoot: canonicalRoot,
          sessionId: input.sessionId,
          runId: input.runId,
          executionId: input.executionId,
          cycleNumber,
          diagnosisIds: [targetDiag.problemId],
          targetFiles: targetFilesForCp,
          allowTestEdits: limits.allowTestEdits,
        });
        checkpointsCreated += 1;

        const recCheck = cpMgr.verifyCheckpointRecoverability(cp.checkpointId, ownerUid);
        input.onEvent?.({
          type: 'repair_checkpoint_created',
          runId: input.runId,
          executionId: input.executionId,
          cycleNumber,
          checkpointId: cp.checkpointId,
          recoverable: recCheck.recoverable,
          filesCount: cp.files.length,
        });

        if (!recCheck.recoverable) {
          cycles.push({
            cycleNumber,
            startedAt: cycleStarted,
            finishedAt: new Date().toISOString(),
            diagnosesTargeted: [targetDiag],
            agentId: routing.agent.id,
            agentName: routing.agent.name,
            selectedSkillIds: routing.selectedSkillIds,
            rejectedAgents: routing.rejectedAgents,
            strategy: candidateStrategy,
            replanFromCycle,
            checkpointId: cp.checkpointId,
            touchedFiles: [],
            blockedFiles: [],
            outcome: 'halted_unrecoverable_checkpoint',
            providerRecoveryCount: 0,
            notes: [recCheck.reason],
          });
          stopReason = 'checkpoint_unrecoverable';
          break;
        }

        // Verify no external concurrent edits happened between validation & checkpoint write
        const preWriteConflict = cpMgr.detectConcurrentModifications(
          cp.checkpointId,
          ownerUid,
          'pre_write'
        );
        if (preWriteConflict.hasConflicts) {
          cycles.push({
            cycleNumber,
            startedAt: cycleStarted,
            finishedAt: new Date().toISOString(),
            diagnosesTargeted: [targetDiag],
            agentId: routing.agent.id,
            agentName: routing.agent.name,
            selectedSkillIds: routing.selectedSkillIds,
            rejectedAgents: routing.rejectedAgents,
            strategy: candidateStrategy,
            replanFromCycle,
            checkpointId: cp.checkpointId,
            touchedFiles: [],
            blockedFiles: [],
            outcome: 'halted_concurrent_edit',
            providerRecoveryCount: 0,
            notes: [
              `Modificación concurrente previa a escritura en: ${preWriteConflict.conflicts.map((c) => c.relPath).join(', ')}`,
            ],
          });
          stopReason = 'concurrent_modification_detected';
          break;
        }

        const fileSnippets: Record<string, string> = {};
        for (const f of cp.files) {
          if (f.existed) fileSnippets[f.relPath] = f.content;
        }

        // Execute repair step
        const evidenceHash = sha256Text(
          `${targetDiag.originalMessage}|${targetDiag.evidence.join('|')}|${targetDiag.affectedFile}`
        );

        const priorFailsForTarget = failedAttemptsBySig.get(targetDiag.signature) || [];
        const lastFailNote = priorFailsForTarget[priorFailsForTarget.length - 1]?.note;
        let execRes: RepairAttemptExecutionResult;
        try {
          execRes = await input.executeRepair({
            cycleNumber,
            diagnosis: targetDiag,
            strategy: candidateStrategy,
            agent: routing.agent,
            routeBinding: routing.routeBinding,
            selectedSkillIds: routing.selectedSkillIds,
            checkpoint: cp,
            fileSnippets,
            replanReason: replanFromCycle
              ? `Replanificando tras ciclo #${replanFromCycle} usando estrategia "${candidateStrategy}" y especialista ${routing.agent.name}.${lastFailNote ? ` Motivo del fallo previo: ${lastFailNote}` : ''}`
              : undefined,
          });
        } catch (err: unknown) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          const failList = failedAttemptsBySig.get(targetDiag.signature) || [];
          failList.push({
            cycle: cycleNumber,
            agentId: routing.agent.id,
            strategy: candidateStrategy,
            evidenceHash,
            note: msg.slice(0, 220),
          });
          failedAttemptsBySig.set(targetDiag.signature, failList);
          consecutiveNoProgress += 1;

          cycles.push({
            cycleNumber,
            startedAt: cycleStarted,
            finishedAt: new Date().toISOString(),
            diagnosesTargeted: [targetDiag],
            agentId: routing.agent.id,
            agentName: routing.agent.name,
            selectedSkillIds: routing.selectedSkillIds,
            rejectedAgents: routing.rejectedAgents,
            strategy: candidateStrategy,
            replanFromCycle,
            checkpointId: cp.checkpointId,
            touchedFiles: [],
            blockedFiles: [],
            outcome: 'provider_error',
            providerRecoveryCount: 0,
            notes: [msg],
          });

          if (/presupuesto|budget/i.test(msg)) {
            stopReason = 'budget_exhausted';
            break;
          }
          if (/cancel|abort/i.test(msg) || input.signal?.aborted) {
            stopReason = 'cancelled';
            break;
          }
          continue;
        }

        if (execRes.highRiskDetected && limits.requireApprovalForHighRisk && !limits.highRiskApproved) {
          cpMgr.rollbackCheckpoint(cp.checkpointId, ownerUid, {
            onlyFiles: execRes.touchedFiles,
          });
          stopReason = 'high_risk_blocked';
          break;
        }

        // Validate safety of touched files against path guard
        const validTouched: string[] = [];
        const blockedFiles: Array<{ path: string; reason: string }> = [...(execRes.blockedFiles || [])];
        for (const tf of execRes.touchedFiles) {
          const check = validateSafeProjectWritePath(tf, canonicalRoot, limits.allowTestEdits);
          if (check.safe) {
            validTouched.push(check.normalizedRel);
          } else {
            blockedFiles.push({
              path: tf,
              reason: check.reason || 'Ruta bloqueada por política de seguridad.',
            });
          }
        }

        if (validTouched.length > 0) {
          cpMgr.recordPostRepairFileStates(cp.checkpointId, ownerUid, validTouched);
          for (const tf of validTouched) {
            fileRepairCounts.set(tf, (fileRepairCounts.get(tf) || 0) + 1);
          }
        }

        input.onEvent?.({
          type: 'repair_applied',
          runId: input.runId,
          executionId: input.executionId,
          cycleNumber,
          touchedFiles: validTouched,
        });

        if (validTouched.length === 0) {
          const failNote =
            execRes.error ||
            execRes.notes?.join('; ') ||
            (blockedFiles.length > 0
              ? `Cambios bloqueados: ${blockedFiles.map((b) => `${b.path} (${b.reason})`).join('; ')}`
              : 'El agente seleccionado no generó modificaciones válidas.');
          const failList = failedAttemptsBySig.get(targetDiag.signature) || [];
          failList.push({
            cycle: cycleNumber,
            agentId: routing.agent.id,
            strategy: candidateStrategy,
            evidenceHash,
            note: failNote.slice(0, 240),
          });
          failedAttemptsBySig.set(targetDiag.signature, failList);
          consecutiveNoProgress += 1;
          cycles.push({
            cycleNumber,
            startedAt: cycleStarted,
            finishedAt: new Date().toISOString(),
            diagnosesTargeted: [targetDiag],
            agentId: routing.agent.id,
            agentName: routing.agent.name,
            selectedSkillIds: routing.selectedSkillIds,
            rejectedAgents: routing.rejectedAgents,
            strategy: candidateStrategy,
            replanFromCycle,
            checkpointId: cp.checkpointId,
            touchedFiles: [],
            blockedFiles,
            outcome: 'no_changes',
            providerRecoveryCount: execRes.providerRecoveryCount || 0,
            notes: [failNote],
          });
          continue;
        }

        // Re-validate workspace after repair
        const postVal = await input.validateWorkspace();
        const postSnapshot = toSnapshot(postVal);

        const comparison = compareValidationSnapshots(currentSnapshot, postSnapshot, {
          allowTestEdits: limits.allowTestEdits,
          targetDiagnosisSignature: targetDiag.signature,
        });

        input.onEvent?.({
          type: 'repair_compared',
          runId: input.runId,
          executionId: input.executionId,
          cycleNumber,
          verdict: comparison.verdict,
          accepted: comparison.accepted,
          reasons: comparison.reasons,
        });

        if (comparison.accepted) {
          cp.status = 'accepted';
          acceptedCycles += 1;
          consecutiveNoProgress = 0;
          currentSnapshot = postSnapshot;

          if (input.skillEngine && input.skillRecords && input.skillRecords.length > 0) {
            recordOrchestratorSkillEvidence({
              skillEngine: input.skillEngine,
              skillRecords: input.skillRecords,
              toolId: 'native:workspace.write',
              agentId: routing.agent.id,
              operation: `progressive_repair:cycle_${cycleNumber}`,
              detail: comparison.reasons.join('; '),
              verified: true,
            });
          }

          this.ledger?.record({
            ownerUid,
            incidentId: targetDiag.problemId,
            projectPath: canonicalRoot,
            originalError: targetDiag.originalMessage,
            rootCause: targetDiag.confirmedCause || targetDiag.probableCause,
            modifiedFiles: validTouched,
            blockedFiles,
            changesSummary: comparison.reasons.join(' '),
            dependenciesChecked: {
              ok: postSnapshot.integrityOk,
              checkedLinks: targetDiag.affectedDependencies.length,
              issues: [],
              missingDependencies: [],
              status: postSnapshot.integrityOk ? 'ok' : 'failed',
            },
            publicInterfaceChanges: [],
            errorDiff: {
              preExistingErrors: [],
              newlyIntroducedErrors: comparison.newlyIntroducedSignatures.map((s) => ({
                file: targetDiag.affectedFile,
                message: s,
              })),
              resolvedErrors: comparison.resolvedSignatures.map((s) => ({
                file: targetDiag.affectedFile,
                message: s,
              })),
            },
            testsExecuted: {
              executed: postVal.testsPassed !== null && postVal.testsPassed !== undefined,
              ok: postVal.testsPassed ?? null,
              summary: comparison.reasons.join('; '),
            },
            rollbackVerified: false,
            result: postVal.testsPassed === false ? 'applied_pending_tests' : 'applied_verified',
            risks: [],
          });

          cycles.push({
            cycleNumber,
            startedAt: cycleStarted,
            finishedAt: new Date().toISOString(),
            diagnosesTargeted: [targetDiag],
            agentId: routing.agent.id,
            agentName: routing.agent.name,
            selectedSkillIds: routing.selectedSkillIds,
            rejectedAgents: routing.rejectedAgents,
            strategy: candidateStrategy,
            replanFromCycle,
            checkpointId: cp.checkpointId,
            touchedFiles: validTouched,
            blockedFiles,
            outcome: 'accepted',
            comparison,
            providerRecoveryCount: execRes.providerRecoveryCount || 0,
            notes: comparison.reasons,
          });

          if (currentSnapshot.ok) {
            stopReason = 'resolved';
            break;
          }
        } else {
          // Rollback cleanly on regression OR non-improvement equivalence
          const rb = cpMgr.rollbackCheckpoint(cp.checkpointId, ownerUid, {
            onlyFiles: validTouched,
          });

          input.onEvent?.({
            type: 'repair_rolled_back',
            runId: input.runId,
            executionId: input.executionId,
            cycleNumber,
            checkpointId: cp.checkpointId,
            allVerified: rb.ok,
            reasons: [...comparison.reasons, rb.reason],
          });

          if (rb.haltedByConcurrentModification) {
            cycles.push({
              cycleNumber,
              startedAt: cycleStarted,
              finishedAt: new Date().toISOString(),
              diagnosesTargeted: [targetDiag],
              agentId: routing.agent.id,
              agentName: routing.agent.name,
              selectedSkillIds: routing.selectedSkillIds,
              rejectedAgents: routing.rejectedAgents,
              strategy: candidateStrategy,
              replanFromCycle,
              checkpointId: cp.checkpointId,
              touchedFiles: validTouched,
              blockedFiles,
              outcome: 'halted_concurrent_edit',
              comparison,
              rollbackReport: rb.report,
              providerRecoveryCount: execRes.providerRecoveryCount || 0,
              notes: [...comparison.reasons, rb.reason],
            });
            stopReason = 'concurrent_modification_detected';
            break;
          }

          rolledBackCycles += 1;
          consecutiveNoProgress += 1;

          const failList = failedAttemptsBySig.get(targetDiag.signature) || [];
          failList.push({
            cycle: cycleNumber,
            agentId: routing.agent.id,
            strategy: candidateStrategy,
            evidenceHash,
            note: comparison.reasons.join('; ').slice(0, 240),
          });
          failedAttemptsBySig.set(targetDiag.signature, failList);

          this.ledger?.record({
            ownerUid,
            incidentId: targetDiag.problemId,
            projectPath: canonicalRoot,
            originalError: targetDiag.originalMessage,
            rootCause: targetDiag.confirmedCause || targetDiag.probableCause,
            modifiedFiles: validTouched,
            blockedFiles,
            changesSummary: `Rollback ejecutado: ${comparison.reasons.join('; ')}`,
            dependenciesChecked: {
              ok: false,
              checkedLinks: targetDiag.affectedDependencies.length,
              issues: [],
              missingDependencies: [],
              status: 'failed',
            },
            publicInterfaceChanges: [],
            errorDiff: {
              preExistingErrors: [],
              newlyIntroducedErrors: comparison.newlyIntroducedSignatures.map((s) => ({
                file: targetDiag.affectedFile,
                message: s,
              })),
              resolvedErrors: [],
            },
            testsExecuted: {
              executed: postVal.testsPassed !== null && postVal.testsPassed !== undefined,
              ok: postVal.testsPassed ?? null,
              summary: rb.reason,
            },
            rollbackVerified: rb.ok,
            rollbackDetails: rb.report,
            result: rb.ok ? 'rolled_back_regression' : 'rollback_incomplete',
            risks: comparison.reasons,
          });

          cycles.push({
            cycleNumber,
            startedAt: cycleStarted,
            finishedAt: new Date().toISOString(),
            diagnosesTargeted: [targetDiag],
            agentId: routing.agent.id,
            agentName: routing.agent.name,
            selectedSkillIds: routing.selectedSkillIds,
            rejectedAgents: routing.rejectedAgents,
            strategy: candidateStrategy,
            replanFromCycle,
            checkpointId: cp.checkpointId,
            touchedFiles: validTouched,
            blockedFiles,
            outcome: 'rolled_back',
            comparison,
            rollbackReport: rb.report,
            providerRecoveryCount: execRes.providerRecoveryCount || 0,
            notes: [...comparison.reasons, rb.reason],
          });

          if (!rb.ok) {
            stopReason = 'checkpoint_unrecoverable';
            break;
          }
        }
      } finally {
        fileLocks.delete(lockKey);
      }
    }

    if (currentSnapshot.ok) {
      stopReason = 'resolved';
    }

    const finishedMs = Date.now();
    const resolvedCount = Math.max(
      0,
      initialSnapshot.diagnoses.length - currentSnapshot.diagnoses.length
    );

    const report: ProgressiveRepairFinalReport = {
      reportId: `rep-report-${crypto.randomUUID().slice(0, 10)}`,
      ownerUid,
      projectId: input.projectId,
      projectPath: canonicalRoot,
      sessionId: input.sessionId,
      runId: input.runId,
      executionId: input.executionId,
      startedAt,
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: Math.max(0, finishedMs - startedMs),
      limits,
      initialDiagnosticsCount: initialSnapshot.diagnoses.length,
      remainingDiagnosticsCount: currentSnapshot.diagnoses.length,
      resolvedDiagnosticsCount: resolvedCount,
      cyclesAttempted,
      acceptedCycles,
      rolledBackCycles,
      checkpointsCreated,
      duplicateRepairsBlocked,
      replanCount,
      stopReason,
      resolved: currentSnapshot.ok,
      initialSnapshot,
      finalSnapshot: currentSnapshot,
      remainingDiagnoses: currentSnapshot.diagnoses,
      cycles,
      certificationVerdictBefore: initialSnapshot.certificationVerdict,
      certificationVerdictAfter: currentSnapshot.certificationVerdict,
    };

    input.onEvent?.({
      type: 'repair_completed',
      runId: input.runId,
      executionId: input.executionId,
      stopReason,
      resolved: report.resolved,
      cyclesAttempted,
      acceptedCycles,
      rolledBackCycles,
    });

    return report;
  }

  /**
   * Coordinates non-conflicting repair batches so independent files can be repaired concurrently
   * without touching overlapping files or shared dependencies simultaneously.
   */
  partitionNonConflictingDiagnoses(
    diagnoses: StructuredRepairDiagnosis[],
    maxConcurrentAgents: number
  ): StructuredRepairDiagnosis[][] {
    const cap = Math.max(1, maxConcurrentAgents);
    const batches: StructuredRepairDiagnosis[][] = [];
    const remaining = [...diagnoses];

    while (remaining.length > 0) {
      const batch: StructuredRepairDiagnosis[] = [];
      const claimedFiles = new Set<string>();

      for (let i = 0; i < remaining.length && batch.length < cap; ) {
        const d = remaining[i];
        const needed = new Set([d.affectedFile, ...d.affectedDependencies]);
        let overlaps = false;
        for (const f of needed) {
          if (claimedFiles.has(f)) {
            overlaps = true;
            break;
          }
        }
        if (!overlaps) {
          batch.push(d);
          for (const f of needed) claimedFiles.add(f);
          remaining.splice(i, 1);
        } else {
          i += 1;
        }
      }

      if (batch.length === 0 && remaining.length > 0) {
        batch.push(remaining.shift()!);
      }
      batches.push(batch);
    }

    return batches;
  }
}
