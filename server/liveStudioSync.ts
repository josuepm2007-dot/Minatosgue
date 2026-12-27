import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  runLiveStudioWorkspaceValidation,
} from './capabilities/livePreviewValidator.ts';
export type LiveStudioValidationReport = Awaited<ReturnType<typeof runLiveStudioWorkspaceValidation>>;
import { previewBackendRunner } from './capabilities/previewBackendRunner.ts';
import { redactSecrets } from './cryptoVault.ts';
import type { ErrorIntelligenceVault } from './errorIntelligenceVault.ts';
import type {
  LiveStudioEventType,
  LiveStudioJournalEntry,
  LiveStudioJournalStore,
} from './liveStudioJournal.ts';
import {
  ProgressiveRepairEngine,
  type ProgressiveRepairEvent,
  type ProgressiveRepairFinalReport,
  type ProgressiveRepairLimits,
} from './orchestrator/progressiveRepairEngine.ts';
import type { MinatoAutonomousSupervisor } from './supervisor.ts';
import type {
  AgentProfile,
  LiveStudioActiveRepairState,
  LiveStudioActivityEvent,
  LiveStudioFileSyncRecord,
  LiveStudioProjectSyncState,
  LiveStudioRollbackSummary,
  LiveStudioSyncConflict,
  LiveStudioSyncErrorRecord,
  LiveStudioSyncSource,
  LiveStudioSyncStatus,
} from './types.ts';
import type { WorkspaceManager } from './workspace.ts';

const SYNC_IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.vite',
  '.next',
  '.minato-backups',
  '.minato-audit-baseline',
  '__pycache__',
  '.venv',
  'venv',
]);

const MAX_UPDATED_FILES_PER_PROJECT = 60;
const MAX_ERRORS_PER_PROJECT = 60;
const MAX_CONFLICTS_PER_PROJECT = 25;

export interface LiveStudioSyncSseFrame {
  event:
    | 'sync_state'
    | 'activity'
    | 'file_sync'
    | 'sync_error'
    | 'sync_conflict'
    | 'repair_progress'
    | 'rollback'
    | 'preview_status';
  sequence: number;
  ownerUid: string;
  projectId: string;
  projectPath: string;
  timestamp: string;
  syncState?: LiveStudioProjectSyncState;
  activity?: LiveStudioActivityEvent;
  fileRecord?: LiveStudioFileSyncRecord;
  errorRecord?: LiveStudioSyncErrorRecord;
  conflict?: LiveStudioSyncConflict;
  journalEntry?: LiveStudioJournalEntry;
  repairEvent?: ProgressiveRepairEvent;
  rollback?: LiveStudioRollbackSummary;
}

export interface FileMutationSyncInput {
  ownerUid?: string;
  projectId?: string;
  projectPath: string;
  operation:
    | 'create'
    | 'modify'
    | 'delete'
    | 'rename'
    | 'create_folder'
    | 'restore'
    | 'rollback'
    | 'repair_apply';
  filePath: string;
  oldPath?: string;
  sha256?: string;
  previousSha256?: string;
  versionNumber?: number;
  expectedSequence?: number;
  source?: LiveStudioSyncSource;
  agentId?: string;
  agentName?: string;
  sessionId?: string;
  runId?: string;
  executionId?: string;
  taskId?: string;
  message?: string;
  eventId?: string;
  skipCoalesce?: boolean;
}

export interface RuntimeErrorSyncInput {
  ownerUid?: string;
  projectId?: string;
  projectPath: string;
  category?: string;
  source?: LiveStudioSyncErrorRecord['source'];
  severity?: 'warning' | 'error' | 'critical';
  file?: string;
  line?: number;
  column?: number;
  message: string;
  detail?: string;
  sessionId?: string;
  runId?: string;
  executionId?: string;
  taskId?: string;
}

export interface ChatGlobalSyncContext {
  ownerUid: string;
  projectId: string;
  projectPath: string;
  projectName: string;
  syncStatus: LiveStudioSyncStatus;
  compileState: LiveStudioProjectSyncState['compileState'];
  executionState: LiveStudioProjectSyncState['executionState'];
  previewState: LiveStudioProjectSyncState['previewState'];
  savedCodeState: LiveStudioProjectSyncState['savedCodeState'];
  workspaceHash: string;
  previewBuiltHash?: string;
  lastSequence: number;
  unresolvedErrors: LiveStudioSyncErrorRecord[];
  activeRepair: LiveStudioActiveRepairState;
  lastRollback?: LiveStudioRollbackSummary;
  unresolvedConflicts: LiveStudioSyncConflict[];
  recentFiles: LiveStudioFileSyncRecord[];
  recentJournalEntries: LiveStudioJournalEntry[];
  promptSummary: string;
  updatedAt: string;
}

type ProjectValidationRunner = (
  workspace: WorkspaceManager,
  projectPath: string
) => Promise<LiveStudioValidationReport>;

export function sha256String(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
}

export function isBackendImpactingPath(relPath: string): boolean {
  const norm = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .toLowerCase();
  if (!norm) return false;
  if (
    norm === 'server.ts' ||
    norm === 'server.js' ||
    norm === 'package.json' ||
    norm === 'tsconfig.json' ||
    norm.startsWith('server/') ||
    norm.startsWith('backend/') ||
    norm.startsWith('api/')
  ) {
    return true;
  }
  return false;
}

export function computeDirectoryWorkspaceHash(rootDir: string): string {
  if (!rootDir || !fs.existsSync(rootDir)) {
    return sha256String('empty');
  }
  const hash = crypto.createHash('sha256');
  const fileEntries: string[] = [];

  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.minato')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SYNC_IGNORED_DIRS.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, full).split(path.sep).join('/');
        try {
          const stat = fs.statSync(full);
          if (stat.size <= 512 * 1024) {
            const fileSha = crypto
              .createHash('sha256')
              .update(fs.readFileSync(full))
              .digest('hex');
            fileEntries.push(`${rel}:${fileSha}`);
          } else {
            fileEntries.push(`${rel}:size=${stat.size}:mtime=${Math.round(stat.mtimeMs)}`);
          }
        } catch {
          fileEntries.push(`${rel}:unreadable`);
        }
      }
    }
  };

  walk(rootDir);
  if (fileEntries.length === 0) {
    return sha256String(`empty:${path.basename(rootDir)}`);
  }
  for (const item of fileEntries) {
    hash.update(item + '\n', 'utf-8');
  }
  return hash.digest('hex');
}

function resolveFileShaSync(projectPath: string, relPath: string): string | undefined {
  if (!projectPath || !relPath) return undefined;
  try {
    const abs = path.resolve(projectPath, relPath);
    const root = path.resolve(projectPath);
    if (abs !== root && !abs.startsWith(root + path.sep)) return undefined;
    if (!fs.existsSync(abs) || fs.lstatSync(abs).isSymbolicLink() || !fs.statSync(abs).isFile()) {
      return undefined;
    }
    return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  } catch {
    return undefined;
  }
}

export class LiveStudioSyncCoordinator {
  private readonly journal: LiveStudioJournalStore;
  private readonly workspace: WorkspaceManager;
  private readonly supervisor?: MinatoAutonomousSupervisor;
  private readonly errorVault?: ErrorIntelligenceVault;
  private readonly stateFilePath?: string;
  private readonly previewDebounceMs: number;
  private readonly validateProjectFn: ProjectValidationRunner;

  private projectStates = new Map<string, LiveStudioProjectSyncState>();
  private lastFileSequence = new Map<string, number>();
  private lastFileVersion = new Map<string, number>();
  private pendingCoalesce = new Map<
    string,
    {
      ownerUid: string;
      projectId: string;
      projectPath: string;
      backendImpacting: boolean;
      timer: ReturnType<typeof setTimeout>;
      waiters: Array<(state: LiveStudioProjectSyncState) => void>;
    }
  >();
  private runtimeErrorDedup = new Map<string, number>();
  private sseListeners = new Set<(frame: LiveStudioSyncSseFrame) => void>();

  constructor(options: {
    journal: LiveStudioJournalStore;
    workspace: WorkspaceManager;
    dataDir?: string;
    supervisor?: MinatoAutonomousSupervisor;
    errorVault?: ErrorIntelligenceVault;
    previewDebounceMs?: number;
    validateProjectFn?: ProjectValidationRunner;
  }) {
    this.journal = options.journal;
    this.workspace = options.workspace;
    this.supervisor = options.supervisor;
    this.errorVault = options.errorVault;
    this.previewDebounceMs =
      typeof options.previewDebounceMs === 'number' && options.previewDebounceMs >= 10
        ? options.previewDebounceMs
        : 220;
    this.validateProjectFn =
      options.validateProjectFn ||
      ((ws, pPath) => runLiveStudioWorkspaceValidation(ws, pPath));

    if (options.dataDir) {
      this.stateFilePath = path.join(path.resolve(options.dataDir), 'live-studio-sync-state.json');
      this.loadState();
    }
  }

