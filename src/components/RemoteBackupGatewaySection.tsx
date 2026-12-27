import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Cloud,
  Copy,
  DatabaseBackup,
  FileCheck2,
  FolderGit2,
  Loader2,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { auth } from '../firebase';
import { listUserProjects } from '../services/firestoreStore';
import { apiFetch, exchangeFirebaseIdToken, readJsonResponse } from '../utils/http';

interface GatewayConfigSnapshot {
  configured: boolean;
  gatewayUrl: string;
  repo: string;
  branch: string;
  sharedNamespace: string;
  mode: 'gateway' | 'direct_pat' | 'unconfigured';
  sources: {
    gatewayUrl: 'env' | 'default' | 'unset';
    repo: 'env' | 'default' | 'unset';
    branch: 'env' | 'default';
    sharedNamespace: 'env' | 'default';
  };
  deleteSupportedByGateway: false;
  firebaseSessionActive: boolean;
  firebaseEmailVerified: boolean;
  firebaseTokenCached: boolean;
}

interface AdapterStatusSnapshot {
  id: 'local_cas' | 'github_private';
  name: string;
  kind: 'local_cas' | 'github_private';
  configured: boolean;
  available: boolean;
  verified: boolean;
  lastError?: string | null;
}

interface PersistenceSummarySnapshot {
  adapters?: AdapterStatusSnapshot[];
  remoteConfigured: boolean;
  remoteStateCode: string;
  pendingBackups: number;
  failedBackups: number;
  ephemeralContainerWarning: boolean;
  lastStoreError: string | null;
}

interface RemoteVersionManifestSummary {
  versionId: string;
  versionNumber?: number;
  label?: string;
  summary?: string;
  createdAt?: string;
  fileCount: number;
  totalBytes: number;
  treeHash: string;
  complete: boolean;
}

interface DryRunVerifyReport {
  ok: boolean;
  status: 'verified' | 'missing' | 'partial' | 'corrupted' | 'unconfigured' | 'failed';
  projectId: string;
  versionId: string;
  executedAt: string;
  durationMs: number;
  nonDestructive: true;
  tempCleaned: boolean;
  expectedFileCount: number;
  verifiedFileCount: number;
  expectedTotalBytes: number;
  verifiedTotalBytes: number;
  expectedTreeHash: string;
  actualTreeHash: string;
  treeHashMatch: boolean;
  missingFiles: string[];
  corruptedFiles: Array<{ path: string; expectedSha256: string; actualSha256: string }>;
  extraFiles: string[];
  files: Array<{
    path: string;
    expectedSize: number;
    actualSize: number | null;
    expectedSha256: string;
    actualSha256: string | null;
    matched: boolean;
  }>;
  detail: string;
  systemStatus?: PersistenceSummarySnapshot;
}

interface IsolationSelfCheckCheck {
  id: string;
  label: string;
  status: 'ok' | 'failed' | 'skipped' | 'blocked_by_design';
  detail: string;
}

interface IsolationSafeSnapshot {
  version: 'm006-isolation-v1';
  accountTag: string;
  emailVerified: boolean;
  projectIds: string[];
  generatedAt: string;
}

interface IsolationSelfCheckReport {
  ok: boolean;
  executedAt: string;
  accountTag: string;
  emailVerified: boolean;
  firebaseTokenCached: boolean;
  ownedProjectCount: number;
  ownedProjectIds: string[];
  safeSnapshot: IsolationSafeSnapshot;
  checks: IsolationSelfCheckCheck[];
}

interface DualAccountComparison {
  status: 'passed' | 'conflict' | 'invalid';
  summary: string;
  accountATag?: string;
  accountBTag?: string;
  distinctAccounts?: boolean;
  overlappingProjectIds?: string[];
}

interface DiagnosticStep {
  id: string;
  label: string;
  status: 'ok' | 'failed' | 'skipped' | 'blocked_by_design';
  httpStatus: number | null;
  detail: string;
  durationMs?: number;
}

interface GatewayDiagnosticResult {
  ok: boolean;
  diagnosticId: string;
  executedAt: string;
  gatewayUrl: string;
  repo: string;
  branch: string;
  sharedNamespace: string;
  diagnosticPath: string | null;
  expectedSha256: string | null;
  actualSha256: string | null;
  sha256Match: boolean | null;
  repoPrivate: boolean | null;
  repoArchived: boolean | null;
  cleanup: {
    attempted: false;
    methodAllowed: false;
    status: 'not_needed' | 'manual_required';
    path: string | null;
    note: string;
  };
  steps: DiagnosticStep[];
}

interface E2EStepResult {
  step: string;
  label: string;
  status: 'ok' | 'failed' | 'skipped' | 'blocked_by_design';
  detail: string;
  durationMs?: number;
}

interface BackupE2ETestResult {
  ok: boolean;
  testProjectId: string;
  executedAt: string;
  remoteBasePath: string;
  v1: { versionId: string; fileCount: number; treeHash: string } | null;
  v2: { versionId: string; fileCount: number; treeHash: string } | null;
  restoredV2Match: boolean;
  restoredV1Match: boolean;
  restoredExecutionOutput: string | null;
  restoredExecutionOk: boolean;
  localWipedSimulated: boolean;
  cleanup: {
    localTempCleaned: boolean;
    remoteCleanupStatus: 'manual_required' | 'not_needed';
    remotePath: string;
    note: string;
  };
  steps: E2EStepResult[];
}

interface InitialRemoteSyncReport {
  ok: boolean;
  executedAt: string;
  ownerUid: string;
  dataRoot: string;
  remoteConfigured: boolean;
  dryRun: boolean;
  localProjectsFound: number;
  realProjectsFound: number;
  projectsBackedUp: number;
  projectsAlreadySynced: number;
  filesSynced: number;
  versionsBackedUp: string[];
  versionsAlreadyVerified: string[];
  skippedProjects: Array<{ projectId: string; name?: string; reason: string; detail: string }>;
  errors: Array<{ projectId: string; versionId?: string; message: string }>;
  remoteVerification: Array<{
    projectId: string;
    versionId: string;
    ok: boolean;
    status: string;
    checkedFiles: number;
    treeHash: string;
    detail: string;
  }>;
  systemStatus?: PersistenceSummarySnapshot;
}

interface LocatedProjectItem {
  projectId: string;
  name: string;
  ownerUid: string;
  recordedPath: string | null;
  firestoreVersionCount: number;
  realLocation: string;
  fileCount: number;
  hasSourceCode: boolean;
  classification: 'recoverable' | 'metadata_only';
  recommendedSource: string;
  localDirPath: string | null;
  localIsStubOnly: boolean;
  casVersionCount: number;
  legacyVersionCount: number;
  backupFileCount: number;
  zipCandidateCount: number;
  remoteVersionCount: number;
  remoteVersions: string[];
  availableVersionIds: string[];
}

interface ProjectLocateReport {
  ok: boolean;
  auditedAt: string;
  ownerUid: string;
  firestoreProjectsCount: number;
  recoverableCount: number;
  metadataOnlyCount: number;
  backedUpInGitHubCount: number;
  remoteQueried: boolean;
  remoteListError: string | null;
  projects: LocatedProjectItem[];
}

