import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './cryptoVault.ts';

export type LiveStudioEventType =
  | 'project_create'
  | 'project_open'
  | 'file_create'
  | 'file_modify'
  | 'file_delete'
  | 'file_rename'
  | 'folder_create'
  | 'code_generation'
  | 'syntax_error'
  | 'compile_error'
  | 'typescript_error'
  | 'javascript_error'
  | 'react_error'
  | 'python_error'
  | 'dependency_issue'
  | 'install_operation'
  | 'runtime_error'
  | 'server_issue'
  | 'preview_error'
  | 'preview_update'
  | 'preview_invalidated'
  | 'validation_passed'
  | 'validation_failed'
  | 'communication_error'
  | 'agent_error'
  | 'warning'
  | 'timeout'
  | 'cancelled'
  | 'repair_attempt'
  | 'repair_success'
  | 'repair_failed'
  | 'repair_checkpoint'
  | 'repair_cycle'
  | 'restore'
  | 'rollback'
  | 'sync_conflict'
  | 'run_started'
  | 'run_completed'
  | 'test_run'
  | 'operation_ok';

export type LiveStudioSeverity = 'info' | 'warning' | 'error' | 'critical';

export interface LiveStudioJournalEntry {
  id: string;
  eventId?: string;
  sequence: number;
  ownerUid: string;
  timestamp: string;
  date: string;
  time: string;
  timezone: string;
  projectName: string;
  projectId?: string;
  projectPath?: string;
  sessionId?: string;
  runId?: string;
  executionId?: string;
  taskId?: string;
  module: string;
  file?: string;
  line?: number;
  column?: number;
  operationKind?: string;
  sha256?: string;
  previousSha256?: string;
  versionNumber?: number;
  source?: string;
  syncStatus?: string;
  type: LiveStudioEventType;
  severity: LiveStudioSeverity;
  agent?: string;
  provider?: string;
  model?: string;
  operation: string;
  description: string;
  originalError?: string;
  probableCause?: string;
  correctiveAction?: string;
  result?: string;
  durationMs?: number;
  status: 'ok' | 'warning' | 'error' | 'repaired' | 'pending' | 'cancelled';
  relatedEventIds?: string[];
  fingerprint?: string;
  dedupKey?: string;
}

export interface LiveStudioIncidentGroup {
  fingerprint: string;
  ownerUid: string;
  sampleType: LiveStudioEventType;
  sampleMessage: string;
  severity: LiveStudioSeverity;
  firstSeen: string;
  lastSeen: string;
  count: number;
  affectedProjects: string[];
  affectedFiles: string[];
  agents: string[];
  repairAttempts: number;
  successfulRepairs: number;
  status: 'open' | 'repairing' | 'resolved' | 'persistent';
  appliedFix?: string;
  entryIds: string[];
}

export interface RecordLiveStudioEventInput {
  eventId?: string;
  ownerUid?: string;
  projectName?: string;
  projectId?: string;
  projectPath?: string;
  sessionId?: string;
  runId?: string;
  executionId?: string;
  taskId?: string;
  module?: string;
  file?: string;
  line?: number;
  column?: number;
  operationKind?: string;
  sha256?: string;
  previousSha256?: string;
  versionNumber?: number;
  source?: string;
  syncStatus?: string;
  dedupKey?: string;
  dedupWindowMs?: number;
  skipDedup?: boolean;
  type: LiveStudioEventType;
  severity?: LiveStudioSeverity;
  agent?: string;
  provider?: string;
  model?: string;
  operation: string;
  description: string;
  originalError?: string;
  probableCause?: string;
  correctiveAction?: string;
  result?: string;
  durationMs?: number;
  status?: LiveStudioJournalEntry['status'];
  relatedEventIds?: string[];
}

const MAX_JOURNAL_ENTRIES = 1200;