  dispose(): void {
    for (const pending of this.pendingCoalesce.values()) {
      clearTimeout(pending.timer);
      for (const resolve of pending.waiters) {
        try {
          const existing = this.projectStates.get(
            this.buildStateKey(pending.ownerUid, pending.projectId, pending.projectPath)
          );
          if (existing) resolve(structuredClone(existing));
        } catch {
          // ignore waiter errors on shutdown
        }
      }
    }
    this.pendingCoalesce.clear();
    this.sseListeners.clear();
    this.runtimeErrorDedup.clear();
  }

  private normalizeOwner(ownerUid?: string): string {
    return (ownerUid || 'local').trim() || 'local';
  }

  private resolveProjectScope(
    ownerUid: string,
    projectPath: string,
    explicitProjectId?: string
  ): { ownerUid: string; projectId: string; projectPath: string; projectName: string } {
    const owner = this.normalizeOwner(ownerUid);
    const normPath = projectPath ? path.resolve(projectPath) : '';
    const rec =
      (explicitProjectId ? this.workspace.getProjectRecord(explicitProjectId, owner) : undefined) ||
      (normPath ? this.workspace.getProjectRecord(normPath, owner) : undefined);

    // M-001 ownership verification: if project belongs to another owner, reject cleanly
    if (!rec && (explicitProjectId || normPath)) {
      const conflictOwner = this.workspace.findProjectOwnerConflict(
        explicitProjectId || normPath,
        owner
      );
      if (conflictOwner && conflictOwner !== owner) {
        throw new Error('Acceso denegado: proyecto pertenece a otro usuario.');
      }
    }

    const resolvedPath = rec?.path ? path.resolve(rec.path) : normPath;
    const resolvedId = rec?.projectId || explicitProjectId || (resolvedPath ? path.basename(resolvedPath) : 'default');
    const projectName = rec?.name || (resolvedPath ? path.basename(resolvedPath) : resolvedId);
    return {
      ownerUid: owner,
      projectId: resolvedId,
      projectPath: resolvedPath,
      projectName,
    };
  }

  private buildStateKey(ownerUid: string, projectId: string, projectPath: string): string {
    return `${this.normalizeOwner(ownerUid)}::${projectId || path.resolve(projectPath || '.')}`;
  }

  private findOrCreateProjectState(
    ownerUid: string,
    projectPath: string,
    explicitProjectId?: string
  ): LiveStudioProjectSyncState {
    const scope = this.resolveProjectScope(ownerUid, projectPath, explicitProjectId);
    const key = this.buildStateKey(scope.ownerUid, scope.projectId, scope.projectPath);
    let existing = this.projectStates.get(key);
    if (!existing && scope.projectPath) {
      // Fallback lookup by exact (ownerUid, projectPath) in case projectId resolved later
      for (const st of this.projectStates.values()) {
        if (
          st.ownerUid === scope.ownerUid &&
          st.projectPath &&
          path.resolve(st.projectPath) === scope.projectPath
        ) {
          existing = st;
          if (scope.projectId && st.projectId !== scope.projectId) {
            this.projectStates.delete(
              this.buildStateKey(st.ownerUid, st.projectId, st.projectPath)
            );
            st.projectId = scope.projectId;
            st.projectName = scope.projectName;
            this.projectStates.set(key, st);
          }
          break;
        }
      }
    }
    if (existing) {
      if (scope.projectName) existing.projectName = scope.projectName;
      return existing;
    }

    const now = new Date().toISOString();
    const initialHash = scope.projectPath
      ? computeDirectoryWorkspaceHash(scope.projectPath)
      : sha256String('empty');
    const created: LiveStudioProjectSyncState = {
      ownerUid: scope.ownerUid,
      projectId: scope.projectId,
      projectPath: scope.projectPath,
      projectName: scope.projectName,
      syncStatus: 'SINCRONIZADO',
      savedCodeState: scope.projectPath && fs.existsSync(scope.projectPath) ? 'saved' : 'empty',
      compileState: 'idle',
      executionState: 'idle',
      previewState: scope.projectPath && fs.existsSync(scope.projectPath) ? 'current' : 'unavailable',
      lastSequence: this.journal.getLatestSequence(scope.ownerUid),
      workspaceHash: initialHash,
      previewBuiltHash: undefined,
      previewVersion: 1,
      backendRestartCount: 0,
      backendRestartRequired: false,
      updatedFiles: [],
      pendingFiles: [],
      detectedErrors: [],
      activeRepair: {
        active: false,
        status: 'idle',
        updatedAt: now,
      },
      conflicts: [],
      updatedAt: now,
    };
    this.projectStates.set(key, created);
    return created;
  }

  private loadState(): void {
    if (!this.stateFilePath || !fs.existsSync(this.stateFilePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf-8')) as {
        projects?: LiveStudioProjectSyncState[];
      };
      if (!Array.isArray(raw.projects)) return;
      for (const st of raw.projects) {
        if (!st || typeof st !== 'object' || !st.ownerUid || !st.projectId) continue;
        const key = this.buildStateKey(st.ownerUid, st.projectId, st.projectPath || '');
        // Reconcile disk workspace hash immediately after server restart so stale previews are caught!
        if (st.projectPath && fs.existsSync(st.projectPath)) {
          const diskHash = computeDirectoryWorkspaceHash(st.projectPath);
          st.workspaceHash = diskHash;
          if (st.previewBuiltHash && st.previewBuiltHash !== diskHash) {
            st.previewState = 'stale';
            if (st.syncStatus === 'SINCRONIZADO') {
              st.syncStatus = 'DESACTUALIZADO';
            }
          }
        }
        this.projectStates.set(key, st);
      }
    } catch {
      // Ignore corrupt persisted cache without crashing startup
    }
  }

