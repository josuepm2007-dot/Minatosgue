import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  handleGatewayRequest,
  type GatewayEnv,
} from '../cloudflare/minato-backup-gateway/src/index.ts';
import {
  DEFAULT_BACKUP_BRANCH,
  DEFAULT_BACKUP_REPO,
  DEFAULT_BACKUP_SHARED_NAMESPACE,
} from '../server/persistence/gatewayConfig.ts';

const PROJECT_ID = 'gentle-scout-bc43l';
const BACKUP_REPO = DEFAULT_BACKUP_REPO;
const KID = 'm006-dryrun-kid';

function makeRs256KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
  return { privateKey, jwk: { ...jwk, kid: KID, alg: 'RS256', use: 'sig' } };
}

function signTestJwt(privateKey: crypto.KeyObject, uid: string, email = 'owner@example.com'): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      aud: PROJECT_ID,
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      sub: uid,
      email,
      email_verified: true,
      iat: now - 10,
      auth_time: now - 10,
      exp: now + 3600,
    })
  ).toString('base64url');
  const sig = crypto
    .sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey)
    .toString('base64url');
  return `${header}.${payload}.${sig}`;
}

function createFakeGateway(
  allowedEmail: string,
  jwk: { kty: string; n: string; e: string; kid: string; alg: string; use: string }
) {
  const files = new Map<string, Buffer>();
  const env: GatewayEnv = {
    GITHUB_BACKUP_TOKEN: 'ghp_mock_only_never_exposed',
    GITHUB_BACKUP_REPO: BACKUP_REPO,
    GITHUB_BACKUP_BRANCH: DEFAULT_BACKUP_BRANCH,
    FIREBASE_PROJECT_ID: PROJECT_ID,
    ALLOWED_EMAILS: allowedEmail,
    SHARED_NAMESPACE: DEFAULT_BACKUP_SHARED_NAMESPACE,
  };

  const mockGitHub: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length === 3 && req.method === 'GET') {
      return new Response(
        JSON.stringify({ full_name: BACKUP_REPO, private: true, archived: false }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (parts[3] === 'contents') {
      const targetPath = parts.slice(4).map(decodeURIComponent).join('/');
      if (req.method === 'PUT') {
        const body = (await req.json()) as { content: string };
        files.set(targetPath, Buffer.from(body.content, 'base64'));
        return new Response(JSON.stringify({ content: { path: targetPath } }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (req.method === 'GET') {
        const exact = files.get(targetPath);
        if (exact) {
          return new Response(
            JSON.stringify({
              encoding: 'base64',
              size: exact.length,
              sha: crypto.createHash('sha1').update(exact).digest('hex'),
              content: exact.toString('base64'),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
    }
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  };

  const fetchFn: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return handleGatewayRequest(req, env, { fetchFn: mockGitHub, jwksOverride: [jwk] });
  };

  return { fetchFn, files };
}

async function startTestApp(
  workspace: unknown,
  getSession: (req: express.Request) => { uid: string; emailVerified: boolean; email?: string } | undefined
) {
  const { createWorkspaceRouter } = await import('../server/routes/workspace.ts');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const sess = getSession(req);
    if (sess) {
      (req as express.Request & { minatoSession?: typeof sess }).minatoSession = sess;
    }
    next();
  });
  app.use('/api', createWorkspaceRouter(workspace as never));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('M-006 dry-run SHA-256 verification & isolation self-check', () => {
  let tempDataRoot = '';
  const ownerUid = 'uid-m006-owner-a';
  const ownerEmail = 'cuenta-a@example.com';

  beforeAll(() => {
    tempDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-m006-dryrun-'));
    process.env.MINATO_DATA_DIR = tempDataRoot;
    vi.resetModules();
  });

  afterAll(() => {
    delete process.env.MINATO_DATA_DIR;
    if (tempDataRoot && fs.existsSync(tempDataRoot)) {
      fs.rmSync(tempDataRoot, { recursive: true, force: true });
    }
  });

  it('verifies valid, corrupted, and missing remote backups in temp dirs without touching workspace and marks github_private verified', async () => {
    const { WorkspaceManager, WorkspaceProjectError } = await import('../server/workspace.ts');
    const { GitHubArtifactStore, buildProjectManifestSync } = await import(
      '../server/persistence/projectArtifactStore.ts'
    );
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, ownerUid, ownerEmail);
    const gw = createFakeGateway(ownerEmail, jwk);

    const remote = new GitHubArtifactStore({
      repo: BACKUP_REPO,
      branch: DEFAULT_BACKUP_BRANCH,
      gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
      sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
      authTokenProvider: () => jwt,
      fetchFn: gw.fetchFn,
    });

    const wm = new WorkspaceManager({ remoteArtifactStore: remote });
    const proj = wm.createStructuredProject({ name: 'Proyecto Prueba Seca', projectType: 'web' }, ownerUid);
    const originalMain = 'export const v = "original-local-intact";\n';
    const originalHelper = 'export const helper = (x: number) => x + 1;\n';
    wm.createFile('src/main.ts', originalMain, true, proj.path, undefined, ownerUid);
    wm.createFile('src/helper.ts', originalHelper, true, proj.path, undefined, ownerUid);

    const sourceDir = wm.getProjectRecord(proj.projectId, ownerUid)?.path as string;
    const versionId = 'v1-dryrun-test';
    const manifest = buildProjectManifestSync(sourceDir, {
      ownerUid,
      projectId: proj.projectId,
      versionId,
      versionNumber: 1,
      label: 'Respaldo inicial',
      summary: 'Prueba de verificación en seco',
      actorName: 'Tester',
      trigger: 'manual',
    });

    const putRes = await remote.putManifestAndFiles(ownerUid, manifest, sourceDir);
    expect(putRes.ok).toBe(true);

    // Simulate a fresh server restart/instance where github_private hasn't been verified yet
    const freshRemote = new GitHubArtifactStore({
      repo: BACKUP_REPO,
      branch: DEFAULT_BACKUP_BRANCH,
      gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
      sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
      authTokenProvider: () => jwt,
      fetchFn: gw.fetchFn,
    });
    const freshWm = new WorkspaceManager({ remoteArtifactStore: freshRemote });

    // Before dry-run, remote adapter is not marked verified yet
    expect(
      freshWm.getPersistenceSystemStatus().adapters.find((a) => a.id === 'github_private')?.verified
    ).toBe(false);

    // Modify local file slightly after backup to prove dry-run NEVER overwrites local files
    const localSentinel = 'export const v = "local-modified-sentinel";\n';
    fs.writeFileSync(path.join(sourceDir, 'src/main.ts'), localSentinel, 'utf8');

    // 1. Valid remote backup
    const okReport = await freshWm.dryRunVerifyRemoteVersion(ownerUid, proj.projectId, versionId);
    expect(okReport.ok).toBe(true);
    expect(okReport.status).toBe('verified');
    expect(okReport.nonDestructive).toBe(true);
    expect(okReport.tempCleaned).toBe(true);
    expect(okReport.treeHashMatch).toBe(true);
    expect(okReport.verifiedFileCount).toBe(manifest.files.length);
    expect(okReport.verifiedTotalBytes).toBe(manifest.totalBytes);
    expect(okReport.corruptedFiles).toHaveLength(0);
    expect(okReport.missingFiles).toHaveLength(0);
    expect(okReport.extraFiles).toHaveLength(0);
    expect(okReport.files.every((f) => f.matched)).toBe(true);

    // Local project file must remain untouched
    const mainAfterOk = fs.readFileSync(path.join(sourceDir, 'src/main.ts'), 'utf8');
    expect(mainAfterOk).toBe(localSentinel);

    // github_private adapter must now be verified
    expect(
      freshWm.getPersistenceSystemStatus().adapters.find((a) => a.id === 'github_private')?.verified
    ).toBe(true);

    // 2. Corrupted remote blob
    const mainEntry = manifest.files.find((f) => f.path === 'src/main.ts');
    expect(mainEntry).toBeDefined();
    const blobKey = Array.from(gw.files.keys()).find((k) => k.endsWith('/files/src/main.ts'));
    expect(blobKey).toBeDefined();
    const origBlob = gw.files.get(blobKey!)!;
    gw.files.set(blobKey!, Buffer.from('corrupted-bytes-for-m006'));

    const corruptedReport = await wm.dryRunVerifyRemoteVersion(ownerUid, proj.projectId, versionId);
    expect(corruptedReport.ok).toBe(false);
    expect(corruptedReport.status).toBe('corrupted');
    expect(corruptedReport.tempCleaned).toBe(true);
    expect(corruptedReport.corruptedFiles.length).toBeGreaterThanOrEqual(1);
    expect(fs.readFileSync(path.join(sourceDir, 'src/main.ts'), 'utf8')).toBe(localSentinel);

    // 3. Missing remote blob
    gw.files.delete(blobKey!);
    const missingReport = await wm.dryRunVerifyRemoteVersion(ownerUid, proj.projectId, versionId);
    expect(missingReport.ok).toBe(false);
    expect(missingReport.missingFiles.length).toBeGreaterThanOrEqual(1);
    expect(missingReport.tempCleaned).toBe(true);

    // Restore blob for cleanliness
    gw.files.set(blobKey!, origBlob);

    // 4. Path traversal guard
    await expect(
      wm.dryRunVerifyRemoteVersion(ownerUid, '../evil', versionId)
    ).rejects.toBeInstanceOf(WorkspaceProjectError);
    await expect(
      wm.dryRunVerifyRemoteVersion(ownerUid, proj.projectId, '../../etc')
    ).rejects.toBeInstanceOf(WorkspaceProjectError);
  });

  it('enforces auth, emailVerified, invalid IDs, and honest M-006 isolation self-check over Express routes', async () => {
    const { WorkspaceManager } = await import('../server/workspace.ts');
    const { GitHubArtifactStore, buildProjectManifestSync } = await import(
      '../server/persistence/projectArtifactStore.ts'
    );
    const { privateKey, jwk } = makeRs256KeyPair();
    const jwt = signTestJwt(privateKey, ownerUid, ownerEmail);
    const gw = createFakeGateway(ownerEmail, jwk);

    const remote = new GitHubArtifactStore({
      repo: BACKUP_REPO,
      branch: DEFAULT_BACKUP_BRANCH,
      gatewayUrl: 'https://minato-5-1-1.josue-pm2007.workers.dev',
      sharedNamespace: DEFAULT_BACKUP_SHARED_NAMESPACE,
      authTokenProvider: () => jwt,
      fetchFn: gw.fetchFn,
    });
    const wm = new WorkspaceManager({ remoteArtifactStore: remote });
    const proj = wm.createStructuredProject({ name: 'App Router M006', projectType: 'web' }, ownerUid);
    wm.createFile('index.html', '<h1>ok</h1>\n', true, proj.path, undefined, ownerUid);
    const sourceDir = wm.getProjectRecord(proj.projectId, ownerUid)?.path as string;
    const versionId = 'v1-route-check';
    const manifest = buildProjectManifestSync(sourceDir, {
      ownerUid,
      projectId: proj.projectId,
      versionId,
      versionNumber: 1,
      label: 'Ruta',
      summary: 'Prueba HTTP',
      actorName: 'Tester',
      trigger: 'manual',
    });
    await remote.putManifestAndFiles(ownerUid, manifest, sourceDir);

    const app = await startTestApp(wm, (req) => {
      const mode = req.header('x-test-session');
      if (mode === 'verified') return { uid: ownerUid, emailVerified: true, email: ownerEmail };
      if (mode === 'unverified') return { uid: ownerUid, emailVerified: false, email: ownerEmail };
      return undefined;
    });

    try {
      // Unauthenticated dry-run -> 401
      const r401 = await fetch(
        `${app.baseUrl}/api/workspace/persistence/remote-projects/${proj.projectId}/versions/${versionId}/dry-run-verify`,
        { method: 'POST' }
      );
      expect(r401.status).toBe(401);

      // Unverified email dry-run -> 403
      const r403 = await fetch(
        `${app.baseUrl}/api/workspace/persistence/remote-projects/${proj.projectId}/versions/${versionId}/dry-run-verify`,
        { method: 'POST', headers: { 'x-test-session': 'unverified' } }
      );
      expect(r403.status).toBe(403);

      // Invalid traversal ID -> 400
      const r400 = await fetch(
        `${app.baseUrl}/api/workspace/persistence/remote-projects/..%2Fevil/versions/${versionId}/dry-run-verify`,
        { method: 'POST', headers: { 'x-test-session': 'verified' } }
      );
      expect(r400.status).toBe(400);

      // Verified dry-run -> 200 and github_private.verified === true in systemStatus
      const r200 = await fetch(
        `${app.baseUrl}/api/workspace/persistence/remote-projects/${proj.projectId}/versions/${versionId}/dry-run-verify`,
        { method: 'POST', headers: { 'x-test-session': 'verified' } }
      );
      expect(r200.status).toBe(200);
      const dryJson = (await r200.json()) as {
        ok: boolean;
        tempCleaned: boolean;
        systemStatus: { adapters: Array<{ id: string; verified: boolean }> };
      };
      expect(dryJson.ok).toBe(true);
      expect(dryJson.tempCleaned).toBe(true);
      expect(
        dryJson.systemStatus.adapters.find((a) => a.id === 'github_private')?.verified
      ).toBe(true);

      // Unauthenticated isolation self-check -> 401
      const iso401 = await fetch(
        `${app.baseUrl}/api/workspace/persistence/isolation-self-check`,
        { method: 'POST' }
      );
      expect(iso401.status).toBe(401);

      // Authenticated isolation self-check -> 200, no PII/UID/JWT leaked
      const iso200 = await fetch(
        `${app.baseUrl}/api/workspace/persistence/isolation-self-check`,
        { method: 'POST', headers: { 'x-test-session': 'verified' } }
      );
      expect(iso200.status).toBe(200);
      const isoRaw = await iso200.text();
      expect(isoRaw).not.toContain(ownerUid);
      expect(isoRaw).not.toContain(ownerEmail);
      expect(isoRaw).not.toContain(jwt);

      const isoJson = JSON.parse(isoRaw) as {
        ok: boolean;
        accountTag: string;
        safeSnapshot: { version: string; accountTag: string; projectIds: string[] };
        checks: Array<{ id: string; status: string }>;
      };
      expect(isoJson.ok).toBe(true);
      expect(isoJson.accountTag).toMatch(/^[a-f0-9]{12}$/);
      expect(isoJson.safeSnapshot.version).toBe('m006-isolation-v1');
      expect(isoJson.safeSnapshot.accountTag).toBe(isoJson.accountTag);
      expect(isoJson.safeSnapshot.projectIds).toContain(proj.projectId);

      const byId = new Map(isoJson.checks.map((c) => [c.id, c.status]));
      expect(byId.get('session_identity')).toBe('ok');
      expect(byId.get('path_traversal_guard')).toBe('ok');
      expect(byId.get('cross_project_isolation')).toBe('ok');
      expect(byId.get('approval_token_guard')).toBe('ok');
      expect(byId.get('dual_account_comparison')).toBe('skipped');
    } finally {
      await app.close();
    }
  });
});
