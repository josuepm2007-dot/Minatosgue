import crypto from 'node:crypto';
import { redactSecrets } from '../cryptoVault.ts';
import type { ProviderRegistry } from '../providers.ts';
import type { ModelCatalogEntry, ModelCapability, ProviderConfig } from '../types.ts';
import type { UsageTracker } from '../usageTracker.ts';
import {
  classifyProviderError,
  type CircuitBreakerState,
  type ProviderErrorClassification,
  type ProviderRetryManager,
} from './providerRetryManager.ts';

/**
 * M-008 Module A — Intelligent Provider Manager.
 *
 * Manages explicit provider/model availability with 10 distinct operational states:
 *   REGISTERED | CONFIGURED | AVAILABLE | UNAVAILABLE | RATE_LIMITED |
 *   AUTH_REQUIRED | QUOTA_EXHAUSTED | CIRCUIT_OPEN | RECOVERING | DISABLED
 *
 * Invariant: A provider is NEVER marked AVAILABLE solely because it is registered
 * or configured. AVAILABLE strictly requires recent verifiable evidence (active probe,
 * local socket check, or verified live execution response) within the evidence TTL.
 */
export type ProviderAvailabilityState =
  | 'REGISTERED'
  | 'CONFIGURED'
  | 'AVAILABLE'
  | 'UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'AUTH_REQUIRED'
  | 'QUOTA_EXHAUSTED'
  | 'CIRCUIT_OPEN'
  | 'RECOVERING'
  | 'DISABLED';

export type TaskCapabilityKind =
  | 'frontend'
  | 'backend'
  | 'code_analysis'
  | 'bug_repair'
  | 'security_review'
  | 'docs'
  | 'image_generation'
  | 'local_validation';

export interface ProviderErrorSummary {
  timestamp: string;
  errorType: string;
  httpStatus?: number;
  modelId?: string;
  message: string;
}

export interface ProviderVerificationEvidence {
  verified: boolean;
  evidenceKind: 'none' | 'probe' | 'live_execution' | 'local_socket' | 'manual_test';
  lastVerifiedAt: string | null;
  lastCheckedAt: string | null;
  ttlMs: number;
  detail?: string;
}

export interface ProviderKnownLimits {
  rpm?: number;
  tpm?: number;
  rpd?: number;
  remainingRequests?: number | null;
  remainingTokens?: number | null;
  resetAt?: string | null;
}

export interface ManagedProviderEntry {
  providerId: string;
  displayName: string;
  isLocal: boolean;
  isFree: boolean;
  authRequired: boolean;
  hasCredentialConfigured: boolean;
  enabled: boolean;
  configured: boolean;
  state: ProviderAvailabilityState;
  availableModels: ModelCatalogEntry[];
  capabilities: ModelCapability[];
  knownLimits: ProviderKnownLimits;
  avgLatencyMs: number | null;
  lastLatencyMs: number | null;
  latencySamples: number;
  recentErrors: ProviderErrorSummary[];
  circuitBreaker: {
    state: CircuitBreakerState;
    openUntil: string | null;
    consecutiveFailures: number;
    lastErrorType?: string;
  };
  cooldownUntil: string | null;
  cooldownReason?: string;
  recoveryState: 'IDLE' | 'COOLDOWN' | 'HALF_OPEN_PROBE' | 'RECOVERED';
  verification: ProviderVerificationEvidence;
  updatedAt: string;
}

export interface ProviderSwitchLogEntry {
  id: string;
  timestamp: string;
  ownerUid: string;
  projectId?: string;
  runId?: string;
  executionId?: string;
  fromProvider: string;
  fromModel: string;
  toProvider: string;
  toModel: string;
  errorType?: string;
  reason: string;
}

export interface IntelligentProviderObservabilitySnapshot {
  generatedAt: string;
  ownerUid: string;
  totals: {
    registered: number;
    configured: number;
    available: number;
    unavailable: number;
    rateLimited: number;
    authRequired: number;
    quotaExhausted: number;
    circuitOpen: number;
    recovering: number;
    disabled: number;
    totalModels: number;
    providerSwitches: number;
    activeCooldowns: number;
    openCircuitBreakers: number;
  };
  byState: Record<ProviderAvailabilityState, string[]>;
  providers: ManagedProviderEntry[];
  recentSwitches: ProviderSwitchLogEntry[];
}

export interface ProviderRegistrationInput {
  providerId: string;
  displayName?: string;
  enabled?: boolean;
  configured?: boolean;
  isLocal?: boolean;
  isFree?: boolean;
  authRequired?: boolean;
  hasCredentialConfigured?: boolean;
  models?: ModelCatalogEntry[];
  capabilities?: ModelCapability[];
  knownLimits?: ProviderKnownLimits;
  baseUrl?: string;
}

export interface TaskCapabilityRequirement {
  taskKind: TaskCapabilityKind;
  modelCapabilities: ModelCapability[];
  localValidationPreferred: boolean;
  requiresExternalAi: boolean;
  description: string;
}

export const DEFAULT_EVIDENCE_TTL_MS = 10 * 60 * 1000;
const MAX_RECENT_ERRORS = 10;
const MAX_SWITCH_LOG = 120;

const LOCAL_PROVIDER_RE = /(ollama|lm[\s_-]?studio|local[\s_-]?llm)/i;
const FREE_PROVIDER_RE = /(pollinations|ollama|lm[\s_-]?studio|groq|cerebras|gemini|mistral|openrouter|cohere|huggingface)/i;