  private persistState(): void {
    if (!this.stateFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
      const tmp = `${this.stateFilePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      const projects = Array.from(this.projectStates.values()).slice(0, 200);
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: 1, savedAt: new Date().toISOString(), projects }, null, 2),
        { encoding: 'utf-8', mode: 0o600 }
      );
      fs.renameSync(tmp, this.stateFilePath);
    } catch {
      // Non-fatal persistence safeguard
    }
  }

  private emitSseFrame(
    state: LiveStudioProjectSyncState,
    event: LiveStudioSyncSseFrame['event'],
    sequence: number,
    extra?: Partial<LiveStudioSyncSseFrame>
  ): void {
    const frame: LiveStudioSyncSseFrame = {
      event,
      sequence: sequence || state.lastSequence,
      ownerUid: state.ownerUid,
      projectId: state.projectId,
      projectPath: state.projectPath,
      timestamp: new Date().toISOString(),
      syncState: structuredClone(state),
      ...extra,
    };
    for (const listener of Array.from(this.sseListeners)) {
      try {
        listener(frame);
      } catch {
        // isolate subscriber failures
      }
    }
  }

  subscribeFrames(listener: (frame: LiveStudioSyncSseFrame) => void): () => void {
    this.sseListeners.add(listener);
    return () => {
      this.sseListeners.delete(listener);
    };
  }

  getJournal(): LiveStudioJournalStore {
    return this.journal;
  }

  getSyncState(
    ownerUid: string,
    projectPath?: string,
    projectId?: string
  ): LiveStudioProjectSyncState | null {
    const owner = this.normalizeOwner(ownerUid);
    const targetPath = projectPath ? path.resolve(projectPath) : this.workspace.getActivePath(owner);
    if (!targetPath && !projectId) return null;
    try {
      return structuredClone(this.findOrCreateProjectState(owner, targetPath, projectId));
    } catch {
      return null;
    }
  }

  getReplayEvents(options: {
    ownerUid: string;
    afterSequence?: number;
    projectId?: string;
    projectPath?: string;
    limit?: number;
  }): LiveStudioJournalEntry[] {
    const owner = this.normalizeOwner(options.ownerUid);
    const entries = this.journal.listSince({
      ownerUid: owner,
      afterSequence: options.afterSequence ?? 0,
      projectId: options.projectId,
      projectPath: options.projectPath,
      limit: options.limit,
    });
    return entries;
  }

  recordFileMutation(input: FileMutationSyncInput): {
    accepted: boolean;
    deduplicated?: boolean;
    outOfOrder?: boolean;
    state: LiveStudioProjectSyncState;
    journalEntry?: LiveStudioJournalEntry;
  } {
    const state = this.findOrCreateProjectState(
      input.ownerUid || 'local',
      input.projectPath,
      input.projectId
    );
    const normRel = String(input.filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const fileScopeKey = `${state.ownerUid}::${state.projectId}::${normRel}`;

    // Out-of-order / stale version protection
    if (typeof input.versionNumber === 'number') {
      const prevVer = this.lastFileVersion.get(fileScopeKey) ?? 0;
      if (input.versionNumber < prevVer) {
        return { accepted: false, outOfOrder: true, state: structuredClone(state) };
      }
      this.lastFileVersion.set(fileScopeKey, input.versionNumber);
    }
    if (typeof input.expectedSequence === 'number') {
      const prevSeq = this.lastFileSequence.get(fileScopeKey) ?? 0;
      if (input.expectedSequence > 0 && input.expectedSequence <= prevSeq) {
        return { accepted: false, outOfOrder: true, state: structuredClone(state) };
      }
    }

    const computedSha =
      input.sha256 ||
      (input.operation === 'delete'
        ? sha256String(`deleted:${normRel}`)
        : input.operation === 'create_folder'
          ? sha256String(`dir:${normRel}`)
          : resolveFileShaSync(state.projectPath, normRel));

    const prevJournalSeq = this.journal.getLatestSequence(state.ownerUid);
    const journalTypeMap: Record<FileMutationSyncInput['operation'], LiveStudioEventType> = {
      create: 'file_create',
      modify: 'file_modify',
      delete: 'file_delete',
      rename: 'file_rename',
      create_folder: 'folder_create',
      restore: 'restore',
      rollback: 'rollback',
      repair_apply: 'repair_success',
    };

    const jEntry = this.journal.record({
      eventId: input.eventId,
      ownerUid: state.ownerUid,
      projectId: state.projectId,
      projectPath: state.projectPath,
      projectName: state.projectName,
      sessionId: input.sessionId,
      runId: input.runId,
      executionId: input.executionId,
      taskId: input.taskId,
      module: 'live_studio_sync',
      file: normRel,
      operationKind: input.operation,
      sha256: computedSha,
      previousSha256: input.previousSha256,
      versionNumber: input.versionNumber,
      source: input.source || (input.agentId ? 'orchestrator' : 'live_studio'),
      syncStatus: 'DESACTUALIZADO',
      type: journalTypeMap[input.operation] || 'file_modify',
      agent: input.agentName || input.agentId,
      operation: `${input.operation}:${normRel}`,
      description:
        redactSecrets(
          input.message ||
            `${input.operation} ${normRel}${input.oldPath ? ` (desde ${input.oldPath})` : ''}`
        ),
      status: input.operation === 'delete' ? 'warning' : 'ok',
    });

    const wasDeduplicated = jEntry.sequence <= prevJournalSeq && Boolean(input.eventId || computedSha);
    if (wasDeduplicated && state.lastSequence >= jEntry.sequence) {
      return {
        accepted: true,
        deduplicated: true,
        state: structuredClone(state),
        journalEntry: jEntry,
      };
    }

    const now = new Date().toISOString();
    state.lastSequence = Math.max(state.lastSequence, jEntry.sequence);
    this.lastFileSequence.set(fileScopeKey, jEntry.sequence);
    state.workspaceHash = computeDirectoryWorkspaceHash(state.projectPath);
    state.savedCodeState = state.conflicts.some((c) => !c.resolved) ? 'conflict' : 'saved';

    const syncRec: LiveStudioFileSyncRecord = {
      path: normRel,
      operation: input.operation,
      sha256: computedSha,
      previousSha256: input.previousSha256,
      versionNumber: input.versionNumber,
      source: input.source || (input.agentId ? 'orchestrator' : 'live_studio'),
      agentId: input.agentId,
      agentName: input.agentName,
      sessionId: input.sessionId,
      runId: input.runId,
      executionId: input.executionId,
      taskId: input.taskId,
      timestamp: now,
      sequence: jEntry.sequence,
    };
    state.updatedFiles = [
      syncRec,
      ...state.updatedFiles.filter((u) => !(u.path === normRel && u.sequence === jEntry.sequence)),
    ].slice(0, MAX_UPDATED_FILES_PER_PROJECT);

    if (normRel && !state.pendingFiles.includes(normRel)) {
      state.pendingFiles.push(normRel);
    }

    // Mark preview stale immediately because disk hash diverged from previewBuiltHash
    state.previewState = 'stale';
    state.compileState = 'idle';
    if (state.detectedErrors.some((e) => !e.resolved)) {
      state.syncStatus = 'ERROR';
    } else if (state.conflicts.some((c) => !c.resolved)) {
      state.syncStatus = 'PENDIENTE';
    } else {
      state.syncStatus = 'DESACTUALIZADO';
    }

    const backendImpact = isBackendImpactingPath(normRel);
    if (backendImpact) {
      const bStat = previewBackendRunner.getStatus(state.ownerUid, state.projectPath);
      if (bStat.state === 'running') {
        state.backendRestartRequired = true;
      }
    }
    state.updatedAt = now;
    this.persistState();

    this.emitSseFrame(state, 'file_sync', jEntry.sequence, {
      fileRecord: syncRec,
      journalEntry: jEntry,
    });

    if (!input.skipCoalesce) {
      this.schedulePreviewCoalesce(state.ownerUid, state.projectId, state.projectPath, backendImpact);
    }

    return {
      accepted: true,
      state: structuredClone(state),
      journalEntry: jEntry,
    };
  }

  private schedulePreviewCoalesce(
    ownerUid: string,
    projectId: string,
    projectPath: string,
    backendImpacting: boolean
  ): void {
    const key = this.buildStateKey(ownerUid, projectId, projectPath);
    const existing = this.pendingCoalesce.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.backendImpacting = existing.backendImpacting || backendImpacting;
      existing.timer = setTimeout(() => {
        void this.executeCoalescedFlush(key);
      }, this.previewDebounceMs);
      existing.timer.unref?.();
      return;
    }

    const entry = {
      ownerUid,
      projectId,
      projectPath,
      backendImpacting,
      timer: setTimeout(() => {
        void this.executeCoalescedFlush(key);
      }, this.previewDebounceMs),
      waiters: [] as Array<(state: LiveStudioProjectSyncState) => void>,
    };
    entry.timer.unref?.();
    this.pendingCoalesce.set(key, entry);
  }

  async flushPreviewCoalesce(
    ownerUid: string,
    projectPath: string,
    projectId?: string
  ): Promise<LiveStudioProjectSyncState> {
    const scope = this.resolveProjectScope(ownerUid, projectPath, projectId);
    const key = this.buildStateKey(scope.ownerUid, scope.projectId, scope.projectPath);
    return this.executeCoalescedFlush(key, scope);
  }

  private async executeCoalescedFlush(
    key: string,
    fallbackScope?: { ownerUid: string; projectId: string; projectPath: string }
  ): Promise<LiveStudioProjectSyncState> {
    const pending = this.pendingCoalesce.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingCoalesce.delete(key);
    }

    const ownerUid = pending?.ownerUid || fallbackScope?.ownerUid || 'local';
    const projectPath = pending?.projectPath || fallbackScope?.projectPath || '';
    const projectId = pending?.projectId || fallbackScope?.projectId;
    const state = this.findOrCreateProjectState(ownerUid, projectPath, projectId);

    const waiters = pending?.waiters || [];

    if (!state.projectPath || !fs.existsSync(state.projectPath)) {
      state.previewState = 'unavailable';
      this.persistState();
      const cloned = structuredClone(state);
      for (const resolve of waiters) resolve(cloned);
      return cloned;
    }

    state.syncStatus = 'VALIDANDO';
    state.compileState = 'compiling';
    state.previewState = 'updating';
    state.updatedAt = new Date().toISOString();
    this.emitSseFrame(state, 'preview_status', state.lastSequence);

    // Coalesced backend restart ONLY when backend-impacting files changed AND preview backend is running
    const bStat = previewBackendRunner.getStatus(state.ownerUid, state.projectPath);
    if ((pending?.backendImpacting || state.backendRestartRequired) && bStat.state === 'running') {
      try {
        await previewBackendRunner.restart(state.ownerUid, state.projectPath);
        state.backendRestartCount += 1;
        state.backendRestartRequired = false;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.reportRuntimeError({
          ownerUid: state.ownerUid,
          projectId: state.projectId,
          projectPath: state.projectPath,
          source: 'backend',
          category: 'backend_start_error',
          severity: 'error',
          message: `Error reiniciando backend aislado: ${msg}`,
        });
      }
    } else {
      state.backendRestartRequired = false;
    }

    try {
      const report = await this.validateProjectFn(this.workspace, state.projectPath);
      const updated = this.applyValidationReportInternal(state, report);
      for (const resolve of waiters) resolve(updated);
      return updated;
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      state.compileState = 'failed';
      state.executionState = 'failed';
      state.previewState = 'error';
      state.syncStatus = 'ERROR';
      state.updatedAt = new Date().toISOString();
      this.persistState();
      this.emitSseFrame(state, 'sync_error', state.lastSequence);
      const errRec: LiveStudioSyncErrorRecord = {
        id: `syncerr-${crypto.randomUUID().slice(0, 8)}`,
        source: 'validation',
        severity: 'error',
        message: msg,
        ownerUid: state.ownerUid,
        projectId: state.projectId,
        projectPath: state.projectPath,
        timestamp: state.updatedAt,
        resolved: false,
      };
      state.detectedErrors = [errRec, ...state.detectedErrors].slice(0, MAX_ERRORS_PER_PROJECT);
      this.persistState();
      const cloned = structuredClone(state);
      for (const resolve of waiters) resolve(cloned);
      return cloned;
    }
  }

  applyValidationResult(
    ownerUid: string,
    projectPath: string,
    report: LiveStudioValidationReport,
    projectId?: string
  ): LiveStudioProjectSyncState {
    const state = this.findOrCreateProjectState(ownerUid, projectPath, projectId);
    return this.applyValidationReportInternal(state, report);
  }

  private applyValidationReportInternal(
    state: LiveStudioProjectSyncState,
    report: LiveStudioValidationReport
  ): LiveStudioProjectSyncState {
    const now = new Date().toISOString();
    const currentHash = computeDirectoryWorkspaceHash(state.projectPath);
    state.workspaceHash = currentHash;

    const newErrors: LiveStudioSyncErrorRecord[] = [];
    for (const c of report.completenessIssues || []) {
      newErrors.push({
        id: `val-${crypto.randomUUID().slice(0, 8)}`,
        source: 'validation',
        category: 'completeness',
        severity: 'error',
        file: c.file,
        message: `Archivo incompleto/truncado: ${c.issues.join('; ')}`,
        ownerUid: state.ownerUid,
        projectId: state.projectId,
        projectPath: state.projectPath,
        timestamp: now,
        resolved: false,
      });
    }
    for (const cm of report.crossModule?.issues || []) {
      newErrors.push({
        id: `val-${crypto.randomUUID().slice(0, 8)}`,
        source: 'compile',
        category: 'cross_module',
        severity: 'error',
        file: cm.fromFile,
        message: `Import cruzado: ${cm.reason}`,
        ownerUid: state.ownerUid,
        projectId: state.projectId,
        projectPath: state.projectPath,
        timestamp: now,
        resolved: false,
      });
    }
    for (const wf of (report.webgl?.findings || []).filter((f) => f.severity === 'error')) {
      newErrors.push({
        id: `val-${crypto.randomUUID().slice(0, 8)}`,
        source: 'compile',
        category: 'webgl',
        severity: 'error',
        file: wf.file,
        message: wf.message,
        ownerUid: state.ownerUid,
        projectId: state.projectId,
        projectPath: state.projectPath,
        timestamp: now,
        resolved: false,
      });
    }
    if (report.esbuildBundleOk === false && report.esbuildBundleError) {
      newErrors.push({
        id: `val-${crypto.randomUUID().slice(0, 8)}`,
        source: 'bundler',
        category: 'esbuild_bundle',
        severity: 'error',
        message: redactSecrets(report.esbuildBundleError),
        ownerUid: state.ownerUid,
        projectId: state.projectId,
        projectPath: state.projectPath,
        timestamp: now,
        resolved: false,
      });
    }

    const passed = report.ok && newErrors.length === 0;
    state.lastValidation = {
      ok: passed,
      timestamp: now,
      summary: passed
        ? 'Validación integral de Live Studio aprobada'
        : `${newErrors.length} error(es) detectado(s) en validación`,
      tsErrors: 0,
      compileErrors: newErrors.length,
      failedTests: 0,
      runtimeErrors: state.detectedErrors.filter((e) => !e.resolved && e.source === 'runtime').length,
      esbuildOk: report.esbuildBundleOk,
    };

    if (passed) {
      // Mark prior compile/bundler/validation errors resolved; keep open runtime errors only if recent
      state.detectedErrors = state.detectedErrors.map((e) =>
        e.source === 'compile' || e.source === 'bundler' || e.source === 'validation' || e.source === 'typescript'
          ? { ...e, resolved: true, resolvedAt: now }
          : e
      );
      const stillHasUnresolvedRuntime = state.detectedErrors.some((e) => !e.resolved);
      state.compileState = 'passed';
      state.executionState = stillHasUnresolvedRuntime ? 'failed' : 'passed';
      state.previewBuiltHash = currentHash;
      state.previewVersion += 1;
      state.previewState = stillHasUnresolvedRuntime ? 'error' : 'current';
      state.pendingFiles = [];
      state.lastConfirmedAt = now;
      state.syncStatus = stillHasUnresolvedRuntime
        ? 'ERROR'
        : state.conflicts.some((c) => !c.resolved)
          ? 'PENDIENTE'
          : 'SINCRONIZADO';

      const jEntry = this.journal.record({
        ownerUid: state.ownerUid,
        projectId: state.projectId,
        projectPath: state.projectPath,
        projectName: state.projectName,
        module: 'live_studio_sync',
        operationKind: 'validation_passed',
        sha256: currentHash,
        source: 'live_studio',
        syncStatus: state.syncStatus,
        type: stillHasUnresolvedRuntime ? 'warning' : 'validation_passed',
        operation: 'live_studio_validate',
        description: `Validación exitosa (${state.projectName}) · vista previa actualizada v${state.previewVersion}.`,
        status: 'ok',
        dedupKey: `${state.ownerUid}|${state.projectId}|validation_passed|${currentHash}`,
      });
      state.lastSequence = Math.max(state.lastSequence, jEntry.sequence);
      this.persistState();
      this.emitSseFrame(state, 'preview_status', jEntry.sequence, { journalEntry: jEntry });
    } else {
      const priorRuntime = state.detectedErrors.filter((e) => !e.resolved && e.source === 'runtime');
      state.detectedErrors = [...newErrors, ...priorRuntime].slice(0, MAX_ERRORS_PER_PROJECT);
      state.compileState = 'failed';
      state.executionState = 'failed';
      state.previewState = 'error';
      state.syncStatus = 'ERROR';
      // IMPORTANT: NEVER advance previewBuiltHash when validation failed!

      const summaryErr = newErrors.map((e) => e.message).slice(0, 4).join(' | ');
      const jEntry = this.journal.record({
        ownerUid: state.ownerUid,
        projectId: state.projectId,
        projectPath: state.projectPath,
        projectName: state.projectName,
        file: newErrors[0]?.file,
        module: 'live_studio_sync',
        operationKind: 'validation_failed',
        sha256: currentHash,
        source: 'live_studio',
        syncStatus: 'ERROR',
        type: 'validation_failed',
        severity: 'error',
        operation: 'live_studio_validate',
        description: `Validación fallida en Live Studio (${newErrors.length} error/es).`,
        originalError: redactSecrets(summaryErr),
        status: 'error',
        dedupKey: `${state.ownerUid}|${state.projectId}|validation_failed|${currentHash}`,
      });
      state.lastSequence = Math.max(state.lastSequence, jEntry.sequence);
      this.persistState();
      this.emitSseFrame(state, 'sync_error', jEntry.sequence, {
        errorRecord: newErrors[0],
        journalEntry: jEntry,
      });
    }

    state.updatedAt = now;
    this.persistState();
    return structuredClone(state);
  }

  applyExecResult(params: {
    ownerUid: string;
    projectPath: string;
    projectId?: string;
    action: 'build' | 'tests' | 'diagnostics' | 'typecheck' | 'lint';
    ok: boolean;
    output?: string;
    issues?: Array<{ file: string; line: number; message: string; severity?: 'error' | 'warning' }>;
  }): LiveStudioProjectSyncState {
    const state = this.findOrCreateProjectState(params.ownerUid, params.projectPath, params.projectId);
    const now = new Date().toISOString();
    const currentHash = computeDirectoryWorkspaceHash(state.projectPath);
    state.workspaceHash = currentHash;

    if (params.action === 'build' || params.action === 'typecheck') {
      state.compileState = params.ok ? 'passed' : 'failed';
    }
    if (!params.ok) {
      state.executionState = 'failed';
      state.syncStatus = 'ERROR';
      if (params.action === 'build' || params.action === 'typecheck') {
        state.previewState = 'error';
      }
      const issueSummary = (params.issues || [])
        .map((i) => `${i.file}:${i.line} ${i.message}`)
        .filter(Boolean)
        .slice(0, 5)
        .join(' | ');
      const errMsg = redactSecrets(
        (params.output || issueSummary || `Error en ${params.action}`).trim().slice(0, 1200)
      );
      const errRec: LiveStudioSyncErrorRecord = {
        id: `exec-${crypto.randomUUID().slice(0, 8)}`,
        source: params.action === 'typecheck' ? 'typescript' : params.action === 'build' ? 'compile' : 'validation',
        category: params.action,
        severity: 'error',
        file: params.issues?.[0]?.file,
        line: params.issues?.[0]?.line,
        message: errMsg,
        ownerUid: state.ownerUid,
        projectId: state.projectId,
        projectPath: state.projectPath,
        timestamp: now,
        resolved: false,
      };
      state.detectedErrors = [errRec, ...state.detectedErrors].slice(0, MAX_ERRORS_PER_PROJECT);
    } else {
      if (params.action === 'build' || params.action === 'typecheck') {
        state.detectedErrors = state.detectedErrors.map((e) =>
          e.source === 'compile' || e.source === 'typescript' ? { ...e, resolved: true, resolvedAt: now } : e
        );
      }
      if (!state.detectedErrors.some((e) => !e.resolved)) {
        state.executionState = 'passed';
        if (state.previewBuiltHash === currentHash) {
          state.previewState = 'current';
          state.syncStatus = 'SINCRONIZADO';
          state.lastConfirmedAt = now;
        }
      }
    }

    const jEntry = this.journal.record({
      ownerUid: state.ownerUid,
      projectId: state.projectId,
      projectPath: state.projectPath,
      projectName: state.projectName,
      module: 'live_studio_sync',
      operationKind: params.action,
      sha256: currentHash,
      source: 'live_studio',
      syncStatus: state.syncStatus,
      type: params.ok ? 'validation_passed' : 'compile_error',
      severity: params.ok ? 'info' : 'error',
      operation: `exec:${params.action}`,
      description: `${params.action.toUpperCase()} ${params.ok ? 'completado' : 'fallido'} en Live Studio.`,
      originalError: params.ok ? undefined : redactSecrets((params.output || '').slice(0, 900)),
      status: params.ok ? 'ok' : 'error',
    });
    state.lastSequence = Math.max(state.lastSequence, jEntry.sequence);
    state.updatedAt = now;
    this.persistState();
    this.emitSseFrame(state, params.ok ? 'sync_state' : 'sync_error', jEntry.sequence, {
      journalEntry: jEntry,
    });
    return structuredClone(state);
  }

  recordRunStarted(params: {
    ownerUid: string;
    projectPath: string;
    projectId?: string;
    sessionId?: string;
    runId: string;
    executionId?: string;
    taskId?: string;
    instructionSummary?: string;
  }): LiveStudioProjectSyncState | null {
    if (!params.projectPath && !params.projectId) return null;
    const state = this.findOrCreateProjectState(
      params.ownerUid,
      params.projectPath,
      params.projectId
    );
    const now = new Date().toISOString();
    state.syncStatus = 'SINCRONIZANDO';
    state.executionState = 'running';
    state.lastRunCorrelation = {
      sessionId: params.sessionId,
      runId: params.runId,
      executionId: params.executionId || params.runId,
      taskId: params.taskId,
    };
    state.updatedAt = now;

    const jEntry = this.journal.record({
      ownerUid: state.ownerUid,
      projectId: state.projectId,
      projectPath: state.projectPath,
      projectName: state.projectName,
      sessionId: params.sessionId,
      runId: params.runId,
      executionId: params.executionId || params.runId,
      taskId: params.taskId,
      module: 'orchestrator',
      operationKind: 'run_started',
      sha256: state.workspaceHash,
      source: 'orchestrator',
      syncStatus: 'SINCRONIZANDO',
      type: 'run_started',
      agent: 'Orquestador Central',
      operation: 'global_chat_run_started',
      description: redactSecrets(
        `Ejecución iniciada en Chat Global: ${(params.instructionSummary || '').slice(0, 220)}`
      ),
      status: 'pending',
    });
    state.lastSequence = Math.max(state.lastSequence, jEntry.sequence);
    this.persistState();
    this.emitSseFrame(state, 'sync_state', jEntry.sequence, { journalEntry: jEntry });
    return structuredClone(state);
  }

  recordRunCompleted(params: {
    ownerUid: string;
    projectPath: string;
    projectId?: string;
    sessionId?: string;
    runId: string;
    executionId?: string;
    taskId?: string;
    status: 'completed' | 'error' | 'cancelled';
    touchedFiles?: string[];
    pendingErrors?: string[];
    validationOk?: boolean;
    summary?: string;
  }): LiveStudioProjectSyncState | null {
    if (!params.projectPath && !params.projectId) return null;
    const state = this.findOrCreateProjectState(
      params.ownerUid,
      params.projectPath,
      params.projectId
    );
    const now = new Date().toISOString();
    const diskHash = computeDirectoryWorkspaceHash(state.projectPath);
    state.workspaceHash = diskHash;

    if (params.status === 'cancelled') {
      state.executionState = 'stopped';
      state.syncStatus = state.previewBuiltHash === diskHash ? 'SINCRONIZADO' : 'DESACTUALIZADO';
    } else if (params.status === 'error' || params.validationOk === false) {
      state.executionState = 'failed';
      state.compileState = params.validationOk === false ? 'failed' : state.compileState;
      state.previewState = 'error';
      state.syncStatus = 'ERROR';
      if (Array.isArray(params.pendingErrors) && params.pendingErrors.length > 0) {
        const added: LiveStudioSyncErrorRecord[] = params.pendingErrors.map((msg) => ({
          id: `runerr-${crypto.randomUUID().slice(0, 8)}`,
          source: 'compile',
          severity: 'error',
          message: redactSecrets(msg),
          ownerUid: state.ownerUid,
          projectId: state.projectId,
          projectPath: state.projectPath,
          sessionId: params.sessionId,
          runId: params.runId,
          executionId: params.executionId || params.runId,
          taskId: params.taskId,
          timestamp: now,
          resolved: false,
        }));
        state.detectedErrors = [...added, ...state.detectedErrors].slice(0, MAX_ERRORS_PER_PROJECT);
      }
    } else {
      state.executionState = 'passed';
      if (params.validationOk === true) {
        state.compileState = 'passed';
        state.previewBuiltHash = diskHash;
        state.previewVersion += 1;
        state.previewState = 'current';
        state.pendingFiles = [];
        state.lastConfirmedAt = now;
        state.detectedErrors = state.detectedErrors.map((e) => ({
          ...e,
          resolved: true,
          resolvedAt: now,
        }));
        state.syncStatus = 'SINCRONIZADO';
      } else if (state.previewBuiltHash !== diskHash) {
        state.previewState = 'stale';
        state.syncStatus = 'DESACTUALIZADO';
      } else {
        state.syncStatus = 'SINCRONIZADO';
        state.lastConfirmedAt = now;
      }
    }

    const jEntry = this.journal.record({
      ownerUid: state.ownerUid,
      projectId: state.projectId,
      projectPath: state.projectPath,
      projectName: state.projectName,
      sessionId: params.sessionId,
      runId: params.runId,
      executionId: params.executionId || params.runId,
      taskId: params.taskId,
      module: 'orchestrator',
      operationKind: 'run_completed',
      sha256: diskHash,
      source: 'orchestrator',
      syncStatus: state.syncStatus,
      type: 'run_completed',
      severity: params.status === 'error' ? 'error' : params.status === 'cancelled' ? 'warning' : 'info',
      agent: 'Orquestador Central',
      operation: `global_chat_run_${params.status}`,
      description: redactSecrets(
        params.summary ||
          `Ejecución ${params.status} (${(params.touchedFiles || []).length} archivo(s) tocados).`
      ),
      status: params.status === 'error' ? 'error' : params.status === 'cancelled' ? 'cancelled' : 'ok',
    });
    state.lastSequence = Math.max(state.lastSequence, jEntry.sequence);
    state.updatedAt = now;
    this.persistState();
    this.emitSseFrame(state, 'sync_state', jEntry.sequence, { journalEntry: jEntry });
    return structuredClone(state);
  }

  recordProgressiveRepairEvent(params: {
    ownerUid: string;
    projectPath: string;
    projectId?: string;
    sessionId?: string;
    runId?: string;
    executionId?: string;
    event: ProgressiveRepairEvent;
  }): LiveStudioProjectSyncState | null {
    if (!params.projectPath && !params.projectId) return null;
    const state = this.findOrCreateProjectState(
      params.ownerUid,
      params.projectPath,
      params.projectId
    );
    const ev = params.event;
    const now = new Date().toISOString();

    let journalType: LiveStudioEventType = 'repair_attempt';
    let desc = '';
    let severity: 'info' | 'warning' | 'error' = 'info';

    switch (ev.type) {
      case 'repair_detected':
        journalType = 'repair_attempt';
        desc = `ProgressiveRepair detectó ${ev.diagnosesCount} diagnóstico(s).`;
        state.activeRepair = {
          active: true,
          runId: ev.runId,
          executionId: ev.executionId,
          status: 'diagnosing',
          startedAt: now,
          updatedAt: now,
          summary: desc,
          affectedFiles: Array.from(new Set(ev.diagnoses.map((d) => d.affectedFile))),
        };
        state.syncStatus = 'SINCRONIZANDO';
        break;
      case 'repair_cycle_started':
        journalType = 'repair_attempt';
        desc = `Ciclo de reparación #${ev.cycleNumber} (${ev.strategy}) con ${ev.agentName} sobre ${ev.targetDiagnosis.affectedFile}.`;
        state.activeRepair = {
          ...state.activeRepair,
          active: true,
          runId: ev.runId,
          executionId: ev.executionId,
          cycleNumber: ev.cycleNumber,
          strategy: ev.strategy,
          status: 'repairing',
          updatedAt: now,
          summary: desc,
          affectedFiles: [ev.targetDiagnosis.affectedFile],
        };
        state.syncStatus = 'SINCRONIZANDO';
        break;
      case 'repair_checkpoint_created':
        journalType = 'repair_checkpoint';
        desc = `Checkpoint ${ev.checkpointId} creado (${ev.filesCount} archivos, recuperable=${ev.recoverable}).`;
        state.activeRepair = {
          ...state.activeRepair,
          active: true,
          checkpointId: ev.checkpointId,
          status: 'checkpointing',
          updatedAt: now,
          summary: desc,
        };
        break;
      case 'repair_applied':
        journalType = 'repair_attempt';
        desc = `Parche aplicado en ciclo #${ev.cycleNumber} sobre ${ev.touchedFiles.join(', ') || 'sin cambios'}.`;
        state.activeRepair = {
          ...state.activeRepair,
          active: true,
          status: 'validating',
          updatedAt: now,
          summary: desc,
          affectedFiles: ev.touchedFiles,
        };
        state.previewState = 'stale';
        break;
      case 'repair_compared':
        journalType = ev.accepted ? 'repair_success' : 'warning';
        desc = `Comparación ciclo #${ev.cycleNumber}: veredicto=${ev.verdict}, aceptado=${ev.accepted}.`;
        if (!ev.accepted) severity = 'warning';
        state.activeRepair = {
          ...state.activeRepair,
          active: !ev.accepted,
          status: ev.accepted ? 'accepted' : 'validating',
          updatedAt: now,
          summary: desc,
        };
        break;
      case 'repair_rolled_back':
        journalType = 'rollback';
        severity = 'warning';
        desc = `Rollback verificado tras ciclo #${ev.cycleNumber} a checkpoint ${ev.checkpointId}: ${ev.reasons.join('; ')}`;
        state.activeRepair = {
          ...state.activeRepair,
          active: false,
          checkpointId: ev.checkpointId,
          status: 'rolled_back',
          updatedAt: now,
          summary: desc,
        };
        state.lastRollback = {
          checkpointId: ev.checkpointId,
          restoredFiles: state.activeRepair.affectedFiles?.length || 0,
          verifiedAllSha256: ev.allVerified,
          timestamp: now,
          reason: ev.reasons.join('; ') || 'Regresión detectada en reparación progresiva',
          source: 'progressive_repair',
        };
        state.executionState = 'rolled_back';
        state.previewBuiltHash = undefined;
        state.previewState = 'stale';
        state.syncStatus = 'DESACTUALIZADO';
        break;
      case 'repair_completed':
        journalType = ev.resolved ? 'repair_success' : 'repair_failed';
        severity = ev.resolved ? 'info' : 'error';
        desc = `Autorreparación progresiva finalizada (resolved=${ev.resolved}, aceptadas=${ev.acceptedCycles}, revertidas=${ev.rolledBackCycles}, razón=${ev.stopReason}).`;
        state.activeRepair = {
          ...state.activeRepair,
          active: false,
          status: ev.resolved
            ? 'accepted'
            : ev.rolledBackCycles > 0
              ? 'rolled_back'
              : 'failed',
          updatedAt: now,
          summary: desc,
        };
        if (ev.resolved) {
          state.detectedErrors = state.detectedErrors.map((e) => ({
            ...e,
            resolved: true,
            resolvedAt: now,
          }));
        }
        break;
    }

    const diskHash = computeDirectoryWorkspaceHash(state.projectPath);
    state.workspaceHash = diskHash;
    const jEntry = this.journal.record({
      ownerUid: state.ownerUid,
      projectId: state.projectId,
      projectPath: state.projectPath,
      projectName: state.projectName,
      sessionId: params.sessionId,
      runId: params.runId || ev.runId,
      executionId: params.executionId || ev.executionId,
      module: 'progressive_repair',
      operationKind: ev.type,
      sha256: diskHash,
      source: 'progressive_repair',
      syncStatus: state.syncStatus,
      type: journalType,
      severity,
      agent: 'ProgressiveRepairEngine',
      operation: ev.type,
      description: redactSecrets(desc),
      status: ev.type === 'repair_completed' && ev.resolved ? 'repaired' : severity === 'error' ? 'error' : 'ok',
    });
    state.lastSequence = Math.max(state.lastSequence, jEntry.sequence);
    state.updatedAt = now;
    this.persistState();
    this.emitSseFrame(
      state,
      ev.type === 'repair_rolled_back' ? 'rollback' : 'repair_progress',
      jEntry.sequence,
      {
        repairEvent: ev,
        journalEntry: jEntry,
        rollback: ev.type === 'repair_rolled_back' ? state.lastRollback : undefined,
      }
    );
    return structuredClone(state);
  }