function computeErrorFingerprint(type: LiveStudioEventType, errorText: string, file?: string): string {
  const normalizedErr = String(errorText || '')
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}t[\d:.z+-]+\b/gi, '<ts>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
  const normalizedFile = String(file || '').toLowerCase().trim();
  return crypto
    .createHash('sha256')
    .update(`${type}|${normalizedFile}|${normalizedErr}`, 'utf-8')
    .digest('hex')
    .slice(0, 16);
}

function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function safeClean(value?: string, max = 1200): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = redactSecrets(value.trim());
  return trimmed ? trimmed.slice(0, max) : undefined;
}

export class LiveStudioJournalStore {
  private readonly filePath?: string;
  private entries: LiveStudioJournalEntry[] = [];
  private sequence = 0;
  private listeners = new Set<(entry: LiveStudioJournalEntry) => void>();

  constructor(dataDir?: string) {
    if (dataDir) {
      this.filePath = path.join(path.resolve(dataDir), 'live-studio-journal.json');
      this.load();
    }
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as {
        sequence?: number;
        entries?: LiveStudioJournalEntry[];
      };
      if (typeof raw.sequence === 'number' && Number.isFinite(raw.sequence)) {
        this.sequence = raw.sequence;
      }
      if (Array.isArray(raw.entries)) {
        this.entries = raw.entries.slice(0, MAX_JOURNAL_ENTRIES);
      }
    } catch {
      this.entries = [];
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: 1, sequence: this.sequence, entries: this.entries }, null, 2),
        { encoding: 'utf-8', mode: 0o600 }
      );
      fs.renameSync(tmp, this.filePath);
    } catch {
      // keep in-memory state available without crashing caller
    }
  }

  subscribe(listener: (entry: LiveStudioJournalEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getLatestSequence(ownerUid?: string): number {
    const owner = ownerUid?.trim();
    if (!owner) return this.sequence;
    for (const e of this.entries) {
      if (e.ownerUid === owner) return e.sequence;
    }
    return 0;
  }

  record(input: RecordLiveStudioEventInput): LiveStudioJournalEntry {
    const nowDate = new Date();
    const timestamp = nowDate.toISOString();
    const timezone = defaultTimezone();
    const ownerUid = (input.ownerUid || 'local').trim() || 'local';

    const cleanEventId = safeClean(input.eventId, 128);
    if (cleanEventId) {
      const existingById = this.entries.find(
        (e) => e.ownerUid === ownerUid && e.eventId === cleanEventId
      );
      if (existingById) return existingById;
    }

    const effectiveDedupKey =
      safeClean(input.dedupKey, 240) ||
      (input.sha256 || input.file
        ? `${ownerUid}|${input.projectId || input.projectPath || ''}|${input.type}|${input.file || ''}|${input.sha256 || ''}|${input.runId || ''}|${input.operation}`
        : undefined);
    const dedupWindowMs = typeof input.dedupWindowMs === 'number' ? input.dedupWindowMs : 1200;
    if (!input.skipDedup && effectiveDedupKey && dedupWindowMs > 0) {
      const cutoffMs = nowDate.getTime() - dedupWindowMs;
      const dup = this.entries.find((e) => {
        if (e.ownerUid !== ownerUid) return false;
        if (e.dedupKey !== effectiveDedupKey) return false;
        const ts = Date.parse(e.timestamp);
        return Number.isFinite(ts) && ts >= cutoffMs;
      });
      if (dup) return dup;
    }

    const isErrorType =
      input.type.includes('error') ||
      input.type === 'dependency_issue' ||
      input.type === 'server_issue' ||
      input.type === 'timeout' ||
      input.type === 'validation_failed' ||
      input.type === 'repair_failed';
    const severity: LiveStudioSeverity =
      input.severity || (isErrorType ? 'error' : input.type === 'warning' || input.type === 'sync_conflict' ? 'warning' : 'info');
    const cleanErr = safeClean(input.originalError, 2400);
    const fingerprint =
      isErrorType || severity === 'warning' || input.type.startsWith('repair_')
        ? computeErrorFingerprint(input.type, cleanErr || input.description, input.file)
        : undefined;

    this.sequence += 1;
    const entry: LiveStudioJournalEntry = {
      id: `ls-${String(this.sequence).padStart(6, '0')}-${crypto.randomBytes(3).toString('hex')}`,
      ...(cleanEventId ? { eventId: cleanEventId } : {}),
      sequence: this.sequence,
      ownerUid,
      timestamp,
      date: timestamp.slice(0, 10),
      time: timestamp.slice(11, 23),
      timezone,
      projectName: safeClean(input.projectName, 160) || 'Sin proyecto',
      ...(input.projectId ? { projectId: safeClean(input.projectId, 128) } : {}),
      ...(input.projectPath ? { projectPath: safeClean(input.projectPath, 500) } : {}),
      ...(input.sessionId ? { sessionId: safeClean(input.sessionId, 128) } : {}),
      ...(input.runId ? { runId: safeClean(input.runId, 128) } : {}),
      ...(input.executionId ? { executionId: safeClean(input.executionId, 128) } : {}),
      ...(input.taskId ? { taskId: safeClean(input.taskId, 128) } : {}),
      module: safeClean(input.module, 80) || 'live_studio',
      ...(input.file ? { file: safeClean(input.file, 400) } : {}),
      ...(typeof input.line === 'number' ? { line: input.line } : {}),
      ...(typeof input.column === 'number' ? { column: input.column } : {}),
      ...(input.operationKind ? { operationKind: safeClean(input.operationKind, 60) } : {}),
      ...(input.sha256 ? { sha256: safeClean(input.sha256, 128) } : {}),
      ...(input.previousSha256 ? { previousSha256: safeClean(input.previousSha256, 128) } : {}),
      ...(typeof input.versionNumber === 'number' ? { versionNumber: input.versionNumber } : {}),
      ...(input.source ? { source: safeClean(input.source, 60) } : {}),
      ...(input.syncStatus ? { syncStatus: safeClean(input.syncStatus, 40) } : {}),
      ...(effectiveDedupKey ? { dedupKey: effectiveDedupKey } : {}),
      type: input.type,
      severity,
      ...(input.agent ? { agent: safeClean(input.agent, 120) } : {}),
      ...(input.provider ? { provider: safeClean(input.provider, 80) } : {}),
      ...(input.model ? { model: safeClean(input.model, 120) } : {}),
      operation: safeClean(input.operation, 160) || input.type,
      description: safeClean(input.description, 1600) || input.operation,
      ...(cleanErr ? { originalError: cleanErr } : {}),
      ...(input.probableCause ? { probableCause: safeClean(input.probableCause, 800) } : {}),
      ...(input.correctiveAction ? { correctiveAction: safeClean(input.correctiveAction, 800) } : {}),
      ...(input.result ? { result: safeClean(input.result, 1000) } : {}),
      ...(typeof input.durationMs === 'number' ? { durationMs: Math.max(0, Math.round(input.durationMs)) } : {}),
      status:
        input.status ||
        (input.type === 'repair_success'
          ? 'repaired'
          : isErrorType
            ? 'error'
            : input.type === 'warning' || input.type === 'sync_conflict'
              ? 'warning'
              : input.type === 'cancelled'
                ? 'cancelled'
                : 'ok'),
      ...(Array.isArray(input.relatedEventIds) && input.relatedEventIds.length > 0
        ? { relatedEventIds: input.relatedEventIds.slice(0, 20) }
        : {}),
      ...(fingerprint ? { fingerprint } : {}),
    };

    this.entries.unshift(entry);
    if (this.entries.length > MAX_JOURNAL_ENTRIES) {
      this.entries = this.entries.slice(0, MAX_JOURNAL_ENTRIES);
    }
    this.persist();
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(entry);
      } catch {
        // non-blocking subscriber error
      }
    }
    return entry;
  }

  list(filter?: {
    ownerUid?: string;
    projectId?: string;
    projectPath?: string;
    type?: LiveStudioEventType;
    severity?: LiveStudioSeverity;
    search?: string;
    limit?: number;
  }): LiveStudioJournalEntry[] {
    const owner = filter?.ownerUid?.trim();
    const needle = filter?.search?.trim().toLowerCase();
    const limit = Math.max(1, Math.min(500, filter?.limit || 120));
    const normProjectPath = filter?.projectPath ? path.resolve(filter.projectPath) : '';
    return this.entries
      .filter((e) => {
        if (owner && e.ownerUid !== owner) return false;
        if (filter?.projectId && e.projectId !== filter.projectId) return false;
        if (normProjectPath && e.projectPath && path.resolve(e.projectPath) !== normProjectPath) return false;
        if (filter?.type && e.type !== filter.type) return false;
        if (filter?.severity && e.severity !== filter.severity) return false;
        if (needle) {
          const hay = `${e.operation} ${e.description} ${e.file || ''} ${e.originalError || ''} ${e.projectName} ${e.agent || ''} ${e.runId || ''}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      })
      .slice(0, limit);
  }

  listSince(options: {
    ownerUid: string;
    afterSequence?: number;
    projectId?: string;
    projectPath?: string;
    limit?: number;
  }): LiveStudioJournalEntry[] {
    const owner = (options.ownerUid || 'local').trim() || 'local';
    const afterSeq = typeof options.afterSequence === 'number' && Number.isFinite(options.afterSequence)
      ? Math.max(0, options.afterSequence)
      : 0;
    const normPath = options.projectPath ? path.resolve(options.projectPath) : '';
    const limit = Math.max(1, Math.min(500, options.limit || 200));
    return this.entries
      .filter((e) => {
        if (e.ownerUid !== owner) return false;
        if (e.sequence <= afterSeq) return false;
        if (options.projectId && e.projectId && e.projectId !== options.projectId) return false;
        if (normPath && e.projectPath && path.resolve(e.projectPath) !== normPath) return false;
        return true;
      })
      .slice()
      .reverse()
      .slice(-limit);
  }

  listIncidentGroups(ownerUid?: string): LiveStudioIncidentGroup[] {
    const owner = ownerUid?.trim();
    const map = new Map<string, LiveStudioIncidentGroup>();
    const chronological = this.entries
      .filter((e) => (!owner || e.ownerUid === owner) && Boolean(e.fingerprint))
      .slice()
      .reverse();

    for (const entry of chronological) {
      const fp = entry.fingerprint!;
      let group = map.get(fp);
      if (!group) {
        group = {
          fingerprint: fp,
          ownerUid: entry.ownerUid,
          sampleType: entry.type,
          sampleMessage: entry.originalError || entry.description,
          severity: entry.severity,
          firstSeen: entry.timestamp,
          lastSeen: entry.timestamp,
          count: 0,
          affectedProjects: [],
          affectedFiles: [],
          agents: [],
          repairAttempts: 0,
          successfulRepairs: 0,
          status: 'open',
          entryIds: [],
        };
        map.set(fp, group);
      }
      group.lastSeen = entry.timestamp;
      group.count += 1;
      if (entry.projectName && !group.affectedProjects.includes(entry.projectName)) {
        group.affectedProjects.push(entry.projectName);
      }
      if (entry.file && !group.affectedFiles.includes(entry.file)) {
        group.affectedFiles.push(entry.file);
      }
      if (entry.agent && !group.agents.includes(entry.agent)) {
        group.agents.push(entry.agent);
      }
      if (entry.type === 'repair_attempt') {
        group.repairAttempts += 1;
        group.status = 'repairing';
      } else if (entry.type === 'repair_success' || entry.status === 'repaired') {
        group.repairAttempts += 1;
        group.successfulRepairs += 1;
        group.status = 'resolved';
        if (entry.correctiveAction) group.appliedFix = entry.correctiveAction;
      } else if (entry.type === 'repair_failed') {
        group.repairAttempts += 1;
        group.status = 'persistent';
      } else if (group.count >= 2 && group.status === 'open') {
        group.status = 'persistent';
      }
      group.entryIds.push(entry.id);
    }

    return Array.from(map.values()).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
  }
}