function sanitizeMessage(raw: unknown, maxLen = 220): string {
  const txt = typeof raw === 'string' ? raw : raw instanceof Error ? raw.message : String(raw ?? '');
  return redactSecrets(txt).replace(/[\r\n]+/g, ' ').trim().slice(0, maxLen);
}

export function resolveCapabilitiesForTask(taskOrText: string): TaskCapabilityRequirement {
  const lower = String(taskOrText || '').toLowerCase();
  if (
    lower === 'image_generation' ||
    /\b(generar?\s+(?:una?\s+)?im[áa]gen(?:es)?|ilustraci[óo]n(?:es)?|sprite|favicon|render\s+gr[áa]fico|asset\s+visual|logo\s+png|artwork)\b/i.test(
      lower
    )
  ) {
    return {
      taskKind: 'image_generation',
      modelCapabilities: ['image_generation'],
      localValidationPreferred: false,
      requiresExternalAi: true,
      description: 'Generación de imágenes mediante proveedor visual compatible.',
    };
  }
  if (
    lower === 'local_validation' ||
    /\b(validar proyecto|validaci[óo]n local|tsc|typecheck|eslint|npm run build|vitest|compilar)\b/i.test(lower)
  ) {
    return {
      taskKind: 'local_validation',
      modelCapabilities: ['chat', 'code'],
      localValidationPreferred: true,
      requiresExternalAi: false,
      description: 'Validación local determinista (tsc/lint/build/tests).',
    };
  }
  if (
    lower === 'security_review' ||
    /\b(seguridad|security|appsec|vulnerabilidad|owasp|auth|xss|csrf|ssrf|cwe|auditor[íi]a)\b/i.test(lower)
  ) {
    return {
      taskKind: 'security_review',
      modelCapabilities: ['chat', 'reasoning', 'code'],
      localValidationPreferred: false,
      requiresExternalAi: true,
      description: 'Análisis estático y razonamiento de seguridad.',
    };
  }
  if (
    lower === 'bug_repair' ||
    /\b(corregir|reparar|arreglar|fix|bug|error\s+ts\d+|build\s+fail|debug|parche|typecheck)\b/i.test(lower)
  ) {
    return {
      taskKind: 'bug_repair',
      modelCapabilities: ['chat', 'code', 'reasoning'],
      localValidationPreferred: false,
      requiresExternalAi: true,
      description: 'Análisis de diagnóstico y generación de parches.',
    };
  }
  if (
    lower === 'frontend' ||
    /\b(frontend|react|tsx|tailwind|css|html|interfaz|ui|ux|componente|vite|next\.js|web)\b/i.test(lower)
  ) {
    return {
      taskKind: 'frontend',
      modelCapabilities: ['chat', 'code'],
      localValidationPreferred: false,
      requiresExternalAi: true,
      description: 'Desarrollo frontend (React, TypeScript, CSS/HTML).',
    };
  }
  if (
    lower === 'backend' ||
    /\b(backend|node\.js|express|api|endpoint|sql|database|base de datos|server|webhook|auth)\b/i.test(lower)
  ) {
    return {
      taskKind: 'backend',
      modelCapabilities: ['chat', 'code'],
      localValidationPreferred: false,
      requiresExternalAi: true,
      description: 'Desarrollo backend (Node.js, API, persistencia).',
    };
  }
  if (
    lower === 'code_analysis' ||
    /\b(analizar|arquitectura|refactor|revisar c[óo]digo|inspect|codebase|dependencias)\b/i.test(lower)
  ) {
    return {
      taskKind: 'code_analysis',
      modelCapabilities: ['chat', 'reasoning', 'code'],
      localValidationPreferred: false,
      requiresExternalAi: true,
      description: 'Razonamiento arquitectónico y análisis de código.',
    };
  }
  return {
    taskKind: 'docs',
    modelCapabilities: ['chat'],
    localValidationPreferred: false,
    requiresExternalAi: true,
    description: 'Generación técnica de documentación y texto.',
  };
}

interface InternalProviderState {
  ownerUid: string;
  providerId: string;
  displayName: string;
  isLocal: boolean;
  isFree: boolean;
  authRequired: boolean;
  hasCredentialConfigured: boolean;
  enabled: boolean;
  configured: boolean;
  baseUrl?: string;
  availableModels: ModelCatalogEntry[];
  capabilities: Set<ModelCapability>;
  knownLimits: ProviderKnownLimits;
  latencyTotalMs: number;
  latencySamples: number;
  lastLatencyMs: number | null;
  recentErrors: ProviderErrorSummary[];
  circuitBreaker: {
    state: CircuitBreakerState;
    openUntilMs: number | null;
    consecutiveFailures: number;
    lastErrorType?: string;
  };
  cooldownUntilMs: number | null;
  cooldownReason?: string;
  authFailed: boolean;
  quotaExhausted: boolean;
  unavailableReason?: string;
  wasCooldownOrOpen: boolean;
  verification: {
    verified: boolean;
    evidenceKind: 'none' | 'probe' | 'live_execution' | 'local_socket' | 'manual_test';
    lastVerifiedAtMs: number | null;
    lastCheckedAtMs: number | null;
    ttlMs: number;
    detail?: string;
  };
  updatedAtMs: number;
}