  recordRollback(params: {
    ownerUid: string;
    projectPath: string;
    projectId?: string;
    versionId?: string;
    label?: string;
    checkpointId?: string;
    restoredFiles: number;
    verifiedAllSha256: boolean;
    reason?: string;
    source?: LiveStudioSyncSource;
    sessionId?: string;
    runId?: string;
  }): LiveStudioProjectSyncState {
    const state = this.findOrCreateProjectState(
      params.ownerUid,
      params.projectPath,
      params.projectId
    );
    const now = new Date().toISOString();
    const diskHash = computeDirectoryWorkspaceHash(state.projectPath);
    state.workspaceHash = diskHash;
    // Invalidate pre-rollback preview strictly so old preview is NEVER treated as current!
    state.previewBuiltHash = undefined;
    state.previewState = 'stale';
    state.compileState = 'idle';
    state.executionState = 'rolled_back';
    state.syncStatus = 'DESACTUALIZADO';
    state.pendingFiles = [];
    state.lastRollback = {
      versionId: params.versionId,
      label: params.label,
      checkpointId: params.checkpointId,
      restoredFiles: params.restoredFiles,
      verifiedAllSha256: params.verifiedAllSha256,
      timestamp: now,
      reason: params.reason,
      source: params.source || 'rollback',
    };
    state.updatedAt = now;

    const jEntry = this.journal.record({
      ownerUid: state.ownerUid,
      projectId: state.projectId,
      projectPath: state.projectPath,
      projectName: state.projectName,
      sessionId: params.sessionId,
      runId: params.runId,
      module: 'live_studio_sync',
      operationKind: 'rollback',
      sha256: diskHash,
      source: params.source || 'rollback',
      syncStatus: 'DESACTUALIZADO',
      type: 'rollback',
      severity: 'warning',
      agent: 'Sistema de Versiones',
      operation: `rollback:${params.versionId || params.checkpointId || 'backup'}`,
      description: redactSecrets(
        `Rollback aplicado (${params.label || params.versionId || params.checkpointId || 'restauración'}): ${params.restoredFiles} archivo(s) restaurados, vista previa invalidada.`
      ),
      status: 'ok',
    });
    state.lastSequence = Math.max(state.lastSequence, jEntry.sequence);
    this.persistState();
    this.emitSseFrame(state, 'rollback', jEntry.sequence, {
      rollback: state.lastRollback,
      journalEntry: jEntry,
    });
    this.schedulePreviewCoalesce(state.ownerUid, state.projectId, state.projectPath, false);
    return structuredClone(state);
  }

