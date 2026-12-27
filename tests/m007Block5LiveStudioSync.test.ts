import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorIntelligenceVault } from '../server/errorIntelligenceVault.ts';
import { UploadAnalyzerStore } from '../server/fileAnalyzer.ts';
import { LiveStudioJournalStore } from '../server/liveStudioJournal.ts';
import {
  LiveStudioSyncCoordinator,
  type LiveStudioValidationReport,
} from '../server/liveStudioSync.ts';
import { GlobalOrchestrator } from '../server/orchestrator.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { createGlobalChatRouter } from '../server/routes/globalChat.ts';
import { createLiveStudioRouter } from '../server/routes/liveStudio.ts';
import { createWorkspaceRouter } from '../server/routes/workspace.ts';
import {
  hashPayload,
  issueApprovalToken,
  issueSessionToken,
} from '../server/security.ts';
import { StudioStore } from '../server/studioStore.ts';
import { UsageTracker } from '../server/usageTracker.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import { previewBackendRunner } from '../server/capabilities/previewBackendRunner.ts';

interface TestHarness {
  dataDir: string;
  workspace: WorkspaceManager;
  journal: LiveStudioJournalStore;
  errorVault: ErrorIntelligenceVault;
  sync: LiveStudioSyncCoordinator;
  studioStore: StudioStore;
  orchestrator: GlobalOrchestrator;
  createdPaths: string[];
  app: express.Express;
  server: http.Server;
  baseUrl: string;
  cleanup: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function makePassingValidationReport(): LiveStudioValidationReport {
  return {
    ok: true,
    completenessIssues: [],
    crossModule: { ok: true, checkedFiles: 1, issues: [] },
    webgl: { isWebGLProject: false, checkedFiles: 0, findings: [] },
    dependencies: {
      declaredPackages: [],
      missingPackages: [],
      requiresInstallApproval: false,
      installCommand: '',
    },
    esbuildBundleOk: true,
    esbuildBundleError: '',
  };
}

function makeFailingValidationReport(message: string, file = 'src/App.tsx'): LiveStudioValidationReport {
  return {
    ok: false,
    completenessIssues: [{ file, issues: [message] }],
    crossModule: { ok: true, checkedFiles: 1, issues: [] },
    webgl: { isWebGLProject: false, checkedFiles: 0, findings: [] },
    dependencies: {
      declaredPackages: [],
      missingPackages: [],
      requiresInstallApproval: false,
      installCommand: '',
    },
    esbuildBundleOk: false,
    esbuildBundleError: message,
  };
}

async function createTestHarness(opts?: {
  validateProjectFn?: (ws: WorkspaceManager, root: string) => Promise<LiveStudioValidationReport>;
  coalesceDelayMs?: number;
}): Promise<TestHarness> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm007-b5-sync-'));
  const workspace = new WorkspaceManager();
  const journal = new LiveStudioJournalStore(dataDir);
  const errorVault = new ErrorIntelligenceVault(dataDir);
  const tracker = new UsageTracker(dataDir);
  const providers = new ProviderRegistry(tracker);
  const studioStore = new StudioStore(dataDir);
  const uploadStore = new UploadAnalyzerStore();
  const createdPaths: string[] = [];

  const sync = new LiveStudioSyncCoordinator({
    dataDir,
    workspace,
    journal,
    errorVault,
    validateProjectFn: opts?.validateProjectFn ?? (async () => makePassingValidationReport()),
    previewDebounceMs: opts?.coalesceDelayMs ?? 30,
  });

  workspace.setSyncCoordinator(sync);
  const orchestrator = new GlobalOrchestrator(
    providers,
    studioStore,
    workspace,
    uploadStore,
    tracker
  );
  orchestrator.setSyncCoordinator(sync);

  const app = express();
  app.use(express.json());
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

  app.use('/api', createWorkspaceRouter(workspace, undefined, sync));
  app.use('/api/live-studio', createLiveStudioRouter(workspace, undefined, undefined, sync));
  app.use(
    '/api',
    createGlobalChatRouter(studioStore, providers, orchestrator, undefined, undefined, undefined, sync)
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind test HTTP server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const cleanup = async () => {
    sync.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const p of createdPaths) {
      fs.rmSync(p, { recursive: true, force: true });
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);

  return {
    dataDir,
    workspace,
    journal,
    errorVault,
    sync,
    studioStore,
    orchestrator,
    createdPaths,
    app,
    server,
    baseUrl,
    cleanup,
  };
}

function createSampleProject(
  h: TestHarness,
  ownerUid: string,
  name = 'sync-demo-app'
) {
  const rec = h.workspace.createStructuredProject(
    {
      name,
      description: 'M-007 Block 5 Live Studio Sync test project',
      projectType: 'web',
      initialFiles: [
        {
          path: 'index.html',
          content: '<!doctype html><html><body><div id="root"></div><script type="module" src="./src/main.tsx"></script></body></html>',
        },
        {
          path: 'src/main.tsx',
          content: 'export const appTitle = "Minato Demo";\n',
        },
        {
          path: 'src/App.tsx',
          content: 'export function App() { return "OK"; }\n',
        },
        {
          path: 'package.json',
          content: JSON.stringify({ name, version: '1.0.0', dependencies: {} }, null, 2),
        },
      ],
    },
    ownerUid
  );
  h.createdPaths.push(rec.path);
  return rec;
}

describe('M-007 Block 5: Intelligent Sync Global Chat <-> Live Studio', () => {
  it('1. Records full correlation metadata & SHA-256 on file creation via WorkspaceManager', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_user_a';
    const rec = createSampleProject(h, owner);

    const content = 'export const created = true;\n';
    h.workspace.createFile(
      'src/newFeature.ts',
      content,
      true,
      rec.path,
      {
        projectId: rec.projectId,
        sessionId: 'sess-001',
        runId: 'run-001',
        executionId: 'exec-001',
        taskId: 'task-001',
        agentId: 'frontend-engineer',
        agentName: 'Frontend Engineer',
        source: 'chat_global',
      },
      owner
    );

    const state = h.sync.getSyncState(owner, rec.path, rec.projectId);
    expect(state).not.toBeNull();
    const fileRec = state!.updatedFiles.find((f) => f.path === 'src/newFeature.ts');
    expect(fileRec).toBeDefined();
    expect(fileRec!.operation).toBe('create');
    expect(fileRec!.sha256).toBe(sha256(content));
    expect(fileRec!.sessionId).toBe('sess-001');
    expect(fileRec!.runId).toBe('run-001');
    expect(fileRec!.executionId).toBe('exec-001');
    expect(fileRec!.taskId).toBe('task-001');
    expect(fileRec!.source).toBe('chat_global');
    expect(fileRec!.sequence).toBeGreaterThan(0);
    expect(state!.previewState).toBe('stale');

    const journalEntries = h.journal.list({ ownerUid: owner, projectId: rec.projectId, limit: 10 });
    expect(journalEntries.some((e) => e.file === 'src/newFeature.ts' && e.runId === 'run-001')).toBe(true);
  });

  it('2. Tracks previousSha256 and sha256 transitions on file modification', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_modify';
    const rec = createSampleProject(h, owner);
    const before = h.workspace.readFile('src/App.tsx', rec.path, owner);
    const after = 'export function App() { return "UPDATED_OK"; }\n';

    h.workspace.saveFile(
      'src/App.tsx',
      after,
      true,
      rec.path,
      {
        projectId: rec.projectId,
        sessionId: 'sess-mod',
        runId: 'run-mod',
        source: 'orchestrator',
      },
      owner
    );

    const state = h.sync.getSyncState(owner, rec.path, rec.projectId)!;
    const modRec = state.updatedFiles.find((f) => f.path === 'src/App.tsx');
    expect(modRec?.operation).toBe('modify');
    expect(modRec?.previousSha256).toBe(sha256(before));
    expect(modRec?.sha256).toBe(sha256(after));
  });