export class IntelligentProviderManager {
  private readonly entries = new Map<string, InternalProviderState>();
  private readonly switchLog: ProviderSwitchLogEntry[] = [];
  private readonly nowFn: () => number;
  private readonly evidenceTtlMs: number;
  private retryManager?: ProviderRetryManager;
  private unsubscribeRetry?: () => void;

  constructor(options?: {
    nowFn?: () => number;
    evidenceTtlMs?: number;
    retryManager?: ProviderRetryManager;
  }) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.evidenceTtlMs = Math.max(1_000, options?.evidenceTtlMs ?? DEFAULT_EVIDENCE_TTL_MS);
    if (options?.retryManager) {
      this.attachRetryManager(options.retryManager);
    }
  }

  attachRetryManager(retryManager: ProviderRetryManager): void {
    if (this.unsubscribeRetry) {
      this.unsubscribeRetry();
    }
    this.retryManager = retryManager;
    this.unsubscribeRetry = retryManager.onStateChange((ev) => {
      // Sync global retry/circuit events onto existing owner records for that providerId
      for (const rec of this.entries.values()) {
        if (rec.providerId.toLowerCase() !== ev.providerId.toLowerCase()) continue;
        if (ev.type === 'success') {
          this.applySuccessToRecord(rec, ev.modelId, ev.latencyMs ?? 0, 'live_execution', 'Ejecución verificada vía ProviderRetryManager');
        } else if (ev.type === 'failure' && ev.classification) {
          this.applyFailureToRecord(rec, ev.modelId, ev.classification, ev.latencyMs);
        } else if (ev.type === 'circuit' && ev.circuitState) {
          rec.circuitBreaker.state = ev.circuitState;
          if (ev.circuitState === 'CLOSED') {
            rec.circuitBreaker.openUntilMs = null;
            rec.circuitBreaker.consecutiveFailures = 0;
          }
          rec.updatedAtMs = this.nowFn();
        }
      }
    });
  }

  private key(ownerUid: string, providerId: string): string {
    return `${(ownerUid || 'local').trim()}::${providerId.trim().toLowerCase()}`;
  }

  private ensureEntry(ownerUid: string, providerId: string): InternalProviderState {
    const k = this.key(ownerUid, providerId);
    let rec = this.entries.get(k);
    if (!rec) {
      const lower = providerId.toLowerCase();
      rec = {
        ownerUid: (ownerUid || 'local').trim(),
        providerId: providerId.trim(),
        displayName: providerId.trim(),
        isLocal: LOCAL_PROVIDER_RE.test(lower),
        isFree: FREE_PROVIDER_RE.test(lower),
        authRequired: !LOCAL_PROVIDER_RE.test(lower) && !lower.includes('pollinations'),
        hasCredentialConfigured: false,
        enabled: true,
        configured: false,
        availableModels: [],
        capabilities: new Set<ModelCapability>(['chat']),
        knownLimits: {},
        latencyTotalMs: 0,
        latencySamples: 0,
        lastLatencyMs: null,
        recentErrors: [],
        circuitBreaker: {
          state: 'CLOSED',
          openUntilMs: null,
          consecutiveFailures: 0,
        },
        cooldownUntilMs: null,
        authFailed: false,
        quotaExhausted: false,
        wasCooldownOrOpen: false,
        verification: {
          verified: false,
          evidenceKind: 'none',
          lastVerifiedAtMs: null,
          lastCheckedAtMs: null,
          ttlMs: this.evidenceTtlMs,
        },
        updatedAtMs: this.nowFn(),
      };
      this.entries.set(k, rec);
    }
    return rec;
  }

  /**
   * Registers or updates provider metadata.
   * NEVER sets AVAILABLE here; an unverified provider stays REGISTERED, CONFIGURED,
   * AUTH_REQUIRED, or DISABLED until recent probe/execution evidence is recorded.
   */
  registerProvider(input: ProviderRegistrationInput, ownerUid = 'local'): ManagedProviderEntry {
    const rec = this.ensureEntry(ownerUid, input.providerId);
    if (input.displayName) rec.displayName = input.displayName;
    if (input.isLocal !== undefined) rec.isLocal = input.isLocal;
    if (input.isFree !== undefined) rec.isFree = input.isFree;
    if (input.authRequired !== undefined) rec.authRequired = input.authRequired;
    if (input.baseUrl !== undefined) rec.baseUrl = input.baseUrl;
    if (input.enabled !== undefined) rec.enabled = input.enabled;

    if (input.hasCredentialConfigured !== undefined) {
      const credChanged = rec.hasCredentialConfigured !== input.hasCredentialConfigured;
      rec.hasCredentialConfigured = input.hasCredentialConfigured;
      if (credChanged && input.hasCredentialConfigured) {
        // New credential requires fresh verification rather than inheriting old authFailed
        rec.authFailed = false;
        rec.verification.verified = false;
        rec.verification.evidenceKind = 'none';
      }
    }

    if (input.configured !== undefined) {
      rec.configured = input.configured;
    } else if (input.hasCredentialConfigured !== undefined || input.baseUrl !== undefined) {
      rec.configured = rec.authRequired
        ? rec.hasCredentialConfigured
        : Boolean(rec.isLocal ? rec.baseUrl : true);
    }

    if (input.models) {
      rec.availableModels = input.models.map((m) => ({ ...m }));
      for (const m of input.models) {
        for (const c of m.capabilities || []) {
          rec.capabilities.add(c);
        }
      }
    }
    if (input.capabilities) {
      for (const c of input.capabilities) {
        rec.capabilities.add(c);
      }
    }
    if (input.knownLimits) {
      rec.knownLimits = { ...rec.knownLimits, ...input.knownLimits };
    }

    rec.updatedAtMs = this.nowFn();
    return this.toPublicEntry(rec);
  }

  /**
   * Synchronizes registered/configured providers and usage health from ProviderRegistry
   * & UsageTracker without ever fabricating AVAILABLE status for unverified providers.
   */
  syncFromRegistry(
    registry: ProviderRegistry,
    ownerUid = 'local',
    usageTracker?: UsageTracker
  ): ManagedProviderEntry[] {
    const pubList = registry.listPublic(ownerUid);
    const catalog = registry.listModelCatalog(false, ownerUid);
    const effectiveUsage = usageTracker ?? registry.getUsageTracker() ?? undefined;

    const results: ManagedProviderEntry[] = [];
    for (const pub of pubList) {
      const storedCfg = registry.get(pub.name, ownerUid);
      const rec = this.syncSingleConfig(
        pub.name,
        storedCfg ?? {
          type: pub.type,
          url: pub.url,
          model: pub.model,
          key: '',
          enabled: pub.enabled,
          priority: pub.priority,
        },
        pub.hasKey,
        catalog,
        registry,
        ownerUid,
        effectiveUsage
      );
      results.push(rec);
    }
    return results;
  }

  private syncSingleConfig(
    providerName: string,
    cfg: ProviderConfig,
    hasPublicKey: boolean,
    catalog: ModelCatalogEntry[],
    registry: ProviderRegistry,
    ownerUid: string,
    usageTracker?: UsageTracker
  ): ManagedProviderEntry {
    const rec = this.ensureEntry(ownerUid, providerName);
    const lower = providerName.toLowerCase();
    const isLocal = LOCAL_PROVIDER_RE.test(lower) || cfg.type === 'ollama' || cfg.type === 'lm_studio';
    const modelsForProv = catalog.filter(
      (m) => m.providerName.toLowerCase() === lower
    );

    const hasCred = Boolean(
      hasPublicKey ||
        (cfg.key && cfg.key.trim()) ||
        (cfg.backupKeys && cfg.backupKeys.some((k) => Boolean(k.key?.trim() && k.enabled !== false))) ||
        registry.hasHealthyKey(providerName, ownerUid)
    );
    const authRequired = !isLocal && !lower.includes('pollinations');
    const configured = authRequired
      ? hasCred
      : isLocal
        ? Boolean(cfg.url?.trim())
        : true;

    rec.displayName = providerName;
    rec.isLocal = isLocal;
    rec.isFree =
      modelsForProv.some((m) => m.tier === 'free' || m.freeModeAllowed) ||
      FREE_PROVIDER_RE.test(lower);
    rec.authRequired = authRequired;
    rec.hasCredentialConfigured = hasCred;
    rec.enabled = Boolean(cfg.enabled);
    rec.configured = configured;
    rec.baseUrl = cfg.url;
    if (modelsForProv.length > 0) {
      rec.availableModels = modelsForProv.map((m) => ({ ...m }));
      for (const m of modelsForProv) {
        for (const c of m.capabilities || []) {
          rec.capabilities.add(c);
        }
      }
    } else if (cfg.model) {
      rec.availableModels = [
        {
          id: cfg.model,
          providerName,
          displayName: cfg.model,
          capabilities: Array.from(rec.capabilities),
          tier: rec.isFree ? 'free' : 'paid',
          freeModeAllowed: rec.isFree,
          contextWindow: 64_000,
          source: 'custom',
        },
      ];
    }

    // Pull cooldowns & quotas from UsageTracker
    if (usageTracker) {
      const cd = usageTracker.getCooldown(providerName, cfg.model, ownerUid);
      if (cd && cd.until > this.nowFn()) {
        rec.cooldownUntilMs = cd.until;
        rec.cooldownReason = sanitizeMessage(cd.reason, 180);
        rec.wasCooldownOrOpen = true;
      }
      const quota = usageTracker.getRateLimitQuota?.(providerName, ownerUid);
      if (quota) {
        rec.knownLimits = {
          ...rec.knownLimits,
          rpm: quota.limitRequests ?? rec.knownLimits.rpm,
          tpm: quota.limitTokens ?? rec.knownLimits.tpm,
          remainingRequests: quota.remainingRequests,
          remainingTokens: quota.remainingTokens,
          resetAt: quota.resetRequests ?? quota.resetTokens ?? rec.knownLimits.resetAt ?? null,
        };
      }
    }

    // Pull circuit breaker / health from ProviderRetryManager if attached
    if (this.retryManager && cfg.model) {
      const cb = this.retryManager.getCircuitBreakerState(providerName, cfg.model);
      rec.circuitBreaker = {
        state: cb.state,
        openUntilMs: cb.openUntil ? Date.parse(cb.openUntil) : null,
        consecutiveFailures: cb.consecutiveFailures,
        lastErrorType: cb.lastErrorType,
      };
      if (cb.state === 'OPEN' || cb.state === 'HALF_OPEN') {
        rec.wasCooldownOrOpen = true;
      }
      const health = this.retryManager.getHealth(providerName);
      if (health.status === 'AUTH_FAILED') rec.authFailed = true;
      if (health.status === 'QUOTA_EXHAUSTED') rec.quotaExhausted = true;
      if (health.status === 'UNAVAILABLE' && !rec.unavailableReason) {
        rec.unavailableReason = health.lastErrorReason || 'Proveedor marcado como no disponible.';
      }
      if (health.status === 'HEALTHY' && !rec.verification.verified) {
        const obsMs = Date.parse(health.lastObservedAt);
        if (Number.isFinite(obsMs) && this.nowFn() - obsMs <= rec.verification.ttlMs) {
          rec.verification.verified = true;
          rec.verification.evidenceKind = 'live_execution';
          rec.verification.lastVerifiedAtMs = obsMs;
          rec.verification.lastCheckedAtMs = obsMs;
          rec.verification.detail = 'Evidencia reciente en ProviderRetryManager';
        }
      }
    }

    rec.updatedAtMs = this.nowFn();
    return this.toPublicEntry(rec);
  }

  /**
   * Computes exact availability state from evidence, cooldowns, auth state & circuit breakers.
   */
  computeState(rec: InternalProviderState): ProviderAvailabilityState {
    const now = this.nowFn();

    if (!rec.enabled) {
      return 'DISABLED';
    }

    if (rec.authFailed) {
      return 'AUTH_REQUIRED';
    }

    if (rec.quotaExhausted) {
      return 'QUOTA_EXHAUSTED';
    }

    if (rec.circuitBreaker.state === 'OPEN') {
      if (rec.circuitBreaker.openUntilMs && now < rec.circuitBreaker.openUntilMs) {
        return 'CIRCUIT_OPEN';
      }
      rec.circuitBreaker.state = 'HALF_OPEN';
      rec.wasCooldownOrOpen = true;
      return 'RECOVERING';
    }

    if (rec.circuitBreaker.state === 'HALF_OPEN') {
      return 'RECOVERING';
    }

    if (rec.cooldownUntilMs !== null) {
      if (now < rec.cooldownUntilMs) {
        return 'RATE_LIMITED';
      }
      // Cooldown just expired -> RECOVERING until verified
      rec.cooldownUntilMs = null;
      rec.wasCooldownOrOpen = true;
      return 'RECOVERING';
    }

    if (rec.unavailableReason) {
      return 'UNAVAILABLE';
    }

    if (!rec.configured) {
      if (rec.authRequired && !rec.hasCredentialConfigured) {
        return 'REGISTERED';
      }
      return 'REGISTERED';
    }

    if (rec.wasCooldownOrOpen && !rec.verification.verified) {
      return 'RECOVERING';
    }

    if (rec.authRequired && !rec.hasCredentialConfigured) {
      return 'AUTH_REQUIRED';
    }

    // Strict verifiable evidence check for AVAILABLE
    if (
      rec.verification.verified &&
      rec.verification.lastVerifiedAtMs !== null &&
      now - rec.verification.lastVerifiedAtMs <= rec.verification.ttlMs
    ) {
      return 'AVAILABLE';
    }

    return 'CONFIGURED';
  }

  getProviderEntry(providerId: string, ownerUid = 'local'): ManagedProviderEntry | null {
    const rec = this.entries.get(this.key(ownerUid, providerId));
    return rec ? this.toPublicEntry(rec) : null;
  }

  getProviderState(providerId: string, ownerUid = 'local'): ProviderAvailabilityState {
    const rec = this.entries.get(this.key(ownerUid, providerId));
    if (!rec) return 'REGISTERED';
    return this.computeState(rec);
  }

  listProviders(ownerUid = 'local'): ManagedProviderEntry[] {
    const prefix = `${(ownerUid || 'local').trim()}::`;
    const list: ManagedProviderEntry[] = [];
    for (const [k, rec] of this.entries.entries()) {
      if (k.startsWith(prefix)) {
        list.push(this.toPublicEntry(rec));
      }
    }
    return list.sort((a, b) => {
      const rank = (s: ProviderAvailabilityState) =>
        s === 'AVAILABLE'
          ? 0
          : s === 'RECOVERING'
            ? 1
            : s === 'CONFIGURED'
              ? 2
              : s === 'RATE_LIMITED'
                ? 3
                : s === 'REGISTERED'
                  ? 4
                  : 5;
      const diff = rank(a.state) - rank(b.state);
      if (diff !== 0) return diff;
      if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      return a.providerId.localeCompare(b.providerId);
    });
  }

  /**
   * Returns only providers that pass availability checks.
   * When strictVerifiedOnly = true (default), ONLY AVAILABLE or RECOVERING providers are returned
   * (never REGISTERED or unverified CONFIGURED).
   */
  getSelectableProviders(
    ownerUid = 'local',
    options?: {
      strictVerifiedOnly?: boolean;
      freeOnly?: boolean;
      requiredCapabilities?: ModelCapability[];
      includeRecovering?: boolean;
    }
  ): ManagedProviderEntry[] {
    const strict = options?.strictVerifiedOnly !== false;
    const includeRecovering = options?.includeRecovering !== false;
    return this.listProviders(ownerUid).filter((entry) => {
      if (options?.freeOnly && !entry.isFree && !entry.isLocal) return false;
      if (entry.state === 'AVAILABLE') {
        // valid
      } else if (entry.state === 'RECOVERING' && includeRecovering) {
        // valid for probe/recovery
      } else if (!strict && entry.state === 'CONFIGURED') {
        // pragmatic fallback when strict probe hasn't run yet
      } else {
        return false;
      }
      if (options?.requiredCapabilities && options.requiredCapabilities.length > 0) {
        const hasAnyModel =
          entry.availableModels.length === 0
            ? options.requiredCapabilities.every((c) => entry.capabilities.includes(c))
            : entry.availableModels.some((m) =>
                !m.deprecated && options.requiredCapabilities!.every((c) => m.capabilities.includes(c))
              );
        if (!hasAnyModel) return false;
      }
      return true;
    });
  }

  recordExecutionSuccess(options: {
    ownerUid?: string;
    providerId: string;
    modelId?: string;
    latencyMs?: number;
    evidenceKind?: 'probe' | 'live_execution' | 'local_socket' | 'manual_test';
    detail?: string;
  }): ManagedProviderEntry {
    const rec = this.ensureEntry(options.ownerUid || 'local', options.providerId);
    this.applySuccessToRecord(
      rec,
      options.modelId,
      options.latencyMs ?? 0,
      options.evidenceKind || 'live_execution',
      options.detail || `Respuesta verificada (${options.modelId || 'default'})`
    );
    return this.toPublicEntry(rec);
  }

  private applySuccessToRecord(
    rec: InternalProviderState,
    modelId: string | undefined,
    latencyMs: number,
    evidenceKind: 'probe' | 'live_execution' | 'local_socket' | 'manual_test',
    detail: string
  ): void {
    const now = this.nowFn();
    rec.configured = true;
    rec.authFailed = false;
    rec.quotaExhausted = false;
    rec.unavailableReason = undefined;
    rec.cooldownUntilMs = null;
    rec.cooldownReason = undefined;
    rec.wasCooldownOrOpen = false;
    rec.circuitBreaker = {
      state: 'CLOSED',
      openUntilMs: null,
      consecutiveFailures: 0,
    };
    if (Number.isFinite(latencyMs) && latencyMs >= 0) {
      rec.lastLatencyMs = Math.round(latencyMs);
      rec.latencyTotalMs += Math.round(latencyMs);
      rec.latencySamples += 1;
    }
    rec.verification = {
      verified: true,
      evidenceKind,
      lastVerifiedAtMs: now,
      lastCheckedAtMs: now,
      ttlMs: this.evidenceTtlMs,
      detail: redactSecrets(detail).slice(0, 160),
    };
    if (modelId && rec.availableModels.length === 0) {
      rec.availableModels.push({
        id: modelId,
        providerName: rec.providerId,
        displayName: modelId,
        capabilities: Array.from(rec.capabilities),
        tier: rec.isFree ? 'free' : 'paid',
        freeModeAllowed: rec.isFree,
        contextWindow: 64_000,
        source: 'discovered',
      });
    }
    rec.updatedAtMs = now;
  }

  recordExecutionFailure(options: {
    ownerUid?: string;
    providerId: string;
    modelId?: string;
    error: unknown;
    httpStatus?: number;
    headers?: Record<string, string | undefined> | Headers | null;
    latencyMs?: number;
    hasBackupKey?: boolean;
  }): { entry: ManagedProviderEntry; classification: ProviderErrorClassification } {
    const rec = this.ensureEntry(options.ownerUid || 'local', options.providerId);
    const classification =
      typeof options.error === 'object' &&
      options.error !== null &&
      'errorType' in options.error &&
      'retryDecision' in options.error
        ? (options.error as ProviderErrorClassification)
        : classifyProviderError(options.error, {
            httpStatus: options.httpStatus,
            headers: options.headers,
            nowMs: this.nowFn(),
            hasBackupKey: options.hasBackupKey,
          });
    this.applyFailureToRecord(rec, options.modelId, classification, options.latencyMs);
    return { entry: this.toPublicEntry(rec), classification };
  }

  private applyFailureToRecord(
    rec: InternalProviderState,
    modelId: string | undefined,
    cls: ProviderErrorClassification,
    latencyMs?: number
  ): void {
    const now = this.nowFn();
    rec.verification.lastCheckedAtMs = now;
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0) {
      rec.lastLatencyMs = Math.round(latencyMs);
    }

    rec.recentErrors.unshift({
      timestamp: new Date(now).toISOString(),
      errorType: cls.errorType,
      httpStatus: cls.httpStatus,
      modelId,
      message: sanitizeMessage(cls.reason, 200),
    });
    if (rec.recentErrors.length > MAX_RECENT_ERRORS) {
      rec.recentErrors.length = MAX_RECENT_ERRORS;
    }

    if (cls.errorType === 'HTTP_401' || cls.errorType === 'INVALID_API_KEY' || cls.errorType === 'HTTP_403') {
      rec.authFailed = true;
      rec.verification.verified = false;
      rec.verification.detail = sanitizeMessage(cls.reason, 160);
    } else if (cls.errorType === 'HTTP_402' || cls.errorType === 'QUOTA_EXHAUSTED') {
      rec.quotaExhausted = true;
      rec.verification.verified = false;
      rec.verification.detail = sanitizeMessage(cls.reason, 160);
    } else if (cls.errorType === 'HTTP_429') {
      const cooldownMs = Math.max(1_000, cls.retryAfterMs ?? 15_000);
      rec.cooldownUntilMs = now + cooldownMs;
      rec.cooldownReason = sanitizeMessage(cls.reason, 160);
      rec.wasCooldownOrOpen = true;
      rec.verification.verified = false;
    } else if (
      cls.errorType === 'CONNECTION_REFUSED' ||
      cls.errorType === 'DNS_ERROR' ||
      cls.errorType === 'HTTP_503' ||
      cls.errorType === 'TIMEOUT' ||
      cls.errorType === 'HTTP_500' ||
      cls.errorType === 'HTTP_502' ||
      cls.errorType === 'HTTP_504'
    ) {
      rec.circuitBreaker.consecutiveFailures += 1;
      rec.circuitBreaker.lastErrorType = cls.errorType;
      rec.unavailableReason = sanitizeMessage(cls.reason, 160);
      rec.verification.verified = false;
      if (this.retryManager && modelId) {
        const cb = this.retryManager.getCircuitBreakerState(rec.providerId, modelId);
        rec.circuitBreaker.state = cb.state;
        rec.circuitBreaker.openUntilMs = cb.openUntil ? Date.parse(cb.openUntil) : null;
        if (cb.state === 'OPEN') rec.wasCooldownOrOpen = true;
      } else if (rec.circuitBreaker.consecutiveFailures >= 3) {
        rec.circuitBreaker.state = 'OPEN';
        rec.circuitBreaker.openUntilMs = now + 30_000;
        rec.wasCooldownOrOpen = true;
      }
    } else if (cls.errorType === 'HTTP_404' || cls.errorType === 'MODEL_NOT_FOUND' || cls.errorType === 'MODEL_RETIRED' || cls.errorType === 'HTTP_410') {
      if (modelId) {
        rec.availableModels = rec.availableModels.map((m) =>
          m.id === modelId ? { ...m, deprecated: true } : m
        );
      }
    }

    rec.updatedAtMs = now;
  }

  /**
   * Executes a real availability probe against a configured provider and updates
   * state based strictly on verifiable probe outcome.
   */
  async probeProvider(options: {
    ownerUid?: string;
    providerId: string;
    registry?: ProviderRegistry;
    probeFn?: () => Promise<{ ok: boolean; error?: unknown; httpStatus?: number; models?: ModelCatalogEntry[]; detail?: string }>;
  }): Promise<ManagedProviderEntry> {
    const ownerUid = options.ownerUid || 'local';
    const rec = this.ensureEntry(ownerUid, options.providerId);
    const nowStart = this.nowFn();
    rec.verification.lastCheckedAtMs = nowStart;

    if (!rec.enabled) {
      rec.updatedAtMs = nowStart;
      return this.toPublicEntry(rec);
    }

    if (options.probeFn) {
      try {
        const out = await options.probeFn();
        const lat = Math.max(0, this.nowFn() - nowStart);
        if (out.models && out.models.length > 0) {
          rec.availableModels = out.models.map((m) => ({ ...m }));
        }
        if (out.ok) {
          const targetModels = Array.from(
            new Set(
              [rec.availableModels[0]?.id, ...rec.availableModels.map((m) => m.id)].filter(Boolean)
            )
          );
          for (const mid of targetModels) {
            this.retryManager?.recordSuccess({
              providerId: rec.providerId,
              modelId: mid,
              latencyMs: lat,
            });
          }
          this.applySuccessToRecord(
            rec,
            rec.availableModels[0]?.id,
            lat,
            rec.isLocal ? 'local_socket' : 'probe',
            out.detail || 'Probe verificado exitosamente.'
          );
        } else {
          const cls = classifyProviderError(out.error || new Error(out.detail || 'Probe fallido'), {
            httpStatus: out.httpStatus,
            nowMs: this.nowFn(),
          });
          this.applyFailureToRecord(rec, rec.availableModels[0]?.id, cls, lat);
        }
      } catch (err) {
        const lat = Math.max(0, this.nowFn() - nowStart);
        const cls = classifyProviderError(err, { nowMs: this.nowFn() });
        this.applyFailureToRecord(rec, rec.availableModels[0]?.id, cls, lat);
      }
      return this.toPublicEntry(rec);
    }

    if (options.registry) {
      const cfg = options.registry.get(options.providerId, ownerUid);
      if (!cfg) {
        const cls = classifyProviderError(new Error(`Proveedor "${options.providerId}" no encontrado`), {
          nowMs: this.nowFn(),
        });
        this.applyFailureToRecord(rec, rec.availableModels[0]?.id, cls, 0);
        return this.toPublicEntry(rec);
      }
      try {
        const res = await options.registry.testConnection(options.providerId, {
          type: cfg.type,
          url: cfg.url,
          model: cfg.model,
          useStoredKey: true,
          ownerUid,
        });
        const lat = Math.max(0, this.nowFn() - nowStart);
        const resolvedMid = res.resolvedModel || cfg.model || rec.availableModels[0]?.id;
        if (resolvedMid) {
          this.retryManager?.recordSuccess({
            providerId: rec.providerId,
            modelId: resolvedMid,
            latencyMs: lat,
          });
        }
        this.applySuccessToRecord(
          rec,
          resolvedMid,
          lat,
          rec.isLocal ? 'local_socket' : 'probe',
          res.response ? `Conexión verificada (${res.resolvedModel})` : 'Conexión verificada'
        );
      } catch (err) {
        const lat = Math.max(0, this.nowFn() - nowStart);
        const cls = classifyProviderError(err, { nowMs: this.nowFn() });
        this.applyFailureToRecord(rec, cfg.model || rec.availableModels[0]?.id, cls, lat);
      }
    }

    return this.toPublicEntry(rec);
  }

  recordProviderSwitch(entry: Omit<ProviderSwitchLogEntry, 'id' | 'timestamp'>): ProviderSwitchLogEntry {
    const rec: ProviderSwitchLogEntry = {
      ...entry,
      id: `sw-${crypto.randomUUID().slice(0, 10)}`,
      timestamp: new Date(this.nowFn()).toISOString(),
      reason: sanitizeMessage(entry.reason, 220),
    };
    this.switchLog.unshift(rec);
    if (this.switchLog.length > MAX_SWITCH_LOG) {
      this.switchLog.length = MAX_SWITCH_LOG;
    }
    return rec;
  }

  getObservabilitySnapshot(
    ownerUid = 'local',
    options?: { projectId?: string }
  ): IntelligentProviderObservabilitySnapshot {
    const now = this.nowFn();
    const providers = this.listProviders(ownerUid);
    const byState: Record<ProviderAvailabilityState, string[]> = {
      REGISTERED: [],
      CONFIGURED: [],
      AVAILABLE: [],
      UNAVAILABLE: [],
      RATE_LIMITED: [],
      AUTH_REQUIRED: [],
      QUOTA_EXHAUSTED: [],
      CIRCUIT_OPEN: [],
      RECOVERING: [],
      DISABLED: [],
    };
    let totalModels = 0;
    let activeCooldowns = 0;
    let openCircuitBreakers = 0;

    for (const p of providers) {
      byState[p.state].push(p.providerId);
      totalModels += p.availableModels.filter((m) => !m.deprecated).length;
      if (p.cooldownUntil && Date.parse(p.cooldownUntil) > now) activeCooldowns += 1;
      if (p.circuitBreaker.state === 'OPEN') openCircuitBreakers += 1;
    }

    const scopedSwitches = this.switchLog.filter((s) => {
      if (ownerUid !== '*' && s.ownerUid !== ownerUid) return false;
      if (options?.projectId && s.projectId && s.projectId !== options.projectId) return false;
      return true;
    });

    return {
      generatedAt: new Date(now).toISOString(),
      ownerUid,
      totals: {
        registered: byState.REGISTERED.length,
        configured: byState.CONFIGURED.length,
        available: byState.AVAILABLE.length,
        unavailable: byState.UNAVAILABLE.length,
        rateLimited: byState.RATE_LIMITED.length,
        authRequired: byState.AUTH_REQUIRED.length,
        quotaExhausted: byState.QUOTA_EXHAUSTED.length,
        circuitOpen: byState.CIRCUIT_OPEN.length,
        recovering: byState.RECOVERING.length,
        disabled: byState.DISABLED.length,
        totalModels,
        providerSwitches: scopedSwitches.length,
        activeCooldowns,
        openCircuitBreakers,
      },
      byState,
      providers,
      recentSwitches: scopedSwitches.slice(0, 30),
    };
  }

  private toPublicEntry(rec: InternalProviderState): ManagedProviderEntry {
    const state = this.computeState(rec);
    const now = this.nowFn();
    const verifiedValid =
      rec.verification.verified &&
      rec.verification.lastVerifiedAtMs !== null &&
      now - rec.verification.lastVerifiedAtMs <= rec.verification.ttlMs;

    const recoveryState: ManagedProviderEntry['recoveryState'] =
      state === 'RATE_LIMITED' || state === 'CIRCUIT_OPEN'
        ? 'COOLDOWN'
        : state === 'RECOVERING'
          ? 'HALF_OPEN_PROBE'
          : rec.wasCooldownOrOpen === false && rec.verification.verified
            ? 'RECOVERED'
            : 'IDLE';

    return {
      providerId: rec.providerId,
      displayName: rec.displayName,
      isLocal: rec.isLocal,
      isFree: rec.isFree,
      authRequired: rec.authRequired,
      hasCredentialConfigured: rec.hasCredentialConfigured,
      enabled: rec.enabled,
      configured: rec.configured,
      state,
      availableModels: rec.availableModels.map((m) => ({ ...m })),
      capabilities: Array.from(rec.capabilities),
      knownLimits: { ...rec.knownLimits },
      avgLatencyMs:
        rec.latencySamples > 0 ? Math.round(rec.latencyTotalMs / rec.latencySamples) : null,
      lastLatencyMs: rec.lastLatencyMs,
      latencySamples: rec.latencySamples,
      recentErrors: rec.recentErrors.map((e) => ({ ...e })),
      circuitBreaker: {
        state: rec.circuitBreaker.state,
        openUntil: rec.circuitBreaker.openUntilMs
          ? new Date(rec.circuitBreaker.openUntilMs).toISOString()
          : null,
        consecutiveFailures: rec.circuitBreaker.consecutiveFailures,
        lastErrorType: rec.circuitBreaker.lastErrorType,
      },
      cooldownUntil:
        rec.cooldownUntilMs && rec.cooldownUntilMs > now
          ? new Date(rec.cooldownUntilMs).toISOString()
          : null,
      cooldownReason: rec.cooldownReason,
      recoveryState,
      verification: {
        verified: verifiedValid,
        evidenceKind: rec.verification.evidenceKind,
        lastVerifiedAt: rec.verification.lastVerifiedAtMs
          ? new Date(rec.verification.lastVerifiedAtMs).toISOString()
          : null,
        lastCheckedAt: rec.verification.lastCheckedAtMs
          ? new Date(rec.verification.lastCheckedAtMs).toISOString()
          : null,
        ttlMs: rec.verification.ttlMs,
        detail: rec.verification.detail,
      },
      updatedAt: new Date(rec.updatedAtMs).toISOString(),
    };
  }
}