  reportRuntimeError(input: RuntimeErrorSyncInput): {
    errorRecord: LiveStudioSyncErrorRecord;
    syncState: LiveStudioProjectSyncState;
    deduplicated: boolean;
  } {
    const state = this.findOrCreateProjectState(
      input.ownerUid || 'local',
      input.projectPath,
      input.projectId
    );
    const cleanMsg = redactSecrets(String(input.message || 'Error de ejecución')).slice(0, 1400);
    const cleanDetail = input.detail ? redactSecrets(String(input.detail)).slice(0, 1600) : undefined;
    const dedupKey = `${state.ownerUid}::${state.projectId}::${input.source || 'runtime'}::${cleanMsg.slice(0, 180)}`;
    const nowMs = Date.now();
    const lastTs = this.runtimeErrorDedup.get(dedupKey);
    if (lastTs && nowMs - lastTs < 3000) {
      const existing = state.detectedErrors.find(
        (e) => !e.resolved && e.message === cleanMsg
      );
      if (existing) {
        return { errorRecord: existing, syncState: structuredClone(state), deduplicated: true };
      }
    }
    this.runtimeErrorDedup.set(dedupKey, nowMs);

    const now = new Date().toISOString();
    const errRec: LiveStudioSyncErrorRecord = {
      id: `lserr-${crypto.randomUUID().slice(0, 8)}`,
      source: input.source || 'runtime',
      category: input.category,
      severity: input.severity || 'error',
      file: input.file,
      line: input.line,
      column: input.column,
      message: cleanMsg,
      detail: cleanDetail,
      ownerUid: state.ownerUid,
      projectId: state.projectId,
      projectPath: state.projectPath,
      sessionId: input.sessionId,
      runId: input.runId,
      executionId: input.executionId,
      taskId: input.taskId,
      timestamp: now,
      resolved: false,
    };

    let supervisorDiag: { probableCause?: string; diagnosis?: string; proposedSolution?: string } | undefined;
    if (this.supervisor && errRec.severity !== 'warning') {
      try {
        const obs = this.supervisor.observeIncident({
          ownerUid: state.ownerUid,
          agentName: 'Live Studio Preview',
          operation: `live_studio_${errRec.source}`,
          componentOrFile: errRec.file || state.projectName,
          rawError: `${cleanMsg}${cleanDetail ? `\n${cleanDetail}` : ''}`,
          runId: input.runId,
          sessionId: input.sessionId,
          taskId: input.taskId,
        });
        errRec.incidentId = obs.record.id;
        supervisorDiag = obs.diagnosis;
      } catch {
        // supervisor logging should never break error sync
      }
    }
    if (this.errorVault && errRec.severity !== 'warning') {
      try {
        const vaulted = this.errorVault.recordError({
          ownerUid: state.ownerUid,
          sourceIncidentId: errRec.incidentId || errRec.id,
          projectId: state.projectId,
          canonicalProjectRoot: state.projectPath,
          sessionId: input.sessionId,
          executionId: input.executionId,
          project: state.projectName,
          runId: input.runId || '-',
          agent: 'Live Studio Preview',
          provider: '-',
          model: '-',
          errorType: errRec.category || errRec.source,
          severity: errRec.severity,
          affectedFileOrComponent: errRec.file || state.projectName,
          technicalMessage: cleanMsg,
          probableCause: supervisorDiag?.probableCause,
          diagnosis: supervisorDiag?.diagnosis,
          solutionAppliedOrProposed: supervisorDiag?.proposedSolution,
          status: 'pending',
        });
        if (!errRec.incidentId && vaulted?.id) {
          errRec.incidentId = vaulted.id;
        }
      } catch {
        // errorVault failure should never break error sync
      }
    }

    state.detectedErrors = [errRec, ...state.detectedErrors].slice(0, MAX_ERRORS_PER_PROJECT);
    if (errRec.severity !== 'warning') {
      state.executionState = 'failed';
      state.previewState = 'error';
      state.syncStatus = 'ERROR';
    }
    state.updatedAt = now;

    const jEntry = this.journal.record({
      ownerUid: state.ownerUid,
      projectId: state.projectId,
      projectPath: state.projectPath,
      projectName: state.projectName,
      sessionId: input.sessionId,
      runId: input.runId,
      executionId: input.executionId,
      taskId: input.taskId,
      module: 'live_studio_runtime',
      file: errRec.file,
      line: errRec.line,
      column: errRec.column,
      operationKind: 'runtime_error',
      sha256: state.workspaceHash,
      source: 'preview',
      syncStatus: state.syncStatus,
      type: errRec.severity === 'warning' ? 'warning' : 'runtime_error',
      severity: errRec.severity,
      agent: 'Vista Previa Live Studio',
      operation: `runtime_error:${errRec.category || errRec.source}`,
      description: cleanMsg,
      originalError: cleanDetail || cleanMsg,
      status: errRec.severity === 'warning' ? 'warning' : 'error',
    });
    state.lastSequence = Math.max(state.lastSequence, jEntry.sequence);
    this.persistState();
    this.emitSseFrame(state, 'sync_error', jEntry.sequence, {
      errorRecord: errRec,
      journalEntry: jEntry,
    });
    return { errorRecord: errRec, syncState: structuredClone(state), deduplicated: false };
  }