interface RemoteBackupGatewaySectionProps {
  cloudUserEmail: string | null;
}

export function RemoteBackupGatewaySection({
  cloudUserEmail,
}: RemoteBackupGatewaySectionProps) {
  const [config, setConfig] = useState<GatewayConfigSnapshot | null>(null);
  const [summary, setSummary] = useState<PersistenceSummarySnapshot | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [running, setRunning] = useState(false);
  const [runningE2E, setRunningE2E] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [syncingExisting, setSyncingExisting] = useState(false);
  const [locatingProjects, setLocatingProjects] = useState(false);
  const [recoveringId, setRecoveringId] = useState<string | null>(null);
  const [loadingRemoteList, setLoadingRemoteList] = useState(false);
  const [remoteProjects, setRemoteProjects] = useState<string[] | null>(null);
  const [flushNotice, setFlushNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<GatewayDiagnosticResult | null>(null);
  const [e2eResult, setE2eResult] = useState<BackupE2ETestResult | null>(null);
  const [syncReport, setSyncReport] = useState<InitialRemoteSyncReport | null>(null);
  const [locateReport, setLocateReport] = useState<ProjectLocateReport | null>(null);
  const [verifyingAll, setVerifyingAll] = useState(false);
  const [selectedRemoteProject, setSelectedRemoteProject] = useState<string | null>(null);
  const [loadingVersionsFor, setLoadingVersionsFor] = useState<string | null>(null);
  const [remoteVersions, setRemoteVersions] = useState<RemoteVersionManifestSummary[]>([]);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [dryRunningKey, setDryRunningKey] = useState<string | null>(null);
  const [dryRunReport, setDryRunReport] = useState<DryRunVerifyReport | null>(null);
  const [runningSelfCheck, setRunningSelfCheck] = useState(false);
  const [selfCheckReport, setSelfCheckReport] = useState<IsolationSelfCheckReport | null>(null);
  const [selfCheckError, setSelfCheckError] = useState<string | null>(null);
  const [copiedSnapshot, setCopiedSnapshot] = useState(false);
  const [accountBSnapshotText, setAccountBSnapshotText] = useState('');
  const [accountComparison, setAccountComparison] = useState<DualAccountComparison | null>(null);

  const ensureBackendFirebaseToken = useCallback(async () => {
    if (!auth.currentUser) return false;
    const token = await auth.currentUser.getIdToken(false);
    await exchangeFirebaseIdToken(token);
    return true;
  }, []);

  const loadConfig = useCallback(async () => {
    setLoadingConfig(true);
    setError(null);
    try {
      const [cfgRes, sumRes] = await Promise.all([
        apiFetch('/api/workspace/persistence/gateway/config', { method: 'GET' }),
        apiFetch('/api/workspace/persistence/status', { method: 'GET' }),
      ]);
      if (cfgRes.ok) {
        setConfig(await readJsonResponse<GatewayConfigSnapshot>(cfgRes));
      } else {
        const errData = await readJsonResponse<{ error?: string }>(cfgRes).catch(() => ({
          error: undefined,
        }));
        setError(
          errData?.error ||
            `No se pudo leer la configuración de la pasarela (HTTP ${cfgRes.status}).`
        );
      }
      if (sumRes.ok) {
        setSummary(await readJsonResponse<PersistenceSummarySnapshot>(sumRes));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingConfig(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig, cloudUserEmail]);

  const handleRunDiagnostic = async () => {
    setRunning(true);
    setError(null);
    try {
      const execute = () =>
        apiFetch('/api/workspace/persistence/gateway/diagnostic', { method: 'POST' });

      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      if (!res.ok) {
        const errData = await readJsonResponse<{ error?: string }>(res).catch(() => ({
          error: undefined,
        }));
        setError(
          errData?.error ||
            `No se pudo ejecutar la prueba de la pasarela (HTTP ${res.status}).`
        );
        return;
      }

      let data = await readJsonResponse<GatewayDiagnosticResult>(res);
      const tokenUnavailable = data.steps.some(
        (s) =>
          s.id === 'firebase_auth' &&
          s.status === 'failed' &&
          s.detail.includes('FIREBASE_TOKEN_UNAVAILABLE')
      );
      if (tokenUnavailable && (await ensureBackendFirebaseToken())) {
        const retryRes = await execute();
        if (retryRes.ok) data = await readJsonResponse<GatewayDiagnosticResult>(retryRes);
      }

      setResult(data);
      void loadConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleRunE2ETest = async () => {
    setRunningE2E(true);
    setError(null);
    try {
      const execute = () =>
        apiFetch('/api/workspace/persistence/gateway/e2e-test', { method: 'POST' });
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      if (!res.ok) {
        const errData = await readJsonResponse<{ error?: string }>(res).catch(() => ({
          error: undefined,
        }));
        setError(
          errData?.error ||
            `No se pudo ejecutar la prueba integral de respaldo y restauración (HTTP ${res.status}).`
        );
        return;
      }
      let data = await readJsonResponse<BackupE2ETestResult>(res);
      const tokenUnavailable = data.steps.some(
        (s) => s.step === 'auth' && s.detail.includes('FIREBASE_TOKEN_UNAVAILABLE')
      );
      if (tokenUnavailable && (await ensureBackendFirebaseToken())) {
        const retryRes = await execute();
        if (retryRes.ok) data = await readJsonResponse<BackupE2ETestResult>(retryRes);
      }
      setE2eResult(data);
      void loadConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningE2E(false);
    }
  };

  const handleFlushPending = async () => {
    setFlushing(true);
    setFlushNotice(null);
    setError(null);
    try {
      const execute = () =>
        apiFetch('/api/workspace/persistence/flush', { method: 'POST' });
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      const data = await readJsonResponse<{
        result?: { processed: number; succeeded: number; failed: number };
        systemStatus?: PersistenceSummarySnapshot;
        error?: string;
      }>(res);
      if (!res.ok) {
        setError(data?.error || `No se pudo sincronizar pendientes (HTTP ${res.status}).`);
        return;
      }
      if (data.systemStatus) setSummary(data.systemStatus);
      const r = data.result;
      setFlushNotice(
        r
          ? `Sincronización: ${r.processed} procesado(s), ${r.succeeded} verificado(s), ${r.failed} con error.`
          : 'Sincronización completada.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFlushing(false);
    }
  };

  const handleSyncExistingProjects = async (dryRun = false) => {
    setSyncingExisting(true);
    setError(null);
    try {
      const execute = () =>
        apiFetch('/api/workspace/persistence/sync-existing', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dryRun }),
        });
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      const data = await readJsonResponse<InitialRemoteSyncReport & { error?: string }>(res);
      if (!res.ok) {
        setError(data?.error || `No se pudo sincronizar proyectos existentes (HTTP ${res.status}).`);
        return;
      }
      const tokenUnavailable = data.errors?.some((e) =>
        /AUTH_REQUIRED|FIREBASE_TOKEN_UNAVAILABLE/i.test(e.message)
      );
      if (tokenUnavailable && (await ensureBackendFirebaseToken())) {
        const retryRes = await execute();
        if (retryRes.ok) {
          const retryData = await readJsonResponse<InitialRemoteSyncReport>(retryRes);
          setSyncReport(retryData);
          if (retryData.systemStatus) setSummary(retryData.systemStatus);
          void loadConfig();
          if (!dryRun) void handleLoadRemoteProjects();
          return;
        }
      }
      setSyncReport(data);
      if (data.systemStatus) setSummary(data.systemStatus);
      void loadConfig();
      if (!dryRun) void handleLoadRemoteProjects();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingExisting(false);
    }
  };

  const handleLocateFirestoreProjects = async () => {
    setLocatingProjects(true);
    setError(null);
    setFlushNotice(null);
    try {
      const uid = auth.currentUser?.uid;
      if (!uid) {
        setError('Inicia sesión con tu cuenta de Google para auditar tus proyectos en Firestore.');
        return;
      }
      const fsProjects = await listUserProjects(uid);
      const execute = () =>
        apiFetch('/api/workspace/persistence/locate-projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projects: fsProjects.map((p) => ({
              projectId: p.projectId,
              name: p.name,
              path: p.path,
              versionCount: p.versionCount || 0,
            })),
          }),
        });
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      const data = await readJsonResponse<ProjectLocateReport & { error?: string }>(res);
      if (!res.ok) {
        setError(data?.error || `No se pudo auditar la ubicación de proyectos (HTTP ${res.status}).`);
        return;
      }
      setLocateReport(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLocatingProjects(false);
    }
  };

  const handleRecoverAndBackupProject = async (item: LocatedProjectItem) => {
    setRecoveringId(item.projectId);
    setError(null);
    setFlushNotice(null);
    try {
      const recRes = await apiFetch('/api/workspace/projects/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: item.projectId,
          name: item.name,
          preferredSource: item.recommendedSource,
        }),
      });
      if (!recRes.ok) {
        const errData = await readJsonResponse<{ error?: string }>(recRes).catch(() => ({
          error: undefined,
        }));
        setError(errData?.error || `No se pudo recuperar ${item.name} (HTTP ${recRes.status}).`);
        return;
      }
      const bakRes = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(item.projectId)}/backup`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            label: 'Respaldo tras recuperación',
            summary: `Transferencia verificada desde ${item.recommendedSource} hacia CAS y GitHub privado.`,
          }),
        }
      );
      if (!bakRes.ok) {
        const errData = await readJsonResponse<{ error?: string }>(bakRes).catch(() => ({
          error: undefined,
        }));
        setError(
          errData?.error || `Recuperado localmente, pero falló el respaldo remoto de ${item.name}.`
        );
      } else {
        setFlushNotice(`Proyecto "${item.name}" recuperado y transferido a CAS/GitHub.`);
      }
      void handleLocateFirestoreProjects();
      void loadConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRecoveringId(null);
    }
  };

  const handleLoadRemoteProjects = async () => {
    setLoadingRemoteList(true);
    setError(null);
    try {
      const execute = () =>
        apiFetch('/api/workspace/persistence/remote-projects', { method: 'GET' });
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      const data = await readJsonResponse<{ projects?: string[]; error?: string }>(res);
      if (!res.ok) {
        setError(data?.error || `No se pudieron listar proyectos remotos (HTTP ${res.status}).`);
        return;
      }
      setRemoteProjects(data.projects || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingRemoteList(false);
    }
  };

  const handleVerifyGatewayAndBackups = async () => {
    setVerifyingAll(true);
    setError(null);
    setFlushNotice(null);
    try {
      const fetchBundle = () =>
        Promise.all([
          apiFetch('/api/workspace/persistence/gateway/config', { method: 'GET' }),
          apiFetch('/api/workspace/persistence/status', { method: 'GET' }),
          apiFetch('/api/workspace/persistence/remote-projects', { method: 'GET' }),
        ]);

      let [cfgRes, sumRes, remRes] = await fetchBundle();
      if (
        (cfgRes.status === 401 || sumRes.status === 401 || remRes.status === 401) &&
        (await ensureBackendFirebaseToken())
      ) {
        [cfgRes, sumRes, remRes] = await fetchBundle();
      }

      if (cfgRes.ok) {
        setConfig(await readJsonResponse<GatewayConfigSnapshot>(cfgRes));
      } else {
        const errData = await readJsonResponse<{ error?: string }>(cfgRes).catch(() => ({
          error: undefined,
        }));
        setError(
          errData?.error ||
            `No se pudo verificar la pasarela (HTTP ${cfgRes.status}).`
        );
      }
      if (sumRes.ok) {
        setSummary(await readJsonResponse<PersistenceSummarySnapshot>(sumRes));
      }
      if (remRes.ok) {
        const remData = await readJsonResponse<{ projects?: string[] }>(remRes);
        const list = remData.projects || [];
        setRemoteProjects(list);
        setFlushNotice(
          `Pasarela consultada correctamente. ${list.length} proyecto(s) remoto(s) detectado(s) en GitHub privado.`
        );
      } else {
        const errData = await readJsonResponse<{ error?: string }>(remRes).catch(() => ({
          error: undefined,
        }));
        setError(
          errData?.error ||
            `No se pudieron listar los respaldos remotos (HTTP ${remRes.status}).`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifyingAll(false);
    }
  };

  const handleLoadProjectVersions = async (projectId: string) => {
    setSelectedRemoteProject(projectId);
    setLoadingVersionsFor(projectId);
    setVersionsError(null);
    setRemoteVersions([]);
    setDryRunReport(null);
    try {
      const execute = () =>
        apiFetch(
          `/api/workspace/persistence/remote-projects/${encodeURIComponent(projectId)}/versions`,
          { method: 'GET' }
        );
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      const data = await readJsonResponse<{
        versions?: RemoteVersionManifestSummary[];
        error?: string;
      }>(res);
      if (!res.ok) {
        setVersionsError(
          data?.error || `No se pudieron cargar las versiones de ${projectId} (HTTP ${res.status}).`
        );
        return;
      }
      setRemoteVersions(data.versions || []);
    } catch (err) {
      setVersionsError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingVersionsFor(null);
    }
  };

  const handleDryRunVerify = async (projectId: string, versionId: string) => {
    const key = `${projectId}@${versionId}`;
    setDryRunningKey(key);
    setVersionsError(null);
    setError(null);
    try {
      const execute = () =>
        apiFetch(
          `/api/workspace/persistence/remote-projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/dry-run-verify`,
          { method: 'POST' }
        );
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      const data = await readJsonResponse<DryRunVerifyReport & { error?: string }>(res);
      if (!res.ok) {
        setVersionsError(
          data?.error || `No se pudo ejecutar la verificación en seco (HTTP ${res.status}).`
        );
        return;
      }
      setDryRunReport(data);
      if (data.systemStatus) {
        setSummary(data.systemStatus);
      }
    } catch (err) {
      setVersionsError(err instanceof Error ? err.message : String(err));
    } finally {
      setDryRunningKey(null);
    }
  };

  const handleRunIsolationSelfCheck = async () => {
    setRunningSelfCheck(true);
    setSelfCheckError(null);
    setCopiedSnapshot(false);
    try {
      const execute = () =>
        apiFetch('/api/workspace/persistence/isolation-self-check', { method: 'POST' });
      let res = await execute();
      if (res.status === 401 && (await ensureBackendFirebaseToken())) {
        res = await execute();
      }
      const data = await readJsonResponse<IsolationSelfCheckReport & { error?: string }>(res);
      if (!res.ok) {
        setSelfCheckError(
          data?.error ||
            `No se pudo ejecutar la autoverificación de aislamiento (HTTP ${res.status}).`
        );
        return;
      }
      setSelfCheckReport(data);
      setAccountComparison(null);
    } catch (err) {
      setSelfCheckError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningSelfCheck(false);
    }
  };

  const handleCopySafeSnapshot = async () => {
    if (!selfCheckReport?.safeSnapshot) return;
    try {
      await navigator.clipboard.writeText(
        JSON.stringify(selfCheckReport.safeSnapshot, null, 2)
      );
      setCopiedSnapshot(true);
      setTimeout(() => setCopiedSnapshot(false), 2500);
    } catch {
      setSelfCheckError(
        'No se pudo copiar automáticamente al portapapeles. Selecciona y copia el resumen manualmente.'
      );
    }
  };

  const handleCompareWithAccountB = () => {
    if (!selfCheckReport?.safeSnapshot) {
      setAccountComparison({
        status: 'invalid',
        summary: 'Ejecuta primero la autoverificación en la Cuenta A.',
      });
      return;
    }
    const raw = accountBSnapshotText.trim();
    if (!raw) {
      setAccountComparison({
        status: 'invalid',
        summary: 'Pega el resumen seguro JSON generado en la Cuenta B (ventana de incógnito).',
      });
      return;
    }
    let parsed: Partial<IsolationSafeSnapshot> | null = null;
    try {
      parsed = JSON.parse(raw) as Partial<IsolationSafeSnapshot>;
    } catch {
      setAccountComparison({
        status: 'invalid',
        summary: 'El texto pegado no es un JSON válido.',
      });
      return;
    }
    if (
      !parsed ||
      parsed.version !== 'm006-isolation-v1' ||
      typeof parsed.accountTag !== 'string' ||
      !/^[a-f0-9]{12}$/.test(parsed.accountTag) ||
      !Array.isArray(parsed.projectIds) ||
      parsed.projectIds.some((id) => typeof id !== 'string')
    ) {
      setAccountComparison({
        status: 'invalid',
        summary:
          'Formato inválido. Asegúrate de pegar el resumen seguro generado por "Copiar resumen seguro" (versión m006-isolation-v1).',
      });
      return;
    }
    const accountATag = selfCheckReport.safeSnapshot.accountTag;
    const accountBTag = parsed.accountTag;
    const distinctAccounts = accountATag !== accountBTag;
    const setA = new Set(selfCheckReport.safeSnapshot.projectIds);
    const overlappingProjectIds = Array.from(
      new Set(parsed.projectIds.filter((id) => setA.has(id)))
    ).sort((a, b) => a.localeCompare(b));

    if (!distinctAccounts) {
      setAccountComparison({
        status: 'conflict',
        accountATag,
        accountBTag,
        distinctAccounts: false,
        overlappingProjectIds,
        summary:
          'Ambas capturas pertenecen a la misma cuenta (huella idéntica). Inicia sesión con una cuenta Google/Firebase diferente en incógnito para validar el aislamiento real.',
      });
      return;
    }
    if (overlappingProjectIds.length > 0) {
      setAccountComparison({
        status: 'conflict',
        accountATag,
        accountBTag,
        distinctAccounts: true,
        overlappingProjectIds,
        summary: `Conflicto detectado: ${overlappingProjectIds.length} identificador(es) de proyecto aparecen en ambas cuentas.`,
      });
      return;
    }
    setAccountComparison({
      status: 'passed',
      accountATag,
      accountBTag,
      distinctAccounts: true,
      overlappingProjectIds: [],
      summary:
        'Aislamiento real verificado entre dos cuentas distintas: huellas diferentes y 0 proyectos compartidos.',
    });
  };

  const formatBytes = (bytes: number): string => {
    if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  };

  const formatShortHash = (hash: string | null | undefined): string => {
    if (!hash) return '—';
    return hash.length > 16 ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : hash;
  };

  const ghAdapter = summary?.adapters?.find((a) => a.id === 'github_private');
  const casAdapter = summary?.adapters?.find((a) => a.id === 'local_cas');

  const renderStatusBadge = (status: DiagnosticStep['status']) => {
    if (status === 'ok') {
      return (
        <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
          <CheckCircle2 className="h-3 w-3" />
          OK
        </span>
      );
    }
    if (status === 'failed') {
      return (
        <span className="inline-flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-300">
          <XCircle className="h-3 w-3" />
          Falló
        </span>
      );
    }
    if (status === 'blocked_by_design') {
      return (
        <span className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-200">
          <ShieldAlert className="h-3 w-3" />
          Manual
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 rounded border border-slate-600/50 bg-slate-700/30 px-2 py-0.5 text-[11px] font-medium text-slate-300">
        Omitida
      </span>
    );
  };

  return (
    <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]/60 p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Cloud className="h-4 w-4 text-sky-300" />
          <div>
            <h3 className="text-[14px] font-semibold text-slate-100">
              Respaldo remoto (Pasarela Cloudflare → GitHub privado)
            </h3>
            <p className="text-[12px] text-slate-400">
              Usa tu sesión verificada en memoria del servidor sin exponer ni guardar tokens en el navegador.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleVerifyGatewayAndBackups()}
            disabled={verifyingAll || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/50 bg-sky-500/20 px-3 py-1.5 text-[12px] font-medium text-sky-100 transition hover:bg-sky-500/30 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {verifyingAll ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ShieldCheck className="h-3.5 w-3.5" />
            )}
            {verifyingAll ? 'Verificando…' : 'Verificar pasarela y respaldos'}
          </button>
          <button
            type="button"
            onClick={() => void loadConfig()}
            disabled={loadingConfig}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-[12px] font-medium text-slate-200 transition hover:border-sky-400/50 hover:text-sky-200 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingConfig ? 'animate-spin' : ''}`} />
            Estado
          </button>
          <button
            type="button"
            onClick={() => void handleFlushPending()}
            disabled={flushing || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-[12px] font-medium text-slate-200 transition hover:border-emerald-400/50 hover:text-emerald-200 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <DatabaseBackup className={`h-3.5 w-3.5 ${flushing ? 'animate-spin' : ''}`} />
            {flushing ? 'Sincronizando…' : 'Sincronizar pendientes'}
          </button>
          <button
            type="button"
            onClick={() => void handleSyncExistingProjects(false)}
            disabled={syncingExisting || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-[12px] font-medium text-sky-200 transition hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {syncingExisting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FolderGit2 className="h-3.5 w-3.5" />
            )}
            {syncingExisting ? 'Sincronizando proyectos…' : 'Sincronizar proyectos existentes'}
          </button>
          <button
            type="button"
            onClick={() => void handleLocateFirestoreProjects()}
            disabled={locatingProjects || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[12px] font-medium text-amber-200 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {locatingProjects ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Search className="h-3.5 w-3.5" />
            )}
            {locatingProjects ? 'Auditando fuentes…' : 'Localizar proyectos (Firestore)'}
          </button>
          <button
            type="button"
            onClick={() => void handleLoadRemoteProjects()}
            disabled={loadingRemoteList || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-[12px] font-medium text-slate-200 transition hover:border-sky-400/50 hover:text-sky-200 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <FolderGit2 className="h-3.5 w-3.5" />
            {loadingRemoteList ? 'Consultando…' : 'Proyectos en GitHub'}
          </button>
          <button
            type="button"
            onClick={() => void handleRunDiagnostic()}
            disabled={running || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-[12px] font-medium text-sky-200 transition hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
            {running ? 'Probando…' : 'Probar conexión'}
          </button>
          <button
            type="button"
            onClick={() => void handleRunE2ETest()}
            disabled={runningE2E || !cloudUserEmail}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-[12px] font-medium text-emerald-200 transition hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {runningE2E ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <DatabaseBackup className="h-3.5 w-3.5" />}
            {runningE2E ? 'Ejecutando prueba integral…' : 'Prueba integral de respaldo y restauración'}
          </button>
        </div>
      </div>

      {config && (
        <dl className="grid grid-cols-1 gap-2 text-[12px] sm:grid-cols-2 lg:grid-cols-3">
          <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
            <dt className="text-slate-400">Pasarela ({config.sources.gatewayUrl})</dt>
            <dd className="mt-0.5 truncate font-mono text-slate-100">{config.gatewayUrl || 'Sin configurar'}</dd>
          </div>
          <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
            <dt className="text-slate-400">Repositorio ({config.sources.repo})</dt>
            <dd className="mt-0.5 truncate font-mono text-slate-100">
              {config.repo || 'Sin configurar'}@{config.branch}
            </dd>
          </div>
          <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
            <dt className="text-slate-400">Cola de sincronización</dt>
            <dd className="mt-0.5 font-mono tabular-nums text-slate-100">
              {summary ? `${summary.pendingBackups} pendiente(s) · ${summary.failedBackups} fallido(s)` : 'Cargando…'}
            </dd>
          </div>
          <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
            <dt className="text-slate-400">Espacio compartido</dt>
            <dd className="mt-0.5 font-mono text-slate-100">minato-backups/{config.sharedNamespace}/</dd>
          </div>
          <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
            <dt className="text-slate-400">Verificación de almacenes</dt>
            <dd className="mt-0.5 text-slate-100">
              Local: {casAdapter ? (casAdapter.verified ? 'Verificado' : 'Pendiente') : '—'} · GitHub:{' '}
              <span className={ghAdapter?.verified ? 'text-emerald-300' : 'text-amber-200'}>
                {ghAdapter ? (ghAdapter.verified ? 'Verificado' : 'Pendiente') : '—'}
              </span>
            </dd>
          </div>
          <div className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
            <dt className="text-slate-400">Sesión Firebase en servidor</dt>
            <dd className="mt-0.5 text-slate-100">
              {config.firebaseSessionActive && config.firebaseTokenCached
                ? 'Activa (sesión verificada en memoria)'
                : config.firebaseSessionActive
                  ? 'Activa (credencial pendiente de refresco)'
                  : 'Inactiva — inicia sesión con Google'}
            </dd>
          </div>
        </dl>
      )}

      {flushNotice && (
        <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[12px] text-emerald-200">
          {flushNotice}
        </p>
      )}

      {remoteProjects && (
        <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium text-slate-200">
              Proyectos reales detectados en GitHub ({remoteProjects.length}):
            </div>
            <span className="text-[11px] text-slate-400">
              Selecciona un proyecto para inspeccionar versiones y verificar en seco sin sobrescribir archivos.
            </span>
          </div>
          {remoteProjects.length === 0 ? (
            <p className="text-slate-400">
              Aún no hay proyectos reales respaldados fuera de _diagnostics/ o _e2e_backup_test_*.
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {remoteProjects.map((id) => {
                const isSelected = selectedRemoteProject === id;
                const isLoading = loadingVersionsFor === id;
                return (
                  <div
                    key={id}
                    className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 ${
                      isSelected
                        ? 'border-sky-500/60 bg-sky-500/10'
                        : 'border-[var(--border-hairline)] bg-[var(--surface-panel)]/40'
                    }`}
                  >
                    <span className="truncate font-mono text-[11px] text-sky-200">{id}</span>
                    <button
                      type="button"
                      onClick={() => void handleLoadProjectVersions(id)}
                      disabled={isLoading}
                      className="shrink-0 rounded border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-2 py-1 text-[11px] font-medium text-slate-200 transition hover:border-sky-400/50 hover:text-sky-200 disabled:opacity-50"
                    >
                      {isLoading ? 'Cargando…' : 'Ver versiones'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {versionsError && (
            <p className="rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11.5px] text-rose-200">
              {versionsError}
            </p>
          )}

          {selectedRemoteProject && !loadingVersionsFor && (
            <div className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-medium text-slate-100">
                  Versiones remotas de{' '}
                  <span className="font-mono text-sky-200">{selectedRemoteProject}</span> (
                  {remoteVersions.length})
                </div>
              </div>
              {remoteVersions.length === 0 ? (
                <p className="text-[11.5px] text-slate-400">
                  No se encontraron manifiestos remotos para este proyecto.
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-[11.5px]">
                    <thead>
                      <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                        <th className="py-1.5 pr-3 font-medium">Versión</th>
                        <th className="py-1.5 pr-3 font-medium">Etiqueta</th>
                        <th className="py-1.5 pr-3 font-medium">Archivos</th>
                        <th className="py-1.5 pr-3 font-medium">Tamaño</th>
                        <th className="py-1.5 pr-3 font-medium">Completa</th>
                        <th className="py-1.5 pr-3 font-medium">Hash de árbol (SHA-256)</th>
                        <th className="py-1.5 font-medium">Acción</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-hairline)]">
                      {remoteVersions.map((v) => {
                        const rowKey = `${selectedRemoteProject}@${v.versionId}`;
                        const isVerifying = dryRunningKey === rowKey;
                        return (
                          <tr key={v.versionId}>
                            <td className="py-2 pr-3 font-mono text-slate-100 whitespace-nowrap">
                              {v.versionId}
                            </td>
                            <td className="py-2 pr-3 text-slate-300">{v.label || 'Sin etiqueta'}</td>
                            <td className="py-2 pr-3 font-mono tabular-nums text-slate-300">
                              {v.fileCount}
                            </td>
                            <td className="py-2 pr-3 font-mono tabular-nums text-slate-300 whitespace-nowrap">
                              {formatBytes(v.totalBytes)}
                            </td>
                            <td className="py-2 pr-3">
                              {v.complete
                                ? renderStatusBadge('ok')
                                : renderStatusBadge('failed')}
                            </td>
                            <td
                              className="py-2 pr-3 font-mono text-slate-400 whitespace-nowrap"
                              title={v.treeHash}
                            >
                              {formatShortHash(v.treeHash)}
                            </td>
                            <td className="py-2 whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() =>
                                  void handleDryRunVerify(selectedRemoteProject, v.versionId)
                                }
                                disabled={Boolean(dryRunningKey)}
                                className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-1 text-[11px] font-medium text-emerald-200 transition hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {isVerifying ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <FileCheck2 className="h-3 w-3" />
                                )}
                                {isVerifying ? 'Verificando…' : 'Verificación SHA-256 en seco'}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {dryRunReport && (
            <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)]/70 p-3 text-[12px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-medium text-slate-100">
                  {dryRunReport.ok ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-300" />
                  ) : (
                    <XCircle className="h-4 w-4 text-rose-300" />
                  )}
                  <span>
                    Verificación SHA-256 en seco:{' '}
                    {dryRunReport.ok ? 'Aprobada' : 'Con discrepancias'}
                  </span>
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  {dryRunReport.projectId}@{dryRunReport.versionId} · {dryRunReport.durationMs} ms
                </span>
              </div>

              <p className="text-[11.5px] text-slate-300">{dryRunReport.detail}</p>

              <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
                  <dt className="text-[11px] text-slate-400">Archivos verificados</dt>
                  <dd className="font-mono tabular-nums text-slate-100">
                    {dryRunReport.verifiedFileCount}/{dryRunReport.expectedFileCount}
                  </dd>
                </div>
                <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
                  <dt className="text-[11px] text-slate-400">Bytes verificados</dt>
                  <dd className="font-mono tabular-nums text-slate-100">
                    {formatBytes(dryRunReport.verifiedTotalBytes)} /{' '}
                    {formatBytes(dryRunReport.expectedTotalBytes)}
                  </dd>
                </div>
                <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
                  <dt className="text-[11px] text-slate-400">Hash de árbol (SHA-256)</dt>
                  <dd
                    className={`font-medium ${
                      dryRunReport.treeHashMatch ? 'text-emerald-300' : 'text-rose-300'
                    }`}
                  >
                    {dryRunReport.treeHashMatch ? 'Coincide' : 'No coincide'}
                  </dd>
                </div>
                <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
                  <dt className="text-[11px] text-slate-400">Directorio temporal limpiado</dt>
                  <dd
                    className={`font-medium ${
                      dryRunReport.tempCleaned ? 'text-emerald-300' : 'text-amber-300'
                    }`}
                  >
                    {dryRunReport.tempCleaned ? 'Sí' : 'No'} · Sin cambios en tus proyectos
                  </dd>
                </div>
              </dl>

              <div className="space-y-1 font-mono text-[11px] text-slate-300">
                <div className="truncate">
                  <span className="text-slate-400">Hash de árbol esperado:</span>{' '}
                  {dryRunReport.expectedTreeHash || '—'}
                </div>
                <div className="truncate">
                  <span className="text-slate-400">Hash de árbol calculado:</span>{' '}
                  {dryRunReport.actualTreeHash || '—'}
                </div>
              </div>

              {dryRunReport.files.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-[11px]">
                    <thead>
                      <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                        <th className="py-1.5 pr-3 font-medium">Ruta</th>
                        <th className="py-1.5 pr-3 font-medium">Tamaño</th>
                        <th className="py-1.5 pr-3 font-medium">SHA-256 esperado</th>
                        <th className="py-1.5 pr-3 font-medium">SHA-256 calculado</th>
                        <th className="py-1.5 font-medium">Estado</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-hairline)]">
                      {dryRunReport.files.map((f) => (
                        <tr key={f.path}>
                          <td className="py-1.5 pr-3 font-mono text-slate-200">{f.path}</td>
                          <td className="py-1.5 pr-3 font-mono tabular-nums text-slate-300 whitespace-nowrap">
                            {f.actualSize !== null ? formatBytes(f.actualSize) : '—'} /{' '}
                            {formatBytes(f.expectedSize)}
                          </td>
                          <td
                            className="py-1.5 pr-3 font-mono text-slate-400 whitespace-nowrap"
                            title={f.expectedSha256}
                          >
                            {formatShortHash(f.expectedSha256)}
                          </td>
                          <td
                            className="py-1.5 pr-3 font-mono text-slate-300 whitespace-nowrap"
                            title={f.actualSha256 || undefined}
                          >
                            {formatShortHash(f.actualSha256)}
                          </td>
                          <td className="py-1.5">
                            {renderStatusBadge(f.matched ? 'ok' : 'failed')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {!cloudUserEmail && (
        <p className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          Inicia sesión con tu cuenta de Google autorizada en MINATO para sincronizar respaldos y ejecutar la prueba integral real.
        </p>
      )}

      {error && (
        <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">
          {error}
        </p>
      )}

      {result && (
        <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium text-slate-100">
              Diagnóstico conexión: {result.ok ? 'Escritura, lectura y SHA-256 verificados' : 'Prueba incompleta o con error'}
            </div>
            <div className="font-mono text-[11px] text-slate-400">
              {new Date(result.executedAt).toLocaleString('es-ES')}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[12px]">
              <thead>
                <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                  <th className="py-1.5 pr-3 font-medium">Prueba</th>
                  <th className="py-1.5 pr-3 font-medium">Estado</th>
                  <th className="py-1.5 pr-3 font-medium">HTTP</th>
                  <th className="py-1.5 font-medium">Detalle</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]">
                {result.steps.map((step) => (
                  <tr key={step.id}>
                    <td className="py-2 pr-3 font-medium text-slate-200 whitespace-nowrap">{step.label}</td>
                    <td className="py-2 pr-3">{renderStatusBadge(step.status)}</td>
                    <td className="py-2 pr-3 font-mono tabular-nums text-slate-300">{step.httpStatus ?? '—'}</td>
                    <td className="py-2 text-slate-300">{step.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result.cleanup.status === 'manual_required' && result.cleanup.path && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-200">
              <div>{result.cleanup.note}</div>
              <div className="mt-1 font-mono text-amber-100 break-all">{result.cleanup.path}</div>
            </div>
          )}
        </div>
      )}

      {e2eResult && (
        <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium text-slate-100">
              Prueba integral de respaldo y recuperación:{' '}
              {e2eResult.ok
                ? 'APROBADA (v1, v2, SHA-256 y ejecución restaurada OK)'
                : 'FALLIDA O INCOMPLETA'}
            </div>
            <div className="font-mono text-[11px] text-slate-400">{e2eResult.testProjectId}</div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[12px]">
              <thead>
                <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                  <th className="py-1.5 pr-3 font-medium">Paso</th>
                  <th className="py-1.5 pr-3 font-medium">Estado</th>
                  <th className="py-1.5 font-medium">Detalle</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]">
                {e2eResult.steps.map((s) => (
                  <tr key={s.step}>
                    <td className="py-2 pr-3 font-medium text-slate-200 whitespace-nowrap">{s.label}</td>
                    <td className="py-2 pr-3">{renderStatusBadge(s.status)}</td>
                    <td className="py-2 text-slate-300">{s.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {e2eResult.v1 && e2eResult.v2 && (
            <div className="space-y-1 border-t border-[var(--border-hairline)] pt-2 font-mono text-[11px] text-slate-300">
              <div className="truncate">
                <span className="text-slate-400">Hash de árbol v1:</span> {e2eResult.v1.treeHash}
              </div>
              <div className="truncate">
                <span className="text-slate-400">Hash de árbol v2:</span> {e2eResult.v2.treeHash}
              </div>
              {e2eResult.restoredExecutionOutput && (
                <div className="truncate">
                  <span className="text-slate-400">Ejecución restaurada:</span>{' '}
                  {e2eResult.restoredExecutionOutput}
                </div>
              )}
            </div>
          )}

          {e2eResult.cleanup.remoteCleanupStatus === 'manual_required' && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-200">
              <div>{e2eResult.cleanup.note}</div>
              <div className="mt-1 font-mono text-amber-100 break-all">
                Carpeta temporal remota: {e2eResult.cleanup.remotePath}
              </div>
            </div>
          )}
        </div>
      )}

      {syncReport && (
        <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium text-slate-100">
              Sincronización inicial de proyectos existentes:{' '}
              {syncReport.ok ? 'Completada sin errores' : 'Completada con observaciones/errores'}
            </div>
            <div className="font-mono text-[11px] text-slate-400">
              {new Date(syncReport.executedAt).toLocaleString('es-ES')}
            </div>
          </div>

          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Locales / CAS</dt>
              <dd className="font-mono tabular-nums text-slate-100">{syncReport.localProjectsFound}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Reales</dt>
              <dd className="font-mono tabular-nums text-slate-100">{syncReport.realProjectsFound}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Respaldados</dt>
              <dd className="font-mono tabular-nums text-emerald-300">{syncReport.projectsBackedUp}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Ya en GitHub</dt>
              <dd className="font-mono tabular-nums text-sky-300">{syncReport.projectsAlreadySynced}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Archivos sincronizados</dt>
              <dd className="font-mono tabular-nums text-slate-100">{syncReport.filesSynced}</dd>
            </div>
          </dl>

          {(syncReport.versionsBackedUp.length > 0 || syncReport.versionsAlreadyVerified.length > 0) && (
            <div className="text-[11.5px] text-slate-300 space-y-1">
              {syncReport.versionsBackedUp.length > 0 && (
                <div>
                  <span className="text-slate-400">Versiones respaldadas:</span>{' '}
                  <span className="font-mono text-emerald-200">
                    {syncReport.versionsBackedUp.join(', ')}
                  </span>
                </div>
              )}
              {syncReport.versionsAlreadyVerified.length > 0 && (
                <div>
                  <span className="text-slate-400">Ya verificadas remotamente:</span>{' '}
                  <span className="font-mono text-sky-200">
                    {syncReport.versionsAlreadyVerified.join(', ')}
                  </span>
                </div>
              )}
            </div>
          )}

          {syncReport.realProjectsFound === 0 && (
            <p className="rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11.5px] text-amber-200">
              No se encontraron proyectos reales locales ni en CAS en{' '}
              <span className="font-mono">{syncReport.dataRoot}</span>. Si tus proyectos anteriores solo existen como metadatos en la nube o en otra instancia, importa sus archivos o créalos/edítalos aquí para respaldarlos automáticamente.
            </p>
          )}

          {syncReport.skippedProjects.length > 0 && (
            <div className="space-y-1">
              <div className="text-[11.5px] font-medium text-slate-300">
                Proyectos omitidos ({syncReport.skippedProjects.length}):
              </div>
              <ul className="space-y-1 text-[11.5px] text-slate-400">
                {syncReport.skippedProjects.map((s) => (
                  <li key={s.projectId} className="font-mono">
                    {s.projectId} — <span className="text-amber-200">{s.reason}</span>: {s.detail}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {syncReport.errors.length > 0 && (
            <div className="space-y-1 rounded border border-rose-500/30 bg-rose-500/10 p-2 text-[11.5px] text-rose-200">
              <div className="font-medium">Errores ({syncReport.errors.length}):</div>
              <ul className="space-y-1">
                {syncReport.errors.map((e, idx) => (
                  <li key={`${e.projectId}-${e.versionId || idx}`}>
                    <span className="font-mono">
                      {e.projectId}
                      {e.versionId ? `@${e.versionId}` : ''}:
                    </span>{' '}
                    {e.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {syncReport.remoteVerification.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[11.5px]">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                    <th className="py-1 pr-3 font-medium">Proyecto / Versión</th>
                    <th className="py-1 pr-3 font-medium">Verificación</th>
                    <th className="py-1 pr-3 font-medium">Archivos</th>
                    <th className="py-1 font-medium">Hash de árbol (SHA-256)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {syncReport.remoteVerification.map((v) => (
                    <tr key={`${v.projectId}@${v.versionId}`}>
                      <td className="py-1.5 pr-3 font-mono text-slate-200 whitespace-nowrap">
                        {v.projectId}@{v.versionId}
                      </td>
                      <td className="py-1.5 pr-3">
                        {renderStatusBadge(v.ok ? 'ok' : 'failed')}
                      </td>
                      <td className="py-1.5 pr-3 font-mono tabular-nums text-slate-300">
                        {v.checkedFiles}
                      </td>
                      <td className="py-1.5 font-mono text-slate-400 truncate max-w-[200px]">
                        {v.treeHash}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {locateReport && (
        <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium text-slate-100">
              Auditoría de localización (Firestore vs almacenamiento real)
            </div>
            <div className="font-mono text-[11px] text-slate-400">
              {new Date(locateReport.auditedAt).toLocaleString('es-ES')}
            </div>
          </div>

          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">En Firestore</dt>
              <dd className="font-mono tabular-nums text-slate-100">{locateReport.firestoreProjectsCount}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Con código recuperable</dt>
              <dd className="font-mono tabular-nums text-emerald-300">{locateReport.recoverableCount}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">Solo metadatos</dt>
              <dd className="font-mono tabular-nums text-amber-300">{locateReport.metadataOnlyCount}</dd>
            </div>
            <div className="rounded border border-[var(--border-hairline)] px-2.5 py-1.5">
              <dt className="text-[11px] text-slate-400">En GitHub privado</dt>
              <dd className="font-mono tabular-nums text-sky-300">{locateReport.backedUpInGitHubCount}</dd>
            </div>
          </dl>

          {locateReport.remoteListError && (
            <p className="rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11.5px] text-rose-200">
              Error consultando GitHub: {locateReport.remoteListError}
            </p>
          )}

          {locateReport.projects.length === 0 ? (
            <p className="text-slate-400">No se encontraron documentos en users/{'{uid}'}/projects.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[11.5px]">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                    <th className="py-1.5 pr-3 font-medium">Proyecto / ID</th>
                    <th className="py-1.5 pr-3 font-medium">Ubicación real</th>
                    <th className="py-1.5 pr-3 font-medium">Archivos</th>
                    <th className="py-1.5 pr-3 font-medium">Versiones</th>
                    <th className="py-1.5 pr-3 font-medium">Estado</th>
                    <th className="py-1.5 font-medium">Acción</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {locateReport.projects.map((p) => (
                    <tr key={p.projectId}>
                      <td className="py-2 pr-3">
                        <div className="font-medium text-slate-100">{p.name}</div>
                        <div className="font-mono text-[10.5px] text-slate-400">{p.projectId}</div>
                      </td>
                      <td className="py-2 pr-3 font-mono text-[11px] text-slate-300">
                        {p.realLocation}
                      </td>
                      <td className="py-2 pr-3 font-mono tabular-nums text-slate-300">
                        {p.fileCount}
                      </td>
                      <td className="py-2 pr-3 font-mono tabular-nums text-slate-300">
                        Firestore: {p.firestoreVersionCount} · Local: {p.casVersionCount} · GitHub:{' '}
                        {p.remoteVersionCount}
                      </td>
                      <td className="py-2 pr-3">
                        {p.hasSourceCode
                          ? renderStatusBadge('ok')
                          : renderStatusBadge('blocked_by_design')}
                      </td>
                      <td className="py-2">
                        {p.hasSourceCode ? (
                          <button
                            type="button"
                            onClick={() => void handleRecoverAndBackupProject(p)}
                            disabled={recoveringId === p.projectId}
                            className="rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                          >
                            {recoveringId === p.projectId ? 'Procesando…' : 'Recuperar y respaldar'}
                          </button>
                        ) : (
                          <span className="text-[11px] text-slate-500">Sin archivos fuente</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="space-y-3 border-t border-[var(--border-hairline)] pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="h-4 w-4 text-emerald-300" />
            <div>
              <h4 className="text-[13.5px] font-semibold text-slate-100">
                Autoverificación de aislamiento M-006 (dos cuentas reales)
              </h4>
              <p className="text-[12px] text-slate-400">
                Comprobaciones reales de solo lectura sobre tu sesión actual y comparador seguro entre Cuenta A y Cuenta B sin exponer correos, identificadores ni tokens.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleRunIsolationSelfCheck()}
              disabled={runningSelfCheck || !cloudUserEmail}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-[12px] font-medium text-emerald-200 transition hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {runningSelfCheck ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" />
              )}
              {runningSelfCheck ? 'Verificando…' : 'Ejecutar autoverificación'}
            </button>
            {selfCheckReport && (
              <button
                type="button"
                onClick={() => void handleCopySafeSnapshot()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-[12px] font-medium text-slate-200 transition hover:border-sky-400/50 hover:text-sky-200"
              >
                {copiedSnapshot ? (
                  <Check className="h-3.5 w-3.5 text-emerald-300" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copiedSnapshot ? 'Copiado' : 'Copiar resumen seguro'}
              </button>
            )}
          </div>
        </div>

        {selfCheckError && (
          <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">
            {selfCheckError}
          </p>
        )}

        {selfCheckReport && (
          <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3 text-[12px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-medium text-slate-100">
                Huella de cuenta actual (Cuenta A):{' '}
                <span className="font-mono text-sky-200">{selfCheckReport.accountTag}</span> ·{' '}
                {selfCheckReport.ownedProjectCount} proyecto(s) propio(s)
              </div>
              <div className="font-mono text-[11px] text-slate-400">
                {new Date(selfCheckReport.executedAt).toLocaleString('es-ES')}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[12px]">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] text-slate-400">
                    <th className="py-1.5 pr-3 font-medium">Comprobación</th>
                    <th className="py-1.5 pr-3 font-medium">Estado</th>
                    <th className="py-1.5 font-medium">Detalle</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {selfCheckReport.checks.map((c) => (
                    <tr key={c.id}>
                      <td className="py-2 pr-3 font-medium text-slate-200 whitespace-nowrap">
                        {c.label}
                      </td>
                      <td className="py-2 pr-3">
                        {c.id === 'dual_account_comparison' && accountComparison ? (
                          renderStatusBadge(
                            accountComparison.status === 'passed' ? 'ok' : 'failed'
                          )
                        ) : c.status === 'skipped' ? (
                          <span className="inline-flex items-center gap-1 rounded border border-slate-600/50 bg-slate-700/30 px-2 py-0.5 text-[11px] font-medium text-slate-300">
                            Pendiente
                          </span>
                        ) : (
                          renderStatusBadge(c.status)
                        )}
                      </td>
                      <td className="py-2 text-slate-300">
                        {c.id === 'dual_account_comparison' && accountComparison
                          ? accountComparison.summary
                          : c.detail}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="m006-account-b-snapshot"
                  className="text-[12px] font-medium text-slate-200"
                >
                  Comparador real con Cuenta B (pega el resumen seguro de otra cuenta en incógnito):
                </label>
                {!accountComparison && (
                  <span className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-200">
                    PENDIENTE DE CUENTA B
                  </span>
                )}
                {accountComparison?.status === 'passed' && (
                  <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                    APROBADO
                  </span>
                )}
                {(accountComparison?.status === 'conflict' ||
                  accountComparison?.status === 'invalid') && (
                  <span className="rounded border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-300">
                    CONFLICTO
                  </span>
                )}
              </div>
              <textarea
                id="m006-account-b-snapshot"
                value={accountBSnapshotText}
                onChange={(e) => setAccountBSnapshotText(e.target.value)}
                rows={4}
                placeholder='{"version":"m006-isolation-v1","accountTag":"...","emailVerified":true,"projectIds":[...],"generatedAt":"..."}'
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-2 font-mono text-[11.5px] text-slate-100 placeholder:text-slate-500 focus:border-sky-400/60 focus:outline-none"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] text-slate-400">
                  El resumen seguro no contiene correos electrónicos, identificadores de Firebase ni tokens de sesión.
                </p>
                <button
                  type="button"
                  onClick={handleCompareWithAccountB}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-[12px] font-medium text-sky-200 transition hover:bg-sky-500/25"
                >
                  Comparar con Cuenta B
                </button>
              </div>
              {accountComparison && (
                <div
                  className={`rounded-lg border px-3 py-2 text-[12px] ${
                    accountComparison.status === 'passed'
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                      : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
                  }`}
                >
                  <div>{accountComparison.summary}</div>
                  {accountComparison.accountATag && accountComparison.accountBTag && (
                    <div className="mt-1 font-mono text-[11px]">
                      Cuenta A: {accountComparison.accountATag} · Cuenta B:{' '}
                      {accountComparison.accountBTag} · Proyectos compartidos:{' '}
                      {accountComparison.overlappingProjectIds?.length ?? 0}
                    </div>
                  )}
                  {accountComparison.overlappingProjectIds &&
                    accountComparison.overlappingProjectIds.length > 0 && (
                      <div className="mt-1 font-mono text-[11px] text-rose-100">
                        Solapamiento: {accountComparison.overlappingProjectIds.join(', ')}
                      </div>
                    )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