  it('3. Tracks folder creation, file rename, and authorized deletion in syncState & journal', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_structure';
    const rec = createSampleProject(h, owner);

    h.workspace.createFolder('src/components', true, rec.path, { projectId: rec.projectId }, owner);
    h.workspace.createFile('src/components/Temp.tsx', 'export const T = 1;', true, rec.path, { projectId: rec.projectId }, owner);
    h.workspace.renameEntry('src/components/Temp.tsx', 'src/components/Panel.tsx', true, rec.path, { projectId: rec.projectId }, owner);
    h.workspace.deleteEntry('src/components/Panel.tsx', true, rec.path, { projectId: rec.projectId }, owner);

    const entries = h.journal.list({ ownerUid: owner, projectId: rec.projectId, limit: 20 });
    expect(entries.some((e) => e.type === 'folder_create' && e.file === 'src/components')).toBe(true);
    expect(entries.some((e) => e.type === 'file_rename' && e.file === 'src/components/Panel.tsx')).toBe(true);
    expect(entries.some((e) => e.type === 'file_delete' && e.file === 'src/components/Panel.tsx')).toBe(true);
  });

  it('4. Rollback restores exact files and invalidates previewBuiltHash + sets previewState stale', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_rollback';
    const rec = createSampleProject(h, owner);
    const v1 = h.workspace.createProjectVersionSnapshot(
      rec.projectId,
      { label: 'stable-v1', summary: 'Stable snapshot', actorName: 'Usuario', trigger: 'manual' },
      owner
    );

    await h.sync.flushPreviewCoalesce(owner, rec.path, rec.projectId);
    const builtBefore = h.sync.getSyncState(owner, rec.path, rec.projectId)!;
    expect(builtBefore.previewBuiltHash).toBeDefined();
    expect(builtBefore.previewState).toBe('current');

    h.workspace.saveFile('src/App.tsx', 'export function App() { return "MUTATED"; }\n', true, rec.path, { projectId: rec.projectId }, owner);
    await h.sync.flushPreviewCoalesce(owner, rec.path, rec.projectId);

    const rb = await h.workspace.rollbackToVersionAsync(rec.path, v1.versionId, owner);
    expect(rb.restoredFiles).toBeGreaterThan(0);

    const afterRb = h.sync.getSyncState(owner, rec.path, rec.projectId)!;
    expect(afterRb.previewBuiltHash).toBeUndefined();
    expect(afterRb.previewState).toBe('stale');
    expect(afterRb.executionState).toBe('rolled_back');
    expect(afterRb.lastRollback?.versionId).toBe(v1.versionId);
    expect(h.workspace.readFile('src/App.tsx', rec.path, owner)).toContain('return "OK"');
  });

  it('5. Deduplicates duplicate events sharing eventId or dedupKey within dedup window', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_dedup';
    const rec = createSampleProject(h, owner);

    const e1 = h.journal.record({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      type: 'file_modify',
      severity: 'info',
      source: 'orchestrator',
      description: 'Edit A',
      file: 'src/App.tsx',
      eventId: 'evt-fixed-123',
      dedupKey: `${owner}:${rec.projectId}:src/App.tsx:mod`,
    });
    const e2 = h.journal.record({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      type: 'file_modify',
      severity: 'info',
      source: 'orchestrator',
      description: 'Edit A duplicate',
      file: 'src/App.tsx',
      eventId: 'evt-fixed-123',
      dedupKey: `${owner}:${rec.projectId}:src/App.tsx:mod`,
    });

    expect(e2.id).toBe(e1.id);
    expect(e2.sequence).toBe(e1.sequence);
  });

  it('6. Rejects out-of-order file versionNumber mutations cleanly', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_ooo_ver';
    const rec = createSampleProject(h, owner);

    const resHigh = h.sync.recordFileMutation({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      filePath: 'src/App.tsx',
      operation: 'modify',
      versionNumber: 5,
      source: 'orchestrator',
    });
    expect(resHigh.accepted).toBe(true);

    const resLow = h.sync.recordFileMutation({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      filePath: 'src/App.tsx',
      operation: 'modify',
      versionNumber: 2,
      source: 'orchestrator',
    });
    expect(resLow.accepted).toBe(false);
    expect(resLow.outOfOrder).toBe(true);
    expect(resLow.state.updatedFiles.find((f) => f.path === 'src/App.tsx')?.versionNumber).toBe(5);
  });

  it('7. Rejects stale expectedSequence mutations without corrupting state', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_ooo_seq';
    const rec = createSampleProject(h, owner);

    const first = h.sync.recordFileMutation({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      filePath: 'src/App.tsx',
      operation: 'modify',
      source: 'chat_global',
    });
    const seq1 = first.state.lastSequence;

    h.sync.recordFileMutation({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      filePath: 'src/main.tsx',
      operation: 'modify',
      source: 'chat_global',
    });

    const stale = h.sync.recordFileMutation({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      filePath: 'src/main.tsx',
      operation: 'modify',
      expectedSequence: seq1,
      source: 'chat_global',
    });
    expect(stale.accepted).toBe(false);
    expect(stale.outOfOrder).toBe(true);
  });

  it('8. Journal listSince returns strictly ordered entries after sequence cursor', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_listsince';
    const rec = createSampleProject(h, owner);

    const a = h.journal.record({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      type: 'file_create',
      severity: 'info',
      source: 'workspace',
      description: 'First',
      file: 'a.ts',
    });
    const b = h.journal.record({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      type: 'file_modify',
      severity: 'info',
      source: 'workspace',
      description: 'Second',
      file: 'b.ts',
    });
    const c = h.journal.record({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      type: 'file_modify',
      severity: 'info',
      source: 'workspace',
      description: 'Third',
      file: 'c.ts',
    });

    const missed = h.journal.listSince({
      ownerUid: owner,
      projectId: rec.projectId,
      afterSequence: a.sequence,
    });
    expect(missed.map((m) => m.sequence)).toEqual([b.sequence, c.sequence]);
  });

  it('9. Recovers persisted syncState, journal, and reconciles offline disk changes after restart', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_restart';
    const rec = createSampleProject(h, owner);

    h.workspace.saveFile('src/App.tsx', 'export function App() { return "V1"; }\n', true, rec.path, { projectId: rec.projectId }, owner);
    await h.sync.flushPreviewCoalesce(owner, rec.path, rec.projectId);
    const seqBefore = h.sync.getSyncState(owner, rec.path, rec.projectId)!.lastSequence;

    h.sync.dispose();
    fs.writeFileSync(
      path.join(rec.path, 'src/App.tsx'),
      'export function App() { return "OFFLINE_EDIT"; }\n',
      'utf8'
    );

    const journal2 = new LiveStudioJournalStore(h.dataDir);
    const sync2 = new LiveStudioSyncCoordinator({
      dataDir: h.dataDir,
      workspace: h.workspace,
      journal: journal2,
      errorVault: h.errorVault,
      validateProjectFn: async () => makePassingValidationReport(),
    });
    const recovered = sync2.getSyncState(owner, rec.path, rec.projectId)!;
    sync2.dispose();

    expect(recovered.lastSequence).toBeGreaterThanOrEqual(seqBefore);
    expect(recovered.previewState).toBe('stale');
    expect(recovered.syncStatus).toBe('DESACTUALIZADO');
  });

  it('10. Streams real-time SSE file_sync & rollback frames with sequence id', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_sse_live';
    const rec = createSampleProject(h, owner);

    const ac = new AbortController();
    const res = await fetch(
      `${h.baseUrl}/api/live-studio/events?projectPath=${encodeURIComponent(rec.path)}&projectId=${encodeURIComponent(rec.projectId)}`,
      { headers: { 'x-test-uid': owner }, signal: ac.signal }
    );
    expect(res.ok).toBe(true);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    await new Promise((r) => setTimeout(r, 40));
    h.workspace.saveFile('src/App.tsx', 'export function App() { return "SSE_LIVE"; }\n', true, rec.path, { projectId: rec.projectId }, owner);

    let collected = '';
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !collected.includes('"event":"file_sync"')) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>((r) =>
          setTimeout(() => r({ value: undefined, done: true }), 400)
        ),
      ]);
      if (chunk.value) collected += decoder.decode(chunk.value, { stream: true });
    }
    ac.abort();

    expect(collected).toContain('"event":"sync_state"');
    expect(collected).toContain('"event":"file_sync"');
    expect(collected).toContain('src/App.tsx');
    expect(collected).toMatch(/id:\s*\d+/);
  });

  it('11. Replays missed events via Last-Event-ID / ?afterSequence= without duplicating prior ones', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_sse_replay';
    const rec = createSampleProject(h, owner);

    h.workspace.saveFile('src/App.tsx', 'export const step = 1;\n', true, rec.path, { projectId: rec.projectId }, owner);
    const seqAfterOne = h.sync.getSyncState(owner, rec.path, rec.projectId)!.lastSequence;

    h.workspace.saveFile('src/main.tsx', 'export const step = 2;\n', true, rec.path, { projectId: rec.projectId }, owner);

    const ac = new AbortController();
    const res = await fetch(
      `${h.baseUrl}/api/live-studio/events?projectPath=${encodeURIComponent(rec.path)}&afterSequence=${seqAfterOne}`,
      { headers: { 'x-test-uid': owner }, signal: ac.signal }
    );
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let collected = '';
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !collected.includes('src/main.tsx')) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>((r) =>
          setTimeout(() => r({ value: undefined, done: true }), 300)
        ),
      ]);
      if (chunk.value) collected += decoder.decode(chunk.value, { stream: true });
    }
    ac.abort();

    expect(collected).toContain('replay_entry');
    expect(collected).toContain('src/main.tsx');
    expect(collected).not.toContain('"file":"src/App.tsx"');
  });

  it('12. Filters SSE frames strictly to requested project scope', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_sse_scope';
    const projA = createSampleProject(h, owner, 'proj-sse-a');
    const projB = createSampleProject(h, owner, 'proj-sse-b');

    const ac = new AbortController();
    const res = await fetch(
      `${h.baseUrl}/api/live-studio/events?projectPath=${encodeURIComponent(projA.path)}&projectId=${encodeURIComponent(projA.projectId)}`,
      { headers: { 'x-test-uid': owner }, signal: ac.signal }
    );
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    await new Promise((r) => setTimeout(r, 40));

    h.workspace.saveFile('src/App.tsx', 'export const onlyB = true;\n', true, projB.path, { projectId: projB.projectId }, owner);
    h.workspace.createFile('src/onlyA.ts', 'export const onlyA = true;\n', true, projA.path, { projectId: projA.projectId }, owner);

    let collected = '';
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !collected.includes('src/onlyA.ts')) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>((r) =>
          setTimeout(() => r({ value: undefined, done: true }), 300)
        ),
      ]);
      if (chunk.value) collected += decoder.decode(chunk.value, { stream: true });
    }
    ac.abort();

    expect(collected).toContain('src/onlyA.ts');
    expect(collected).not.toContain(projB.projectId);
  });

  it('13. Coalesces rapid multi-file bursts without spurious backend restarts on frontend edits', async () => {
    let validationRuns = 0;
    const h = await createTestHarness({
      coalesceDelayMs: 40,
      validateProjectFn: async () => {
        validationRuns += 1;
        return makePassingValidationReport();
      },
    });
    const owner = 'uid_b5_coalesce';
    const rec = createSampleProject(h, owner);

    h.workspace.saveFile('src/App.tsx', 'export const a = 1;\n', true, rec.path, { projectId: rec.projectId }, owner);
    h.workspace.saveFile('src/main.tsx', 'export const b = 2;\n', true, rec.path, { projectId: rec.projectId }, owner);
    h.workspace.createFile('src/styles.css', 'body { color: white; }\n', true, rec.path, { projectId: rec.projectId }, owner);

    await new Promise((r) => setTimeout(r, 150));
    const state = h.sync.getSyncState(owner, rec.path, rec.projectId)!;

    expect(validationRuns).toBe(1);
    expect(state.backendRestartCount).toBe(0);
    expect(state.pendingFiles).toEqual([]);
    expect(state.previewState).toBe('current');
    expect(state.syncStatus).toBe('SINCRONIZADO');
  });

  it('14. Restarts preview backend at most once per coalesced backend-edit burst only when running', async () => {
    const h = await createTestHarness({ coalesceDelayMs: 40 });
    const owner = 'uid_b5_backend_restart';
    const rec = createSampleProject(h, owner);
    h.workspace.createFile('server.ts', 'console.log("hi");\n', true, rec.path, { projectId: rec.projectId }, owner);
    await h.sync.flushPreviewCoalesce(owner, rec.path, rec.projectId);

    const stateStopped = h.sync.getSyncState(owner, rec.path, rec.projectId)!;
    expect(stateStopped.backendRestartCount).toBe(0);

    const origGetStatus = previewBackendRunner.getStatus.bind(previewBackendRunner);
    const origRestart = previewBackendRunner.restart.bind(previewBackendRunner);
    let restartCalls = 0;
    previewBackendRunner.getStatus = () => ({
      state: 'running',
      projectPath: rec.path,
      entryFile: 'server.ts',
      runtime: 'tsx',
      port: 3999,
      pid: 99999,
      isolationMode: 'sandboxed-loopback',
      usesWebSocket: false,
      requiresSecrets: false,
      missingSecretHints: [],
      logCount: 0,
    });
    previewBackendRunner.restart = async () => {
      restartCalls += 1;
      return previewBackendRunner.getStatus(owner, rec.path);
    };

    try {
      h.workspace.saveFile('server.ts', 'console.log("v2");\n', true, rec.path, { projectId: rec.projectId }, owner);
      h.workspace.createFile('server/api.ts', 'export const ok = 1;\n', true, rec.path, { projectId: rec.projectId }, owner);
      await new Promise((r) => setTimeout(r, 150));
      const stateRunning = h.sync.getSyncState(owner, rec.path, rec.projectId)!;
      expect(restartCalls).toBe(1);
      expect(stateRunning.backendRestartCount).toBe(1);
    } finally {
      previewBackendRunner.getStatus = origGetStatus;
      previewBackendRunner.restart = origRestart;
    }
  });

  it('15. Failed validation leaves previewState error and never updates previewBuiltHash', async () => {
    const h = await createTestHarness({
      validateProjectFn: async (_ws, _root) => makeFailingValidationReport('SyntaxError in App.tsx', 'src/App.tsx'),
    });
    const owner = 'uid_b5_fail_val';
    const rec = createSampleProject(h, owner);

    h.workspace.saveFile('src/App.tsx', 'export function App( { broken', true, rec.path, { projectId: rec.projectId }, owner);
    const state = await h.sync.flushPreviewCoalesce(owner, rec.path, rec.projectId);

    expect(state.compileState).toBe('failed');
    expect(state.previewState).toBe('error');
    expect(state.syncStatus).toBe('ERROR');
    expect(state.previewBuiltHash).toBeUndefined();
    expect(state.detectedErrors.some((e) => !e.resolved && e.message.includes('SyntaxError'))).toBe(true);
  });

  it('16. Passing validation promotes syncStatus SINCRONIZADO, updates previewBuiltHash, and resolves compile errors', async () => {
    let shouldFail = true;
    const h = await createTestHarness({
      validateProjectFn: async () =>
        shouldFail ? makeFailingValidationReport('Missing export', 'src/App.tsx') : makePassingValidationReport(),
    });
    const owner = 'uid_b5_recover_val';
    const rec = createSampleProject(h, owner);

    await h.sync.flushPreviewCoalesce(owner, rec.path, rec.projectId);
    expect(h.sync.getSyncState(owner, rec.path, rec.projectId)!.syncStatus).toBe('ERROR');

    shouldFail = false;
    h.workspace.saveFile('src/App.tsx', 'export function App() { return "FIXED"; }\n', true, rec.path, { projectId: rec.projectId }, owner);
    const fixedState = await h.sync.flushPreviewCoalesce(owner, rec.path, rec.projectId);

    expect(fixedState.compileState).toBe('passed');
    expect(fixedState.previewState).toBe('current');
    expect(fixedState.syncStatus).toBe('SINCRONIZADO');
    expect(fixedState.previewBuiltHash).toBe(fixedState.workspaceHash);
    expect(fixedState.detectedErrors.filter((e) => !e.resolved)).toHaveLength(0);
  });

  it('17. applyExecResult captures failed typecheck diagnostics and recovers on passing run', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_exec';
    const rec = createSampleProject(h, owner);

    const failState = h.sync.applyExecResult({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      action: 'typecheck',
      ok: false,
      output: 'TS2322: Type number is not string',
      issues: [{ file: 'src/App.tsx', line: 3, message: 'TS2322: Type number is not string', severity: 'error' }],
    });
    expect(failState.compileState).toBe('failed');
    expect(failState.executionState).toBe('failed');
    expect(failState.syncStatus).toBe('ERROR');
    expect(failState.detectedErrors.some((e) => e.source === 'typescript' && e.line === 3)).toBe(true);

    const passState = h.sync.applyExecResult({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      action: 'typecheck',
      ok: true,
      output: '0 errors',
      issues: [],
    });
    expect(passState.compileState).toBe('passed');
    expect(passState.executionState).toBe('passed');
    expect(passState.detectedErrors.filter((e) => !e.resolved && e.source === 'typescript')).toHaveLength(0);
  });

  it('18. Bidirectional runtime error capture updates ErrorVault, Journal, and Chat Global sync context', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_runtime';
    const rec = createSampleProject(h, owner);

    const res = await fetch(`${h.baseUrl}/api/live-studio/sync/runtime-error`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': owner },
      body: JSON.stringify({
        projectPath: rec.path,
        projectId: rec.projectId,
        source: 'runtime',
        category: 'uncaught_exception',
        severity: 'error',
        file: 'src/App.tsx',
        line: 12,
        message: 'TypeError: Cannot read properties of undefined (reading map)',
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      errorRecord: { incidentId?: string; message: string };
      syncState: { previewState: string; syncStatus: string };
    };
    expect(body.ok).toBe(true);
    expect(body.syncState.previewState).toBe('error');
    expect(body.syncState.syncStatus).toBe('ERROR');
    expect(body.errorRecord.incidentId).toBeTruthy();

    expect(
      h.errorVault.listPaged({ ownerUid: owner, projectId: rec.projectId, pageSize: 20 }).entries.length
    ).toBeGreaterThan(0);

    const ctxRes = await fetch(
      `${h.baseUrl}/api/global-chat/sync-context?projectPath=${encodeURIComponent(rec.path)}&projectId=${encodeURIComponent(rec.projectId)}`,
      { headers: { 'x-test-uid': owner } }
    );
    expect(ctxRes.status).toBe(200);
    const ctxBody = (await ctxRes.json()) as {
      ok: boolean;
      context: { unresolvedErrors: Array<{ message: string }>; promptSummary: string };
    };
    expect(ctxBody.context.unresolvedErrors.some((e) => e.message.includes('Cannot read properties'))).toBe(true);
    expect(ctxBody.context.promptSummary).toContain('Cannot read properties of undefined');
  });

  it('19. /api/global-chat/sync-context rejects mismatched session/project binding with 409', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_sess_mismatch';
    const projA = createSampleProject(h, owner, 'proj-chat-a');
    const projB = createSampleProject(h, owner, 'proj-chat-b');

    const sess = h.studioStore.upsertGlobalSession({
      ownerUid: owner,
      title: 'Session bound to A',
      selectedAgentIds: ['frontend-engineer'],
      projectId: projA.projectId,
      projectPath: projA.path,
      projectName: projA.name,
      projectBindingMode: 'update_project',
    });

    const res = await fetch(
      `${h.baseUrl}/api/global-chat/sync-context?projectPath=${encodeURIComponent(projB.path)}&projectId=${encodeURIComponent(projB.projectId)}&sessionId=${encodeURIComponent(sess.id)}`,
      { headers: { 'x-test-uid': owner } }
    );
    expect(res.status).toBe(409);
  });

  it('20. Orchestrator applyRunToWorkspace propagates session/run/task attribution into Live Studio sync', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_orch_apply';
    const rec = createSampleProject(h, owner);

    const sess = h.studioStore.upsertGlobalSession({
      ownerUid: owner,
      title: 'Orch sync session',
      selectedAgentIds: ['frontend-engineer'],
      projectId: rec.projectId,
      projectPath: rec.path,
      projectName: rec.name,
      projectBindingMode: 'update_project',
    });
    const run = {
      id: 'run_orch_sync_1',
      sessionId: sess.id,
      instruction: 'Crear componente Card',
      mode: 'rounds' as const,
      maxRounds: 1,
      freeModeOnly: false,
      orchestratorProvider: 'minato-test',
      orchestratorModel: 'test-model',
      status: 'completed' as const,
      createdAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 250,
      rounds: [
        {
          roundNumber: 1,
          orchestratorPlan: 'Crear componente Card',
          contradictions: [],
          synthesis: 'Card creado',
          executions: [
            {
              executionId: 'exec-fe-1',
              agentId: 'frontend-engineer',
              agentName: 'Frontend Engineer',
              role: 'developer' as const,
              specialty: 'Frontend UI',
              providerName: 'minato-test',
              modelId: 'test-model',
              status: 'completed' as const,
              task: 'Build card',
              round: 1,
              progress: 100,
              output: [
                '```minato-actions',
                JSON.stringify({
                  files: [
                    {
                      path: 'src/components/Card.tsx',
                      action: 'create',
                      content: 'export function Card({ title }: { title: string }) { return title; }\n',
                    },
                  ],
                }),
                '```',
              ].join('\n'),
              startedAt: new Date().toISOString(),
              finishedAt: new Date().toISOString(),
            },
          ],
        },
      ],
      finalSynthesis: '',
      liveNotes: [],
      projectId: rec.projectId,
      projectPath: rec.path,
    };
    h.studioStore.saveGlobalSessionRun(sess.id, run, owner);

    const applied = h.orchestrator.applyRunCodeToWorkspace({
      sessionId: sess.id,
      runId: run.id,
      projectPath: rec.path,
      projectId: rec.projectId,
      ownerUid: owner,
    });
    expect(applied.appliedFiles).toContain('src/components/Card.tsx');

    const syncState = h.sync.getSyncState(owner, rec.path, rec.projectId)!;
    const cardRecord = syncState.updatedFiles.find((f) => f.path === 'src/components/Card.tsx');
    expect(cardRecord).toBeDefined();
    expect(cardRecord!.runId).toBe(run.id);
    expect(cardRecord!.sessionId).toBe(sess.id);
    expect(cardRecord!.source).toBe('chat_global');
  });

  it('21. ProgressiveRepairEngine integration applies verified repair and updates syncState to accepted/current', async () => {
    const h = await createTestHarness({
      validateProjectFn: async (ws, root) => {
        const content = ws.readFile('src/App.tsx', root, 'uid_b5_repair_pass');
        return content.includes('BROKEN')
          ? makeFailingValidationReport('Broken render call', 'src/App.tsx')
          : makePassingValidationReport();
      },
    });
    const owner = 'uid_b5_repair_pass';
    const rec = createSampleProject(h, owner);
    h.workspace.saveFile('src/App.tsx', 'export function App() { return "BROKEN"; }\n', true, rec.path, { projectId: rec.projectId }, owner);
    await h.sync.flushPreviewCoalesce(owner, rec.path, rec.projectId);
    expect(h.sync.getSyncState(owner, rec.path, rec.projectId)!.syncStatus).toBe('ERROR');

    const outcome = await h.sync.runProgressiveRepairForLiveStudio({
      ownerUid: owner,
      projectPath: rec.path,
      projectId: rec.projectId,
      sessionId: 'sess-repair',
      runId: 'run-repair-1',
      executionId: 'exec-repair-1',
      allAgents: h.studioStore.listAgents(),
      executeRepair: async () => {
        h.workspace.saveFile(
          'src/App.tsx',
          'export function App() { return "REPAIRED_CLEAN"; }\n',
          true,
          rec.path,
          { projectId: rec.projectId, source: 'progressive_repair' },
          owner
        );
        return {
          touchedFiles: ['src/App.tsx'],
          notes: ['Reparado src/App.tsx limpiamente'],
        };
      },
    });

    expect(outcome.report.resolved).toBe(true);
    expect(outcome.report.acceptedCycles).toBeGreaterThanOrEqual(1);
    expect(outcome.syncState.activeRepair.status).toBe('accepted');
    expect(outcome.syncState.previewState).toBe('current');
    expect(outcome.syncState.syncStatus).toBe('SINCRONIZADO');
    expect(h.workspace.readFile('src/App.tsx', rec.path, owner)).toContain('REPAIRED_CLEAN');
  });

  it('22. ProgressiveRepairEngine integration rolls back regression via SHA-256 checkpoint', async () => {
    const h = await createTestHarness({
      validateProjectFn: async (ws, root) => {
        const content = ws.readFile('src/App.tsx', root, 'uid_b5_repair_rb');
        return content.includes('REGRESSION') || content.includes('BROKEN')
          ? makeFailingValidationReport('Critical failure', 'src/App.tsx')
          : makePassingValidationReport();
      },
    });
    const owner = 'uid_b5_repair_rb';
    const rec = createSampleProject(h, owner);
    const originalBroken = 'export function App() { return "BROKEN_BASELINE"; }\n';
    h.workspace.saveFile('src/App.tsx', originalBroken, true, rec.path, { projectId: rec.projectId }, owner);
    await h.sync.flushPreviewCoalesce(owner, rec.path, rec.projectId);

    const outcome = await h.sync.runProgressiveRepairForLiveStudio({
      ownerUid: owner,
      projectPath: rec.path,
      projectId: rec.projectId,
      runId: 'run-rb-1',
      allAgents: h.studioStore.listAgents(),
      limits: { maxRepairsPerRun: 1, maxConsecutiveNoProgress: 1 },
      executeRepair: async () => {
        h.workspace.saveFile(
          'src/App.tsx',
          'export function App() { return "REGRESSION_WORSE"; }\n',
          true,
          rec.path,
          { projectId: rec.projectId, source: 'progressive_repair' },
          owner
        );
        return {
          touchedFiles: ['src/App.tsx'],
          notes: ['Attempt that introduced regression'],
        };
      },
    });

    expect(outcome.report.resolved).toBe(false);
    expect(outcome.report.rolledBackCycles).toBeGreaterThanOrEqual(1);
    expect(h.workspace.readFile('src/App.tsx', rec.path, owner)).toBe(originalBroken);
    expect(outcome.syncState.syncStatus).not.toBe('SINCRONIZADO');
  });

  it('23. HTTP /api/workspace/file/save detects stale baseSha256 and returns 409 SYNC_CONFLICT without overwriting disk', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_conflict_save';
    const rec = createSampleProject(h, owner);

    const getRes = await fetch(
      `${h.baseUrl}/api/workspace/file?path=${encodeURIComponent('src/App.tsx')}&projectPath=${encodeURIComponent(rec.path)}`,
      { headers: { 'x-test-uid': owner } }
    );
    const fileInfo = (await getRes.json()) as { content: string; sha256: string };

    const agentContent = 'export function App() { return "AGENT_VERSION"; }\n';
    h.workspace.saveFile('src/App.tsx', agentContent, true, rec.path, { projectId: rec.projectId, source: 'chat_global' }, owner);

    const userContent = 'export function App() { return "USER_EDIT"; }\n';
    const token = issueApprovalToken('workspace_file_save', hashPayload({ path: 'src/App.tsx', content: userContent }));
    const saveRes = await fetch(`${h.baseUrl}/api/workspace/file/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': owner },
      body: JSON.stringify({
        path: 'src/App.tsx',
        content: userContent,
        baseSha256: fileInfo.sha256,
        projectPath: rec.path,
        projectId: rec.projectId,
        approvalToken: token,
      }),
    });

    expect(saveRes.status).toBe(409);
    const saveBody = (await saveRes.json()) as { code: string; conflict: { id: string; diskSha256: string } };
    expect(saveBody.code).toBe('SYNC_CONFLICT');
    expect(saveBody.conflict.diskSha256).toBe(sha256(agentContent));
    expect(h.workspace.readFile('src/App.tsx', rec.path, owner)).toBe(agentContent);
  });

  it('24. Resolve conflict with keep_disk clears unresolved conflict and preserves disk content', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_keep_disk';
    const rec = createSampleProject(h, owner);
    const diskContent = 'export function App() { return "DISK_WINNER"; }\n';
    h.workspace.saveFile('src/App.tsx', diskContent, true, rec.path, { projectId: rec.projectId }, owner);

    const det = h.sync.detectSaveConflict({
      ownerUid: owner,
      projectPath: rec.path,
      projectId: rec.projectId,
      filePath: 'src/App.tsx',
      clientContent: 'export function App() { return "STALE_CLIENT"; }\n',
      baseSha256: '0000stale',
      modifiedBy: 'chat_global',
    });
    expect(det.conflict).not.toBeNull();

    const res = await fetch(`${h.baseUrl}/api/live-studio/sync/resolve-conflict`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': owner },
      body: JSON.stringify({
        projectPath: rec.path,
        projectId: rec.projectId,
        conflictId: det.conflict!.id,
        resolution: 'keep_disk',
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { syncState: { conflicts: Array<{ resolved: boolean }> } };
    expect(body.syncState.conflicts.every((c) => c.resolved)).toBe(true);
    expect(h.workspace.readFile('src/App.tsx', rec.path, owner)).toBe(diskContent);
  });

  it('25. Resolve conflict with keep_local requires approval token and writes client version when approved', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_keep_local';
    const rec = createSampleProject(h, owner);
    const clientContent = 'export function App() { return "LOCAL_APPROVED"; }\n';

    const det = h.sync.detectSaveConflict({
      ownerUid: owner,
      projectPath: rec.path,
      projectId: rec.projectId,
      filePath: 'src/App.tsx',
      clientContent,
      baseSha256: '0000stale',
      modifiedBy: 'orchestrator',
    });
    const cid = det.conflict!.id;

    const unauth = await fetch(`${h.baseUrl}/api/live-studio/sync/resolve-conflict`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': owner },
      body: JSON.stringify({
        projectPath: rec.path,
        projectId: rec.projectId,
        conflictId: cid,
        resolution: 'keep_local',
      }),
    });
    expect(unauth.status).toBe(403);

    const token = issueApprovalToken('workspace_file_save', hashPayload({ path: 'src/App.tsx', content: clientContent }));
    const auth = await fetch(`${h.baseUrl}/api/live-studio/sync/resolve-conflict`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': owner },
      body: JSON.stringify({
        projectPath: rec.path,
        projectId: rec.projectId,
        conflictId: cid,
        resolution: 'keep_local',
        approvalToken: token,
      }),
    });
    expect(auth.status).toBe(200);
    expect(h.workspace.readFile('src/App.tsx', rec.path, owner)).toBe(clientContent);
  });

  it('26. Resolve conflict with merged saves mergedContent cleanly with valid approval token', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_merged';
    const rec = createSampleProject(h, owner);
    const det = h.sync.detectSaveConflict({
      ownerUid: owner,
      projectPath: rec.path,
      projectId: rec.projectId,
      filePath: 'src/App.tsx',
      clientContent: 'client',
      baseSha256: '0000stale',
      modifiedBy: 'orchestrator',
    });
    const mergedContent = 'export function App() { return "MERGED_BOTH"; }\n';
    const token = issueApprovalToken('workspace_file_save', hashPayload({ path: 'src/App.tsx', content: mergedContent }));

    const res = await fetch(`${h.baseUrl}/api/live-studio/sync/resolve-conflict`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': owner },
      body: JSON.stringify({
        projectPath: rec.path,
        projectId: rec.projectId,
        conflictId: det.conflict!.id,
        resolution: 'merged',
        mergedContent,
        approvalToken: token,
      }),
    });
    expect(res.status).toBe(200);
    expect(h.workspace.readFile('src/App.tsx', rec.path, owner)).toBe(mergedContent);
  });

  it('27. Rejects invalid approvalToken on HTTP /api/workspace/file/save with 403', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_token';
    const rec = createSampleProject(h, owner);

    const res = await fetch(`${h.baseUrl}/api/workspace/file/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': owner },
      body: JSON.stringify({
        path: 'src/App.tsx',
        content: 'hacked',
        projectPath: rec.path,
        approvalToken: 'invalid-token-value-12345',
      }),
    });
    expect(res.status).toBe(403);
  });

  it('28. Blocks path traversal outside project root on file/sync routes', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_traversal';
    const rec = createSampleProject(h, owner);
    const badPath = '../../etc/passwd';
    const token = issueApprovalToken('workspace_file_save', hashPayload({ path: badPath, content: 'x' }));

    const res = await fetch(`${h.baseUrl}/api/workspace/file/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': owner },
      body: JSON.stringify({
        path: badPath,
        content: 'x',
        projectPath: rec.path,
        approvalToken: token,
      }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it('29. Enforces M-001 cross-user isolation on sync state, SSE stream, runtime errors, and save', async () => {
    const h = await createTestHarness();
    const userA = 'uid_b5_iso_a';
    const userB = 'uid_b5_iso_b';
    const projA = createSampleProject(h, userA, 'iso-proj-a');

    const r1 = await fetch(
      `${h.baseUrl}/api/live-studio/sync/state?projectPath=${encodeURIComponent(projA.path)}&projectId=${encodeURIComponent(projA.projectId)}`,
      { headers: { 'x-test-uid': userB } }
    );
    expect(r1.status).toBe(403);

    const r2 = await fetch(
      `${h.baseUrl}/api/live-studio/events?projectPath=${encodeURIComponent(projA.path)}&projectId=${encodeURIComponent(projA.projectId)}`,
      { headers: { 'x-test-uid': userB } }
    );
    expect(r2.status).toBe(403);

    const r3 = await fetch(`${h.baseUrl}/api/live-studio/sync/runtime-error`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': userB },
      body: JSON.stringify({
        projectPath: projA.path,
        projectId: projA.projectId,
        message: 'Spoofed cross-user error',
      }),
    });
    expect(r3.status).toBe(403);

    const token = issueApprovalToken('workspace_file_save', hashPayload({ path: 'src/App.tsx', content: 'x' }));
    const r4 = await fetch(`${h.baseUrl}/api/workspace/file/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': userB },
      body: JSON.stringify({
        path: 'src/App.tsx',
        content: 'x',
        projectPath: projA.path,
        projectId: projA.projectId,
        approvalToken: token,
      }),
    });
    expect(r4.status).toBe(403);
  });

  it('30. Isolates sync state & journal cleanly across multiple projects owned by the same user', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_multi_proj';
    const p1 = createSampleProject(h, owner, 'multi-one');
    const p2 = createSampleProject(h, owner, 'multi-two');

    await h.sync.flushPreviewCoalesce(owner, p1.path, p1.projectId);
    await h.sync.flushPreviewCoalesce(owner, p2.path, p2.projectId);

    h.workspace.saveFile('src/App.tsx', 'export const p1Only = true;\n', true, p1.path, { projectId: p1.projectId }, owner);

    const state1 = h.sync.getSyncState(owner, p1.path, p1.projectId)!;
    const state2 = h.sync.getSyncState(owner, p2.path, p2.projectId)!;

    expect(state1.previewState).toBe('stale');
    expect(state2.previewState).toBe('current');
    expect(state1.updatedFiles.some((f) => f.path === 'src/App.tsx')).toBe(true);
    expect(h.journal.list({ ownerUid: owner, projectId: p2.projectId, limit: 20 }).every((e) => !e.description.includes('p1Only'))).toBe(true);
  });

  it('31. Redacts API keys and tokens in runtime error records, journal, and sync state persistence', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_redact';
    const rec = createSampleProject(h, owner);

    const fakeGoogle = ['AIza', 'SyDummySecretKeyValue1234567890abcdef'].join('');
    const fakeGithub = ['ghp_', 'abcdefghijklmnopqrstuvwxyz1234567890'].join('');

    h.sync.reportRuntimeError({
      ownerUid: owner,
      projectId: rec.projectId,
      projectPath: rec.path,
      source: 'runtime',
      message: `Fetch failed using key ${fakeGoogle}`,
      detail: `Header token ${fakeGithub}`,
    });

    const state = h.sync.getSyncState(owner, rec.path, rec.projectId)!;
    expect(JSON.stringify(state)).not.toContain(fakeGoogle);
    expect(JSON.stringify(state)).not.toContain(fakeGithub);

    const journalDisk = fs.readFileSync(path.join(h.dataDir, 'live-studio-journal.json'), 'utf8');
    expect(journalDisk).not.toContain(fakeGoogle);
    expect(journalDisk).not.toContain(fakeGithub);

    const ctx = h.sync.getChatGlobalSyncContext({ ownerUid: owner, projectPath: rec.path, projectId: rec.projectId });
    expect(ctx?.promptSummary).not.toContain(fakeGoogle);
  });

  it('32. GET /api/workspace/file returns exact sha256 and POST /api/live-studio/sync/flush validates coalesced edits', async () => {
    const h = await createTestHarness();
    const owner = 'uid_b5_flush_sha';
    const rec = createSampleProject(h, owner);

    const updated = 'export function App() { return "FLUSH_VERIFIED"; }\n';
    h.workspace.saveFile('src/App.tsx', updated, true, rec.path, { projectId: rec.projectId }, owner);

    const fileRes = await fetch(
      `${h.baseUrl}/api/workspace/file?path=${encodeURIComponent('src/App.tsx')}&projectPath=${encodeURIComponent(rec.path)}`,
      { headers: { 'x-test-uid': owner } }
    );
    expect(fileRes.status).toBe(200);
    const fileJson = (await fileRes.json()) as { content: string; sha256: string };
    expect(fileJson.sha256).toBe(sha256(updated));

    const flushRes = await fetch(`${h.baseUrl}/api/live-studio/sync/flush`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': owner },
      body: JSON.stringify({ projectPath: rec.path, projectId: rec.projectId }),
    });
    expect(flushRes.status).toBe(200);
    const flushJson = (await flushRes.json()) as { ok: boolean; syncState: { previewState: string; syncStatus: string } };
    expect(flushJson.ok).toBe(true);
    expect(flushJson.syncState.previewState).toBe('current');
    expect(flushJson.syncState.syncStatus).toBe('SINCRONIZADO');
  });
});