  detectSaveConflict(params: {
    ownerUid: string;
    projectPath: string;
    projectId?: string;
    filePath: string;
    clientContent: string;
    baseSha256?: string;
    modifiedBy?: string;
  }): { hasConflict: boolean; conflict?: LiveStudioSyncConflict; diskSha256?: string } {
    if (!params.baseSha256) return { hasConflict: false };
    const state = this.findOrCreateProjectState(
      params.ownerUid,
      params.projectPath,
      params.projectId
    );
    const normRel = String(params.filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const abs = this.workspace.safePath(normRel, state.projectPath, false, state.ownerUid);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return { hasConflict: false };
    }
    const diskContent = fs.readFileSync(abs, 'utf-8');
    const diskSha256 = sha256String(diskContent);
    if (diskSha256 === params.baseSha256) {
      return { hasConflict: false, diskSha256 };
    }
    const clientSha256 = sha256String(params.clientContent);
    if (diskSha256 === clientSha256) {
      // Identical target content -> safe idempotent converge
      return { hasConflict: false, diskSha256 };
    }

    const now = new Date().toISOString();
    const conflict: LiveStudioSyncConflict = {
      id: `conf-${crypto.randomUUID().slice(0, 8)}`,
      ownerUid: state.ownerUid,
      projectId: state.projectId,
      projectPath: state.projectPath,
      filePath: normRel,
      clientContent: params.clientContent,
      clientSha256,
      diskContent,
      diskSha256,
      modifiedBy: params.modifiedBy || 'Chat Global / disco',
      detectedAt: now,
      resolved: false,
    };
    state.conflicts = [
      conflict,
      ...state.conflicts.filter((c) => !(c.filePath === normRel && !c.resolved)),
    ].slice(0, MAX_CONFLICTS_PER_PROJECT);
    state.savedCodeState = 'conflict';
    state.syncStatus = 'PENDIENTE';
    state.updatedAt = now;

    const jEntry = this.journal.record({
      ownerUid: state.ownerUid,
      projectId: state.projectId,
      projectPath: state.projectPath,
      projectName: state.projectName,
      module: 'live_studio_sync',
      file: normRel,
      operationKind: 'sync_conflict',
      sha256: diskSha256,
      previousSha256: params.baseSha256,
      source: 'live_studio',
      syncStatus: 'PENDIENTE',
      type: 'sync_conflict',
      severity: 'warning',
      operation: `conflict:${normRel}`,
      description: `Conflicto de concurrencia detectado en ${normRel}: disco (${diskSha256.slice(0, 8)}) difiere de base (${params.baseSha256.slice(0, 8)}).`,
      status: 'warning',
    });
    state.lastSequence = Math.max(state.lastSequence, jEntry.sequence);
    this.persistState();
    this.emitSseFrame(state, 'sync_conflict', jEntry.sequence, {
      conflict,
      journalEntry: jEntry,
    });
    return { hasConflict: true, conflict, diskSha256 };
  }

  resolveConflict(params: {
    ownerUid: string;
    projectPath: string;
    projectId?: string;
    conflictId: string;
    resolution: 'keep_disk' | 'keep_local' | 'merged';
    mergedContent?: string;
  }): { conflict: LiveStudioSyncConflict; syncState: LiveStudioProjectSyncState } {
    const state = this.findOrCreateProjectState(
      params.ownerUid,
      params.projectPath,
      params.projectId
    );
    const conflict = state.conflicts.find((c) => c.id === params.conflictId);
    if (!conflict) {
      throw new Error('Conflicto de sincronización no encontrado.');
    }
    const now = new Date().toISOString();
    if (params.resolution === 'keep_local' || params.resolution === 'merged') {
      const contentToWrite =
        params.resolution === 'merged'
          ? (params.mergedContent ?? conflict.clientContent)
          : conflict.clientContent;
      this.workspace.saveFile(
        conflict.filePath,
        contentToWrite,
        true,
        state.projectPath,
        {
          agentId: 'live-studio',
          agentName: 'Live Studio',
          summary: `Resolución de conflicto (${params.resolution}): ${conflict.filePath}`,
          projectId: state.projectId,
          source: 'live_studio',
        },
        state.ownerUid
      );
    }

    conflict.resolved = true;
    conflict.resolution = params.resolution;
    conflict.resolvedAt = now;
    const hasOpenConflicts = state.conflicts.some((c) => !c.resolved);
    if (!hasOpenConflicts) {
      state.savedCodeState = 'saved';
      if (state.syncStatus === 'PENDIENTE') {
        state.syncStatus = state.detectedErrors.some((e) => !e.resolved)
          ? 'ERROR'
          : state.previewBuiltHash === state.workspaceHash
            ? 'SINCRONIZADO'
            : 'DESACTUALIZADO';
      }
    }
    state.updatedAt = now;
    this.persistState();
    this.emitSseFrame(state, 'sync_state', state.lastSequence);
    return { conflict: structuredClone(conflict), syncState: structuredClone(state) };
  }

  async runProgressiveRepairForLiveStudio(params: {
    ownerUid: string;
    projectPath: string;
    projectId?: string;
    sessionId?: string;
    runId?: string;
    executionId?: string;
    allAgents?: AgentProfile[];
    limits?: Partial<ProgressiveRepairLimits>;
    repairEngine?: ProgressiveRepairEngine;
    executeRepair: Parameters<ProgressiveRepairEngine['runProgressiveRepairLoop']>[0]['executeRepair'];
  }): Promise<{ report: ProgressiveRepairFinalReport; syncState: LiveStudioProjectSyncState }> {
    const scope = this.resolveProjectScope(params.ownerUid, params.projectPath, params.projectId);
    const engine =
      params.repairEngine ||
      new ProgressiveRepairEngine({
        dataRoot: undefined,
      });
    const runId = params.runId || `lsrep-${crypto.randomUUID().slice(0, 8)}`;
    const executionId = params.executionId || runId;

    this.recordRunStarted({
      ownerUid: scope.ownerUid,
      projectId: scope.projectId,
      projectPath: scope.projectPath,
      sessionId: params.sessionId,
      runId,
      executionId,
      instructionSummary: 'Autorreparación progresiva desde Live Studio',
    });

    const report = await engine.runProgressiveRepairLoop({
      ownerUid: scope.ownerUid,
      projectId: scope.projectId,
      projectPath: scope.projectPath,
      sessionId: params.sessionId,
      runId,
      executionId,
      allAgents: params.allAgents || [],
      limits: params.limits,
      onEvent: (ev) => {
        this.recordProgressiveRepairEvent({
          ownerUid: scope.ownerUid,
          projectId: scope.projectId,
          projectPath: scope.projectPath,
          sessionId: params.sessionId,
          runId,
          executionId,
          event: ev,
        });
      },
      validateWorkspace: async () => {
        const val = await this.validateProjectFn(this.workspace, scope.projectPath);
        const stateBefore = this.getSyncState(scope.ownerUid, scope.projectPath, scope.projectId);
        const openRuntimeMsgs = (stateBefore?.detectedErrors || [])
          .filter((e) => !e.resolved && e.source === 'runtime')
          .map((e) => `${e.file || 'preview'}: ${e.message}`);
        const errorLines = [
          ...val.completenessIssues.map((ci) => `Incompleto en ${ci.file}: ${ci.issues.join('; ')}`),
          ...val.crossModule.issues.map((cm) => `${cm.fromFile}: ${cm.reason}`),
          ...(val.webgl?.findings || [])
            .filter((f) => f.severity === 'error')
            .map((f) => `${f.file}: ${f.message}`),
          ...(val.esbuildBundleError ? [`Bundler: ${val.esbuildBundleError}`] : []),
          ...openRuntimeMsgs,
        ];
        const failingFiles = Array.from(
          new Set([
            ...val.completenessIssues.map((c) => c.file),
            ...val.crossModule.issues.map((c) => c.fromFile),
            ...(val.webgl?.findings || []).filter((f) => f.severity === 'error').map((f) => f.file),
          ])
        );
        return {
          ok: val.ok && errorLines.length === 0,
          errorLines,
          failingFiles,
          integrityOk: val.crossModule.ok && val.esbuildBundleOk !== false,
          testsPassed: null,
          typecheckPassed: null,
          buildPassed: val.esbuildBundleOk !== false,
          esbuildOk: val.esbuildBundleOk,
          criticalTaskStatus: val.ok && errorLines.length === 0 ? 'ok' : 'degraded',
        };
      },
      executeRepair: params.executeRepair,
    });

    const finalVal = await this.validateProjectFn(this.workspace, scope.projectPath);
    const afterVal = this.applyValidationReportInternal(
      this.findOrCreateProjectState(scope.ownerUid, scope.projectPath, scope.projectId),
      finalVal
    );
    const completedState =
      this.recordRunCompleted({
        ownerUid: scope.ownerUid,
        projectId: scope.projectId,
        projectPath: scope.projectPath,
        sessionId: params.sessionId,
        runId,
        executionId,
        status: report.resolved ? 'completed' : 'error',
        validationOk: finalVal.ok && report.resolved,
        pendingErrors: report.remainingDiagnoses.map((d) => `${d.affectedFile}: ${d.originalMessage}`),
        summary: `Autorreparación M-007 B4/B5: ${report.resolved ? 'resuelto' : 'pendiente'} (${report.acceptedCycles} ciclo(s) aceptados, ${report.rolledBackCycles} revertido(s)).`,
      }) || afterVal;

    return { report, syncState: completedState };
  }

  getChatGlobalSyncContext(params: {
    ownerUid: string;
    projectPath?: string;
    projectId?: string;
  }): ChatGlobalSyncContext | null {
    const owner = this.normalizeOwner(params.ownerUid);
    const targetPath = params.projectPath
      ? path.resolve(params.projectPath)
      : params.projectId
        ? this.workspace.getProjectRecord(params.projectId, owner)?.path || ''
        : this.workspace.getActivePath(owner);
    if (!targetPath && !params.projectId) return null;

    let state: LiveStudioProjectSyncState;
    try {
      state = this.findOrCreateProjectState(owner, targetPath, params.projectId);
    } catch {
      return null;
    }

    const unresolvedErrors = state.detectedErrors.filter((e) => !e.resolved);
    const unresolvedConflicts = state.conflicts.filter((c) => !c.resolved);
    const recentJournalEntries = this.journal.list({
      ownerUid: owner,
      projectId: state.projectId,
      projectPath: state.projectPath,
      limit: 20,
    });

    const lines: string[] = [];
    if (unresolvedErrors.length > 0) {
      lines.push(
        `ERRORES ACTIVOS EN LIVE STUDIO / VISTA PREVIA (${unresolvedErrors.length}):\n` +
          unresolvedErrors
            .slice(0, 8)
            .map(
              (e) =>
                `- [${e.source}]${e.file ? ` ${e.file}${e.line ? `:${e.line}` : ''}:` : ''} ${e.message}`
            )
            .join('\n')
      );
    }
    if (state.lastRollback) {
      lines.push(
        `ÚLTIMO ROLLBACK EN LIVE STUDIO (${state.lastRollback.timestamp}): ${state.lastRollback.reason || state.lastRollback.label || state.lastRollback.versionId || 'restauración'} (${state.lastRollback.restoredFiles} archivo(s); vista previa: ${state.previewState}).`
      );
    }
    if (unresolvedConflicts.length > 0) {
      lines.push(
        `CONFLICTOS DE CONCURRENCIA PENDIENTES (${unresolvedConflicts.length}): ${unresolvedConflicts.map((c) => c.filePath).join(', ')}.`
      );
    }

    return {
      ownerUid: state.ownerUid,
      projectId: state.projectId,
      projectPath: state.projectPath,
      projectName: state.projectName,
      syncStatus: state.syncStatus,
      compileState: state.compileState,
      executionState: state.executionState,
      previewState: state.previewState,
      savedCodeState: state.savedCodeState,
      workspaceHash: state.workspaceHash,
      previewBuiltHash: state.previewBuiltHash,
      lastSequence: state.lastSequence,
      unresolvedErrors,
      activeRepair: structuredClone(state.activeRepair),
      lastRollback: state.lastRollback ? structuredClone(state.lastRollback) : undefined,
      unresolvedConflicts,
      recentFiles: state.updatedFiles.slice(0, 15),
      recentJournalEntries,
      promptSummary: redactSecrets(lines.join('\n\n')),
      updatedAt: state.updatedAt,
    };
  }
}
