import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../cryptoVault.ts';
import type {
  AgentBudgetManager,
  BudgetIdentity,
  BudgetMode,
  HierarchicalBudgetLimits,
} from './agentBudgetManager.ts';

/**
 * M-005 — Centralized Intelligent Provider Retry, Circuit Breaker, Health Monitor,
 * Idempotency & Fallback Recovery Manager for MINATO AI STUDIO 5.4.0.
 *
 * Guarantees:
 * - M-001 strict isolation (ownerUid, projectId, sessionId, executionId) for attempt logs & idempotency
 * - Explicit global scope for provider/model health & circuit breakers (zero private project data, zero secrets)
 * - M-002 honesty (HTTP 200 with empty/malformed body is NEVER treated as valid success)
 * - M-003 unified outcomes (exhausted retries/providers/budgets report truthful failure/blocked states)
 * - M-004 budget enforcement (every retry that hits a provider reserves and settles budget honestly)
 */

export type ProviderErrorType =
  | 'HTTP_400'
  | 'HTTP_401'
  | 'HTTP_402'
  | 'HTTP_403'
  | 'HTTP_404'
  | 'HTTP_408'
  | 'HTTP_409'
  | 'HTTP_410'
  | 'HTTP_413'
  | 'HTTP_429'
  | 'HTTP_500'
  | 'HTTP_502'
  | 'HTTP_503'
  | 'HTTP_504'
  | 'DNS_ERROR'
  | 'TLS_ERROR'
  | 'CONNECTION_REFUSED'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'INVALID_RESPONSE'
  | 'MALFORMED_JSON'
  | 'MODEL_NOT_FOUND'
  | 'MODEL_RETIRED'
  | 'QUOTA_EXHAUSTED'
  | 'INVALID_API_KEY'
  | 'CAPABILITY_MISMATCH'
  | 'CANCELLED'
  | 'UNKNOWN_ERROR';

export type RetryDecision =
  | 'RETRY_SAME_PROVIDER'
  | 'RETRY_WITH_COMPACTION'
  | 'ROTATE_KEY'
  | 'FALLBACK_PROVIDER'
  | 'BLOCK_NO_RETRY'
  | 'RESOLVE_CONFLICT'
  | 'ABORT_CANCELLED';

export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export type ProviderHealthStatus =
  | 'HEALTHY'
  | 'DEGRADED'
  | 'UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'QUOTA_EXHAUSTED'
  | 'AUTH_FAILED'
  | 'MODEL_UNAVAILABLE'
  | 'UNKNOWN';

export type IdempotencyState =
  | 'NOT_SENT'
  | 'SENT_NO_RESPONSE'
  | 'COMPLETED'
  | 'COMPLETED_RESPONSE_LOST'
  | 'UNKNOWN';

export type ProviderCapability =
  | 'chat'
  | 'streaming'
  | 'tools'
  | 'vision'
  | 'json_mode'
  | 'reasoning'
  | 'long_context'
  | 'embeddings';

export interface ProviderErrorClassification {
  errorType: ProviderErrorType;
  httpStatus?: number;
  retryable: boolean;
  fallbackEligible: boolean;
  shouldRotateKey: boolean;
  shouldCompact: boolean;
  countsTowardCircuitBreaker: boolean;
  healthImpact: ProviderHealthStatus | null;
  retryAfterMs: number | null;
  retryDecision: RetryDecision;
  reason: string;
}

export interface RetryPolicyConfig {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  backoffFactor: number;
  jitterRatio: number;
  respectRetryAfter: boolean;
  maxRetriesPerExecution: number;
  maxRetriesPerTask: number;
  maxConcurrentRetries: number;
  circuitFailureThreshold: number;
  circuitOpenDurationMs: number;
  halfOpenMaxProbes: number;
  halfOpenSuccessThreshold: number;
  degradedFailureThreshold: number;
  healthStaleMs: number;
}

export const RETRY_POLICY_HARD_LIMITS: Readonly<{
  maxAttempts: number;
  maxDelayMs: number;
  maxRetriesPerExecution: number;
  maxRetriesPerTask: number;
  maxConcurrentRetries: number;
}> = Object.freeze({
  maxAttempts: 6,
  maxDelayMs: 60_000,
  maxRetriesPerExecution: 24,
  maxRetriesPerTask: 48,
  maxConcurrentRetries: 12,
});

export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicyConfig> = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 250,
  maxDelayMs: 15_000,
  backoffFactor: 2,
  jitterRatio: 0.25,
  respectRetryAfter: true,
  maxRetriesPerExecution: 8,
  maxRetriesPerTask: 16,
  maxConcurrentRetries: 4,
  circuitFailureThreshold: 3,
  circuitOpenDurationMs: 30_000,
  halfOpenMaxProbes: 2,
  halfOpenSuccessThreshold: 2,
  degradedFailureThreshold: 1,
  healthStaleMs: 300_000,
});

export interface RetryAttemptRecord {
  id: string;
  ownerUid: string;
  providerId: string;
  modelId: string;
  requestId: string;
  executionId: string;
  projectId: string;
  sessionId: string;
  taskId?: string;
  attemptNumber: number;
  errorType?: ProviderErrorType;
  httpStatus?: number;
  retryDecision: RetryDecision | 'SUCCEEDED';
  timestamp: string;
  nextRetryAt?: string;
  waitMs?: number;
  budgetReservationId?: string;
  switchedFromProviderId?: string;
  switchedFromModelId?: string;
  idempotencyState?: IdempotencyState;
  detail: string;
}

export interface CircuitBreakerRecord {
  key: string;
  scope: 'global';
  providerId: string;
  modelId: string;
  state: CircuitBreakerState;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  totalFailures: number;
  totalSuccesses: number;
  openedAt?: string;
  openUntil?: string;
  halfOpenInFlight: number;
  lastErrorType?: ProviderErrorType;
  lastUpdatedAt: string;
}

export interface ProviderHealthRecord {
  key: string;
  scope: 'global';
  providerId: string;
  modelId?: string;
  status: ProviderHealthStatus;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  totalRequests: number;
  totalFailures: number;
  lastLatencyMs?: number;
  lastHttpStatus?: number;
  lastErrorType?: ProviderErrorType;
  lastErrorReason?: string;
  rateLimitUntil?: string;
  lastObservedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  ownerUid: string;
  projectId: string;
  sessionId: string;
  executionId: string;
  requestId: string;
  providerId: string;
  modelId: string;
  state: IdempotencyState;
  supportsProviderIdempotency: boolean;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  lastErrorType?: ProviderErrorType;
  resultHash?: string;
}

export interface ProviderCandidateSpec {
  providerId: string;
  modelId: string;
  capabilities: ProviderCapability[];
  isFree?: boolean;
  supportsIdempotencyKey?: boolean;
  priority?: number;
  maxContextTokens?: number;
}

export interface FallbackSelectionResult {
  selected: ProviderCandidateSpec | null;
  skipped: Array<{
    providerId: string;
    modelId: string;
    reason: string;
  }>;
}

export interface ProviderUsagePayload {
  inputTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  cachedTokens?: number | null;
  totalTokens?: number | null;
  source?: 'provider_reported' | 'minato_estimated' | 'unknown';
}

export interface ManagedRequestOutcome<T> {
  ok: boolean;
  value?: T;
  providerId: string;
  modelId: string;
  requestId: string;
  idempotencyKey: string;
  idempotencyState: IdempotencyState;
  attemptsMade: number;
  retriesMade: number;
  providerSwitched: boolean;
  switchedFrom?: { providerId: string; modelId: string };
  totalWaitMs: number;
  lastErrorType?: ProviderErrorType;
  lastErrorReason?: string;
  nonRecoverable: boolean;
  haltedByBudget: boolean;
  haltedByCancellation: boolean;
  haltedByIdempotency: boolean;
  retryTokensConfirmed: number;
  retryTokensEstimated: number;
  retryUnknownCalls: number;
  attempts: RetryAttemptRecord[];
  userMessage: string;
}

export interface ProviderRecoverySummarySnapshot {
  scope: {
    ownerUid: string;
    projectId?: string;
    sessionId?: string;
    executionId?: string;
  };
  policy: RetryPolicyConfig;
  providers: {
    healthy: ProviderHealthRecord[];
    degraded: ProviderHealthRecord[];
    unavailable: ProviderHealthRecord[];
    rateLimited: ProviderHealthRecord[];
    quotaExhausted: ProviderHealthRecord[];
    authFailed: ProviderHealthRecord[];
    modelUnavailable: ProviderHealthRecord[];
    unknown: ProviderHealthRecord[];
    all: ProviderHealthRecord[];
  };
  circuitBreakers: {
    closed: number;
    open: CircuitBreakerRecord[];
    halfOpen: CircuitBreakerRecord[];
    all: CircuitBreakerRecord[];
  };
  recentAttempts: RetryAttemptRecord[];
  totals: {
    attemptsRecorded: number;
    retriesRecorded: number;
    providerSwitches: number;
    nonRecoverableErrors: number;
    budgetHalts: number;
    idempotencyBlocks: number;
    activeConcurrentRetries: number;
  };
}

interface PersistedRetryState {
  version: 1;
  updatedAt: string;
  policy: Partial<RetryPolicyConfig>;
  globalHealth: ProviderHealthRecord[];
  globalCircuits: CircuitBreakerRecord[];
  attempts: RetryAttemptRecord[];
  idempotency: IdempotencyRecord[];
  executionRetryCounts: Record<string, number>;
  taskRetryCounts: Record<string, number>;
}

const MAX_PERSISTED_ATTEMPTS = 500;
const MAX_PERSISTED_IDEMPOTENCY = 400;
const MAX_COUNT_MAP_SIZE = 500;

function sanitizeText(raw: unknown, maxLen = 280): string {
  const str = typeof raw === 'string' ? raw : raw instanceof Error ? raw.message : String(raw ?? '');
  return redactSecrets(str).replace(/[\r\n]+/g, ' ').trim().slice(0, maxLen);
}

function clampPolicy(raw?: Partial<RetryPolicyConfig>): RetryPolicyConfig {
  const base = { ...DEFAULT_RETRY_POLICY, ...(raw || {}) };
  return {
    maxAttempts: Math.max(1, Math.min(RETRY_POLICY_HARD_LIMITS.maxAttempts, Math.floor(base.maxAttempts))),
    baseDelayMs: Math.max(0, Math.min(10_000, Math.floor(base.baseDelayMs))),
    maxDelayMs: Math.max(100, Math.min(RETRY_POLICY_HARD_LIMITS.maxDelayMs, Math.floor(base.maxDelayMs))),
    backoffFactor: Math.max(1, Math.min(5, Number(base.backoffFactor) || 2)),
    jitterRatio: Math.max(0, Math.min(1, Number(base.jitterRatio) || 0)),
    respectRetryAfter: Boolean(base.respectRetryAfter),
    maxRetriesPerExecution: Math.max(
      0,
      Math.min(RETRY_POLICY_HARD_LIMITS.maxRetriesPerExecution, Math.floor(base.maxRetriesPerExecution))
    ),
    maxRetriesPerTask: Math.max(
      0,
      Math.min(RETRY_POLICY_HARD_LIMITS.maxRetriesPerTask, Math.floor(base.maxRetriesPerTask))
    ),
    maxConcurrentRetries: Math.max(
      1,
      Math.min(RETRY_POLICY_HARD_LIMITS.maxConcurrentRetries, Math.floor(base.maxConcurrentRetries))
    ),
    circuitFailureThreshold: Math.max(1, Math.min(20, Math.floor(base.circuitFailureThreshold))),
    circuitOpenDurationMs: Math.max(1_000, Math.min(600_000, Math.floor(base.circuitOpenDurationMs))),
    halfOpenMaxProbes: Math.max(1, Math.min(5, Math.floor(base.halfOpenMaxProbes))),
    halfOpenSuccessThreshold: Math.max(1, Math.min(10, Math.floor(base.halfOpenSuccessThreshold))),
    degradedFailureThreshold: Math.max(1, Math.min(10, Math.floor(base.degradedFailureThreshold))),
    healthStaleMs: Math.max(5_000, Math.min(3_600_000, Math.floor(base.healthStaleMs))),
  };
}

function modelKey(providerId: string, modelId: string): string {
  return `${providerId.trim().toLowerCase()}::${modelId.trim().toLowerCase()}`;
}

function providerKey(providerId: string): string {
  return `${providerId.trim().toLowerCase()}::*`;
}

function parseRetryAfterMsFromInput(
  headers?: Record<string, string | undefined> | Headers | null,
  message?: string,
  nowMs = Date.now()
): number | null {
  let rawHeader = '';
  if (headers) {
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
      rawHeader =
        headers.get('retry-after') ||
        headers.get('x-retry-after') ||
        headers.get('x-ratelimit-reset-requests') ||
        '';
    } else if (typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) {
        const lk = k.toLowerCase();
        if (lk === 'retry-after' || lk === 'x-retry-after' || lk === 'x-ratelimit-reset-requests') {
          if (typeof v === 'string' && v.trim()) {
            rawHeader = v.trim();
            break;
          }
        }
      }
    }
  }
  if (rawHeader) {
    const asNum = Number(rawHeader);
    if (Number.isFinite(asNum) && asNum > 0) {
      return Math.round(asNum * 1000);
    }
    const msMatch = rawHeader.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/i);
    if (msMatch) {
      const val = Number(msMatch[1]);
      const unit = msMatch[2].toLowerCase();
      const mult = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
      return Math.round(val * mult);
    }
    const dateMs = Date.parse(rawHeader);
    if (Number.isFinite(dateMs) && dateMs > nowMs) {
      return Math.round(dateMs - nowMs);
    }
  }
  if (message) {
    const match = message.match(/retry[\s_-]*(?:after|in)\s*:?\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds|m|min|mins|minutes)?/i);
    if (match) {
      const val = Number(match[1]);
      const unit = (match[2] || 's').toLowerCase();
      const mult = unit === 'ms' ? 1 : unit.startsWith('m') ? 60_000 : 1000;
      if (Number.isFinite(val) && val > 0) return Math.round(val * mult);
    }
  }
  return null;
}

function extractHttpStatus(err: unknown, explicitStatus?: number): number | undefined {
  if (typeof explicitStatus === 'number' && Number.isFinite(explicitStatus) && explicitStatus >= 100) {
    return Math.floor(explicitStatus);
  }
  if (err && typeof err === 'object') {
    const obj = err as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
    const candidate = obj.status ?? obj.statusCode ?? obj.response?.status;
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 100) {
      return Math.floor(candidate);
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const m = msg.match(/\bHTTP\s+([45]\d{2})\b|\bstatus(?:\s+code)?\s*[:=]?\s*([45]\d{2})\b/i);
  if (m) return Number(m[1] || m[2]);
  return undefined;
}

function extractHeaders(err: unknown, explicitHeaders?: Record<string, string | undefined> | Headers | null) {
  if (explicitHeaders) return explicitHeaders;
  if (err && typeof err === 'object') {
    const obj = err as { headers?: Record<string, string | undefined> | Headers; response?: { headers?: Record<string, string | undefined> | Headers } };
    return obj.headers || obj.response?.headers || null;
  }
  return null;
}

function extractErrorCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const obj = err as { code?: unknown; cause?: { code?: unknown } };
    if (typeof obj.code === 'string' && obj.code.trim()) return obj.code.trim().toUpperCase();
    if (typeof obj.cause?.code === 'string' && obj.cause.code.trim()) return obj.cause.code.trim().toUpperCase();
  }
  return '';
}

/**
 * Strict, deterministic error classifier covering HTTP 400–504, network/DNS/TLS,
 * malformed JSON, invalid/empty HTTP 200 responses, retired/missing models, quotas,
 * invalid credentials, missing capabilities, and cancellation.
 */
export function classifyProviderError(
  err: unknown,
  options?: {
    httpStatus?: number;
    headers?: Record<string, string | undefined> | Headers | null;
    aborted?: boolean;
    nowMs?: number;
    hasBackupKey?: boolean;
    canCompactSafely?: boolean;
  }
): ProviderErrorClassification {
  const msg = sanitizeText(err, 400);
  const lower = msg.toLowerCase();
  const code = extractErrorCode(err);
  const status = extractHttpStatus(err, options?.httpStatus);
  const headers = extractHeaders(err, options?.headers);
  const retryAfterMs = parseRetryAfterMsFromInput(headers, msg, options?.nowMs);

  // 1. Cancellation — immediate abort
  if (
    options?.aborted ||
    (err instanceof Error && err.name === 'AbortError') ||
    /\b(abort(?:ed)?|user[_\s]?cancel(?:led|ed)?|cancelad[oa] por el usuario|operation aborted)\b/i.test(msg)
  ) {
    return {
      errorType: 'CANCELLED',
      httpStatus: status,
      retryable: false,
      fallbackEligible: false,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: false,
      healthImpact: null,
      retryAfterMs: null,
      retryDecision: 'ABORT_CANCELLED',
      reason: msg || 'Operación cancelada.',
    };
  }

  // 2. Capability mismatch — switch to capable alternative, never retry same provider
  if (
    code === 'CAPABILITY_MISMATCH' ||
    /\b(capability[_\s]?mismatch|unsupported capability|does not support (?:tools|vision|function calling|json_mode|streaming|embeddings)|capacidad no soportada|sin capacidad requerida)\b/i.test(lower)
  ) {
    return {
      errorType: 'CAPABILITY_MISMATCH',
      httpStatus: status,
      retryable: false,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: false,
      healthImpact: null,
      retryAfterMs: null,
      retryDecision: 'FALLBACK_PROVIDER',
      reason: msg || 'El proveedor/modelo no soporta la capacidad requerida.',
    };
  }

  // 3. Retired / gone model (410 or explicit retirement)
  if (
    status === 410 ||
    code === 'ERR_MODEL_RETIRED' ||
    /\b(err_model_retired|model[_\s]+(?:retired|deprecated|decommissioned|shutdown|sunsett?ed)|modelo retirado|modelo obsoleto|no longer available)\b/i.test(lower)
  ) {
    return {
      errorType: status === 410 ? 'HTTP_410' : 'MODEL_RETIRED',
      httpStatus: status ?? 410,
      retryable: false,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: false,
      healthImpact: 'MODEL_UNAVAILABLE',
      retryAfterMs: null,
      retryDecision: 'FALLBACK_PROVIDER',
      reason: msg || 'El modelo fue retirado o dado de baja.',
    };
  }

  // 4. HTTP 402 Payment / Credits Required -> non-retryable on same key, eligible for free/other provider fallback
  if (
    status === 402 ||
    /\b(payment required|http\s*402|pollen insuficiente|insufficient pollen|credits required)\b/i.test(lower)
  ) {
    return {
      errorType: 'HTTP_402',
      httpStatus: status ?? 402,
      retryable: false,
      fallbackEligible: true,
      shouldRotateKey: Boolean(options?.hasBackupKey),
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'QUOTA_EXHAUSTED',
      retryAfterMs,
      retryDecision: options?.hasBackupKey ? 'ROTATE_KEY' : 'FALLBACK_PROVIDER',
      reason: msg || 'Restricción de pago o cuota requerida (HTTP 402); cambiando a alternativa compatible.',
    };
  }

  // 4b. Quota exhausted (must be checked before generic 429)
  if (
    code === 'QUOTA_EXHAUSTED' ||
    /\b(quota[_\s]?exhausted|insufficient[_\s]?quota|exceeded your current quota|billing[_\s]?hard[_\s]?limit|out of credits|credit balance|cuota agotada|sin cuota|sin créditos)\b/i.test(lower)
  ) {
    return {
      errorType: 'QUOTA_EXHAUSTED',
      httpStatus: status,
      retryable: false,
      fallbackEligible: true,
      shouldRotateKey: Boolean(options?.hasBackupKey),
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'QUOTA_EXHAUSTED',
      retryAfterMs,
      retryDecision: options?.hasBackupKey ? 'ROTATE_KEY' : 'FALLBACK_PROVIDER',
      reason: msg || 'Cuota del proveedor agotada.',
    };
  }

  // 5. Invalid API key / HTTP 401
  if (
    status === 401 ||
    code === 'INVALID_API_KEY' ||
    /\b(invalid[_\s]?api[_\s]?key|api key not valid|incorrect api key|unauthorized|invalid[_\s]?key|clave inv[áa]lida|autenticaci[óo]n fallida)\b/i.test(lower)
  ) {
    const useRotate = Boolean(options?.hasBackupKey);
    return {
      errorType: status === 401 ? 'HTTP_401' : 'INVALID_API_KEY',
      httpStatus: status ?? 401,
      retryable: false,
      fallbackEligible: true,
      shouldRotateKey: useRotate,
      shouldCompact: false,
      countsTowardCircuitBreaker: !useRotate,
      healthImpact: 'AUTH_FAILED',
      retryAfterMs: null,
      retryDecision: useRotate ? 'ROTATE_KEY' : 'BLOCK_NO_RETRY',
      reason: msg || 'Credencial inválida o no autorizada (401).',
    };
  }

  // 6. Forbidden / HTTP 403 — blocked, never auto-retry
  if (status === 403 || /\b(forbidden|permission[_\s]?denied|access denied|insufficient permissions|permiso denegado)\b/i.test(lower)) {
    return {
      errorType: 'HTTP_403',
      httpStatus: status ?? 403,
      retryable: false,
      fallbackEligible: false,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: false,
      healthImpact: 'AUTH_FAILED',
      retryAfterMs: null,
      retryDecision: 'BLOCK_NO_RETRY',
      reason: msg || 'Acceso denegado (403); reintento automático bloqueado.',
    };
  }

  // 7. Bad request / HTTP 400 — do not retry or blindly switch provider
  if (status === 400 && !/\b(context|token limit|too long|maximum context)\b/i.test(lower)) {
    return {
      errorType: 'HTTP_400',
      httpStatus: 400,
      retryable: false,
      fallbackEligible: false,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: false,
      healthImpact: null,
      retryAfterMs: null,
      retryDecision: 'BLOCK_NO_RETRY',
      reason: msg || 'Solicitud inválida (400); corregir antes de reintentar.',
    };
  }

  // 8. Payload / context too large (413 or overflow message)
  if (
    status === 413 ||
    /\b(payload too large|request entity too large|context[_\s]?length[_\s]?exceeded|maximum context length|too many tokens|context_too_large)\b/i.test(lower)
  ) {
    const canCompact = options?.canCompactSafely !== false;
    return {
      errorType: 'HTTP_413',
      httpStatus: status ?? 413,
      retryable: canCompact,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: canCompact,
      countsTowardCircuitBreaker: false,
      healthImpact: null,
      retryAfterMs: null,
      retryDecision: canCompact ? 'RETRY_WITH_COMPACTION' : 'BLOCK_NO_RETRY',
      reason: msg || 'Tamaño de solicitud excedido (413).',
    };
  }

  // 9. Conflict / HTTP 409 — resolve conflict, no blind retry
  if (status === 409) {
    return {
      errorType: 'HTTP_409',
      httpStatus: 409,
      retryable: false,
      fallbackEligible: false,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: false,
      healthImpact: null,
      retryAfterMs: null,
      retryDecision: 'RESOLVE_CONFLICT',
      reason: msg || 'Conflicto de estado en proveedor (409); requiere resolución explícita.',
    };
  }

  // 10. Model not found / HTTP 404
  if (
    status === 404 ||
    code === 'MODEL_NOT_FOUND' ||
    /\b(model[_\s]?not[_\s]?found|does not exist|no such model|modelo no encontrado|modelo inexistente)\b/i.test(lower)
  ) {
    return {
      errorType: status === 404 ? 'HTTP_404' : 'MODEL_NOT_FOUND',
      httpStatus: status ?? 404,
      retryable: false,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: false,
      healthImpact: 'MODEL_UNAVAILABLE',
      retryAfterMs: null,
      retryDecision: 'FALLBACK_PROVIDER',
      reason: msg || 'Modelo o endpoint no encontrado (404).',
    };
  }

  // 10b. Upstream service overload returned via HTTP 429 (e.g., Z.AI / BigModel code 1305)
  const isUpstreamOverload =
    !lower.includes('tokens per minute') &&
    !lower.includes('requests per minute') &&
    !lower.includes('(tpm)') &&
    !lower.includes('(rpm)') &&
    !lower.includes('rate_limit_exceeded') &&
    (/"code"\s*:\s*"?1305"?/i.test(msg) ||
      /\bc[oó]digo\s+1305\b/i.test(msg) ||
      lower.includes('service may be temporarily overloaded') ||
      lower.includes('service is temporarily overloaded') ||
      lower.includes('server is temporarily overloaded') ||
      lower.includes('saturación temporal en los servidores') ||
      (lower.includes('temporarily overloaded') && !lower.includes('quota')));
  if (isUpstreamOverload) {
    return {
      errorType: 'HTTP_503',
      httpStatus: status ?? 429,
      retryable: true,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'UNAVAILABLE',
      retryAfterMs,
      retryDecision: 'RETRY_SAME_PROVIDER',
      reason: msg || 'Saturación temporal en los servidores del proveedor (código 1305).',
    };
  }

  // 11. Rate limit / HTTP 429
  if (status === 429 || /\b(rate[_\s]?limit|too many requests|rpm exceeded|tpm exceeded|l[íi]mite de tasa)\b/i.test(lower)) {
    return {
      errorType: 'HTTP_429',
      httpStatus: status ?? 429,
      retryable: true,
      fallbackEligible: true,
      shouldRotateKey: Boolean(options?.hasBackupKey),
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'RATE_LIMITED',
      retryAfterMs,
      retryDecision: options?.hasBackupKey ? 'ROTATE_KEY' : 'RETRY_SAME_PROVIDER',
      reason: msg || 'Límite de tasa alcanzado (429).',
    };
  }

  // 12. Timeout / HTTP 408 / 504
  if (status === 408) {
    return {
      errorType: 'HTTP_408',
      httpStatus: 408,
      retryable: true,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'DEGRADED',
      retryAfterMs,
      retryDecision: 'RETRY_SAME_PROVIDER',
      reason: msg || 'Timeout de solicitud (408); potencialmente recuperable.',
    };
  }
  if (status === 504) {
    return {
      errorType: 'HTTP_504',
      httpStatus: 504,
      retryable: true,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'DEGRADED',
      retryAfterMs,
      retryDecision: 'RETRY_SAME_PROVIDER',
      reason: msg || 'Gateway Timeout (504); reintentar con precaución.',
    };
  }

  // 13. Server errors 500 / 502 / 503
  if (status === 500) {
    return {
      errorType: 'HTTP_500',
      httpStatus: 500,
      retryable: true,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'DEGRADED',
      retryAfterMs,
      retryDecision: 'RETRY_SAME_PROVIDER',
      reason: msg || 'Error interno del proveedor (500).',
    };
  }
  if (status === 502) {
    return {
      errorType: 'HTTP_502',
      httpStatus: 502,
      retryable: true,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'DEGRADED',
      retryAfterMs,
      retryDecision: 'RETRY_SAME_PROVIDER',
      reason: msg || 'Bad Gateway del proveedor (502).',
    };
  }
  if (status === 503 || /\b(service unavailable|overloaded|temporarily unavailable|no disponible temporalmente)\b/i.test(lower)) {
    return {
      errorType: 'HTTP_503',
      httpStatus: status ?? 503,
      retryable: true,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'UNAVAILABLE',
      retryAfterMs,
      retryDecision: 'RETRY_SAME_PROVIDER',
      reason: msg || 'Proveedor temporalmente no disponible (503).',
    };
  }

  // 14. TLS / Certificate errors — security risk, never blindly retry
  if (
    /^(UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_|SELF_SIGNED_CERT)/.test(code) ||
    /\b(tls|ssl|certificate|cert_has_expired|unable to verify the first certificate|self[- ]signed certificate|handshake failure)\b/i.test(lower)
  ) {
    return {
      errorType: 'TLS_ERROR',
      httpStatus: status,
      retryable: false,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'UNAVAILABLE',
      retryAfterMs: null,
      retryDecision: 'BLOCK_NO_RETRY',
      reason: msg || 'Error TLS/certificado; reintento automático bloqueado por seguridad.',
    };
  }

  // 15. DNS errors
  if (
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    /\b(enotfound|eai_again|getaddrinfo|dns lookup failed|no such host|could not resolve host)\b/i.test(lower)
  ) {
    return {
      errorType: 'DNS_ERROR',
      httpStatus: status,
      retryable: code === 'EAI_AGAIN',
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'UNAVAILABLE',
      retryAfterMs: null,
      retryDecision: code === 'EAI_AGAIN' ? 'RETRY_SAME_PROVIDER' : 'FALLBACK_PROVIDER',
      reason: msg || 'Error de resolución DNS.',
    };
  }

  // 16. Connection refused
  if (code === 'ECONNREFUSED' || /\b(econnrefused|connection refused|conexi[óo]n rechazada)\b/i.test(lower)) {
    return {
      errorType: 'CONNECTION_REFUSED',
      httpStatus: status,
      retryable: false,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'UNAVAILABLE',
      retryAfterMs: null,
      retryDecision: 'FALLBACK_PROVIDER',
      reason: msg || 'Conexión rechazada por el proveedor.',
    };
  }

  // 17. Timeout (transport / client timeout)
  if (
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    (err instanceof Error && err.name === 'TimeoutError') ||
    /\b(etimedout|timed?[\s_-]?out|deadline exceeded|tiempo de espera agotado)\b/i.test(lower)
  ) {
    return {
      errorType: 'TIMEOUT',
      httpStatus: status,
      retryable: true,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'DEGRADED',
      retryAfterMs,
      retryDecision: 'RETRY_SAME_PROVIDER',
      reason: msg || 'Tiempo de espera agotado (timeout).',
    };
  }

  // 18. Generic network errors
  if (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ENETUNREACH' ||
    /\b(econnreset|enetunreach|fetch failed|socket hang up|network error|error de red)\b/i.test(lower)
  ) {
    return {
      errorType: 'NETWORK_ERROR',
      httpStatus: status,
      retryable: true,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'DEGRADED',
      retryAfterMs,
      retryDecision: 'RETRY_SAME_PROVIDER',
      reason: msg || 'Error de red transitorio.',
    };
  }

  // 19. Malformed JSON
  if (
    err instanceof SyntaxError ||
    code === 'MALFORMED_JSON' ||
    /\b(unexpected token|invalid json|malformed json|json malformado|unexpected end of json)\b/i.test(lower)
  ) {
    return {
      errorType: 'MALFORMED_JSON',
      httpStatus: status,
      retryable: true,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'DEGRADED',
      retryAfterMs: null,
      retryDecision: 'RETRY_SAME_PROVIDER',
      reason: msg || 'JSON malformado en la respuesta del proveedor.',
    };
  }

  // 20. Invalid / empty response (e.g. HTTP 200 with no usable content)
  if (
    code === 'INVALID_RESPONSE' ||
    /\b(empty response|invalid response|respuesta vac[íi]a|respuesta inv[áa]lida|missing content|no choices)\b/i.test(lower)
  ) {
    return {
      errorType: 'INVALID_RESPONSE',
      httpStatus: status,
      retryable: true,
      fallbackEligible: true,
      shouldRotateKey: false,
      shouldCompact: false,
      countsTowardCircuitBreaker: true,
      healthImpact: 'DEGRADED',
      retryAfterMs: null,
      retryDecision: 'RETRY_SAME_PROVIDER',
      reason: msg || 'El proveedor devolvió una respuesta inválida o vacía.',
    };
  }

  // 21. Unknown — conservative: do NOT assume infinitely retryable
  return {
    errorType: 'UNKNOWN_ERROR',
    httpStatus: status,
    retryable: false,
    fallbackEligible: false,
    shouldRotateKey: false,
    shouldCompact: false,
    countsTowardCircuitBreaker: true,
    healthImpact: 'DEGRADED',
    retryAfterMs: null,
    retryDecision: 'BLOCK_NO_RETRY',
    reason: msg || 'Error desconocido no clasificado como temporal.',
  };
}

export class ProviderRetryManager {
  private readonly dataFile?: string;
  private readonly budgetManager?: AgentBudgetManager;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly randomFn: () => number;
  private policy: RetryPolicyConfig;

  private readonly globalHealth = new Map<string, ProviderHealthRecord>();
  private readonly globalCircuits = new Map<string, CircuitBreakerRecord>();
  private readonly idempotencyRecords = new Map<string, IdempotencyRecord>();
  private readonly executionRetryCounts = new Map<string, number>();
  private readonly taskRetryCounts = new Map<string, number>();
  private attempts: RetryAttemptRecord[] = [];
  private activeConcurrentRetries = 0;
  private readonly stateListeners = new Set<(event: {
    type: 'success' | 'failure' | 'circuit';
    providerId: string;
    modelId: string;
    latencyMs?: number;
    classification?: ProviderErrorClassification;
    circuitState?: CircuitBreakerState;
  }) => void>();

  onStateChange(
    listener: (event: {
      type: 'success' | 'failure' | 'circuit';
      providerId: string;
      modelId: string;
      latencyMs?: number;
      classification?: ProviderErrorClassification;
      circuitState?: CircuitBreakerState;
    }) => void
  ): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private emitStateChange(event: {
    type: 'success' | 'failure' | 'circuit';
    providerId: string;
    modelId: string;
    latencyMs?: number;
    classification?: ProviderErrorClassification;
    circuitState?: CircuitBreakerState;
  }): void {
    for (const listener of this.stateListeners) {
      try {
        listener(event);
      } catch {
        // non-fatal listener guard
      }
    }
  }

  constructor(options?: {
    dataDir?: string;
    budgetManager?: AgentBudgetManager;
    policy?: Partial<RetryPolicyConfig>;
    sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
    nowFn?: () => number;
    randomFn?: () => number;
  }) {
    this.dataFile = options?.dataDir
      ? path.join(options.dataDir, 'provider-retry-recovery.json')
      : undefined;
    this.budgetManager = options?.budgetManager;
    this.policy = clampPolicy(options?.policy);
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.randomFn = options?.randomFn ?? Math.random;
    this.sleepFn =
      options?.sleepFn ??
      ((ms: number, signal?: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('Operación cancelada.', 'AbortError'));
            return;
          }
          if (ms <= 0) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            cleanup();
            resolve();
          }, ms);
          const onAbort = () => {
            clearTimeout(timer);
            cleanup();
            reject(new DOMException('Operación cancelada.', 'AbortError'));
          };
          const cleanup = () => {
            signal?.removeEventListener('abort', onAbort);
          };
          signal?.addEventListener('abort', onAbort, { once: true });
        }));

    this.load();
    if (options?.policy) {
      this.policy = clampPolicy({ ...this.policy, ...options.policy });
    }
  }

  getPolicy(): RetryPolicyConfig {
    return { ...this.policy };
  }

  updatePolicy(patch: Partial<RetryPolicyConfig>): RetryPolicyConfig {
    this.policy = clampPolicy({ ...this.policy, ...patch });
    this.persist();
    return this.getPolicy();
  }

  /**
   * Computes bounded exponential backoff with jitter and Retry-After precedence.
   */
  computeRetryDelayMs(options: {
    attemptNumber: number; // 1-indexed failed attempt count
    retryAfterMs?: number | null;
    overrideMaxDelayMs?: number;
  }): number {
    const cap = Math.max(
      100,
      Math.min(
        this.policy.maxDelayMs,
        options.overrideMaxDelayMs ?? this.policy.maxDelayMs
      )
    );
    if (
      this.policy.respectRetryAfter &&
      typeof options.retryAfterMs === 'number' &&
      Number.isFinite(options.retryAfterMs) &&
      options.retryAfterMs > 0
    ) {
      return Math.min(cap, Math.round(options.retryAfterMs));
    }
    const exp = Math.max(0, options.attemptNumber - 1);
    const raw = this.policy.baseDelayMs * Math.pow(this.policy.backoffFactor, exp);
    const bounded = Math.min(cap, raw);
    const jitterRange = bounded * this.policy.jitterRatio;
    const jitterOffset = (this.randomFn() * 2 - 1) * jitterRange;
    return Math.max(0, Math.min(cap, Math.round(bounded + jitterOffset)));
  }

  // ---- Circuit Breaker (Global scope, zero private project info) ----

  private ensureCircuit(providerId: string, modelId: string): CircuitBreakerRecord {
    const key = modelKey(providerId, modelId);
    let rec = this.globalCircuits.get(key);
    if (!rec) {
      rec = {
        key,
        scope: 'global',
        providerId,
        modelId,
        state: 'CLOSED',
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        totalFailures: 0,
        totalSuccesses: 0,
        halfOpenInFlight: 0,
        lastUpdatedAt: new Date(this.nowFn()).toISOString(),
      };
      this.globalCircuits.set(key, rec);
    }
    return rec;
  }

  getCircuitBreakerState(providerId: string, modelId: string): CircuitBreakerRecord {
    const rec = this.ensureCircuit(providerId, modelId);
    const now = this.nowFn();
    if (rec.state === 'OPEN' && rec.openUntil) {
      const openUntilMs = Date.parse(rec.openUntil);
      if (Number.isFinite(openUntilMs) && now >= openUntilMs) {
        rec.state = 'HALF_OPEN';
        rec.halfOpenInFlight = 0;
        rec.consecutiveSuccesses = 0;
        rec.lastUpdatedAt = new Date(now).toISOString();
      }
    }
    return { ...rec };
  }

  canCallProvider(providerId: string, modelId: string): {
    allowed: boolean;
    circuitState: CircuitBreakerState;
    reason?: string;
    isHalfOpenProbe: boolean;
  } {
    const rec = this.ensureCircuit(providerId, modelId);
    const now = this.nowFn();

    if (rec.state === 'OPEN') {
      const openUntilMs = rec.openUntil ? Date.parse(rec.openUntil) : 0;
      if (Number.isFinite(openUntilMs) && now < openUntilMs) {
        return {
          allowed: false,
          circuitState: 'OPEN',
          isHalfOpenProbe: false,
          reason: `Circuit breaker OPEN para ${providerId}/${modelId} hasta ${rec.openUntil}.`,
        };
      }
      rec.state = 'HALF_OPEN';
      rec.halfOpenInFlight = 0;
      rec.consecutiveSuccesses = 0;
      rec.lastUpdatedAt = new Date(now).toISOString();
    }

    if (rec.state === 'HALF_OPEN') {
      if (rec.halfOpenInFlight >= this.policy.halfOpenMaxProbes) {
        return {
          allowed: false,
          circuitState: 'HALF_OPEN',
          isHalfOpenProbe: false,
          reason: `Circuit breaker HALF_OPEN para ${providerId}/${modelId}: límite de pruebas alcanzado (${this.policy.halfOpenMaxProbes}).`,
        };
      }
      rec.halfOpenInFlight += 1;
      rec.lastUpdatedAt = new Date(now).toISOString();
      return { allowed: true, circuitState: 'HALF_OPEN', isHalfOpenProbe: true };
    }

    return { allowed: true, circuitState: 'CLOSED', isHalfOpenProbe: false };
  }

  private releaseHalfOpenSlot(providerId: string, modelId: string, isProbe: boolean): void {
    if (!isProbe) return;
    const rec = this.ensureCircuit(providerId, modelId);
    rec.halfOpenInFlight = Math.max(0, rec.halfOpenInFlight - 1);
  }

  forceCircuitState(providerId: string, modelId: string, state: CircuitBreakerState, openDurationMs?: number): CircuitBreakerRecord {
    const rec = this.ensureCircuit(providerId, modelId);
    const now = this.nowFn();
    rec.state = state;
    rec.halfOpenInFlight = 0;
    if (state === 'OPEN') {
      rec.openedAt = new Date(now).toISOString();
      rec.openUntil = new Date(now + (openDurationMs ?? this.policy.circuitOpenDurationMs)).toISOString();
    } else if (state === 'CLOSED') {
      rec.openedAt = undefined;
      rec.openUntil = undefined;
      rec.consecutiveFailures = 0;
      rec.consecutiveSuccesses = 0;
    } else {
      rec.consecutiveSuccesses = 0;
    }
    rec.lastUpdatedAt = new Date(now).toISOString();
    this.persist();
    this.emitStateChange({
      type: 'circuit',
      providerId,
      modelId,
      circuitState: state,
    });
    return { ...rec };
  }

  // ---- Health Monitor (Provider & Model granularity, global scope) ----

  private ensureHealth(providerId: string, modelId?: string): ProviderHealthRecord {
    const key = modelId ? modelKey(providerId, modelId) : providerKey(providerId);
    let rec = this.globalHealth.get(key);
    if (!rec) {
      rec = {
        key,
        scope: 'global',
        providerId,
        ...(modelId ? { modelId } : {}),
        status: 'UNKNOWN',
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        totalRequests: 0,
        totalFailures: 0,
        lastObservedAt: new Date(this.nowFn()).toISOString(),
      };
      this.globalHealth.set(key, rec);
    }
    return rec;
  }

  getHealth(providerId: string, modelId?: string): ProviderHealthRecord {
    const key = modelId ? modelKey(providerId, modelId) : providerKey(providerId);
    const rec = this.globalHealth.get(key);
    if (!rec) {
      return {
        key,
        scope: 'global',
        providerId,
        ...(modelId ? { modelId } : {}),
        status: 'UNKNOWN',
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        totalRequests: 0,
        totalFailures: 0,
        lastObservedAt: new Date(this.nowFn()).toISOString(),
      };
    }
    const now = this.nowFn();
    if (rec.status === 'RATE_LIMITED' && rec.rateLimitUntil) {
      const until = Date.parse(rec.rateLimitUntil);
      if (Number.isFinite(until) && now >= until) {
        rec.status = 'DEGRADED';
        rec.rateLimitUntil = undefined;
      }
    }
    return { ...rec };
  }

  recordSuccess(options: {
    providerId: string;
    modelId: string;
    latencyMs?: number;
    wasHalfOpenProbe?: boolean;
  }): void {
    const now = this.nowFn();
    const iso = new Date(now).toISOString();

    // Update model-level circuit breaker
    const circuit = this.ensureCircuit(options.providerId, options.modelId);
    this.releaseHalfOpenSlot(options.providerId, options.modelId, Boolean(options.wasHalfOpenProbe));
    circuit.totalSuccesses += 1;
    circuit.consecutiveSuccesses += 1;
    circuit.consecutiveFailures = 0;
    circuit.lastUpdatedAt = iso;
    if (circuit.state === 'HALF_OPEN' && circuit.consecutiveSuccesses >= this.policy.halfOpenSuccessThreshold) {
      circuit.state = 'CLOSED';
      circuit.openedAt = undefined;
      circuit.openUntil = undefined;
      circuit.halfOpenInFlight = 0;
    } else if (circuit.state === 'OPEN') {
      circuit.state = 'CLOSED';
      circuit.openedAt = undefined;
      circuit.openUntil = undefined;
      circuit.halfOpenInFlight = 0;
    }

    // Update model-level health
    const mHealth = this.ensureHealth(options.providerId, options.modelId);
    mHealth.totalRequests += 1;
    mHealth.consecutiveSuccesses += 1;
    mHealth.consecutiveFailures = 0;
    mHealth.status = 'HEALTHY';
    mHealth.lastLatencyMs = options.latencyMs;
    mHealth.lastHttpStatus = 200;
    mHealth.lastErrorType = undefined;
    mHealth.lastErrorReason = undefined;
    mHealth.rateLimitUntil = undefined;
    mHealth.lastObservedAt = iso;

    // Update provider-level aggregate health
    const pHealth = this.ensureHealth(options.providerId);
    pHealth.totalRequests += 1;
    pHealth.consecutiveSuccesses += 1;
    pHealth.consecutiveFailures = 0;
    pHealth.status = 'HEALTHY';
    pHealth.lastLatencyMs = options.latencyMs;
    pHealth.lastHttpStatus = 200;
    pHealth.rateLimitUntil = undefined;
    pHealth.lastObservedAt = iso;

    this.persist();
    this.emitStateChange({
      type: 'success',
      providerId: options.providerId,
      modelId: options.modelId,
      latencyMs: options.latencyMs,
      circuitState: circuit.state,
    });
  }

  recordFailure(options: {
    providerId: string;
    modelId: string;
    classification: ProviderErrorClassification;
    latencyMs?: number;
    wasHalfOpenProbe?: boolean;
  }): void {
    const now = this.nowFn();
    const iso = new Date(now).toISOString();
    const cls = options.classification;

    // Circuit breaker transition
    const circuit = this.ensureCircuit(options.providerId, options.modelId);
    this.releaseHalfOpenSlot(options.providerId, options.modelId, Boolean(options.wasHalfOpenProbe));
    if (cls.countsTowardCircuitBreaker) {
      circuit.totalFailures += 1;
      circuit.consecutiveFailures += 1;
      circuit.consecutiveSuccesses = 0;
      circuit.lastErrorType = cls.errorType;
      circuit.lastUpdatedAt = iso;

      if (circuit.state === 'HALF_OPEN') {
        // Single failed probe re-opens immediately to prevent retry storms
        circuit.state = 'OPEN';
        circuit.halfOpenInFlight = 0;
        circuit.openedAt = iso;
        circuit.openUntil = new Date(now + this.policy.circuitOpenDurationMs).toISOString();
      } else if (
        circuit.state === 'CLOSED' &&
        circuit.consecutiveFailures >= this.policy.circuitFailureThreshold
      ) {
        circuit.state = 'OPEN';
        circuit.halfOpenInFlight = 0;
        circuit.openedAt = iso;
        circuit.openUntil = new Date(now + this.policy.circuitOpenDurationMs).toISOString();
      }
    }

    // Model-level health (always updated strictly from observed result)
    const mHealth = this.ensureHealth(options.providerId, options.modelId);
    mHealth.totalRequests += 1;
    mHealth.totalFailures += 1;
    mHealth.consecutiveFailures += 1;
    mHealth.consecutiveSuccesses = 0;
    mHealth.lastLatencyMs = options.latencyMs;
    mHealth.lastHttpStatus = cls.httpStatus;
    mHealth.lastErrorType = cls.errorType;
    mHealth.lastErrorReason = sanitizeText(cls.reason, 220);
    mHealth.lastObservedAt = iso;
    if (cls.healthImpact) {
      mHealth.status =
        cls.healthImpact === 'DEGRADED' &&
        mHealth.consecutiveFailures >= this.policy.circuitFailureThreshold
          ? 'UNAVAILABLE'
          : cls.healthImpact;
      if (cls.healthImpact === 'RATE_LIMITED') {
        mHealth.rateLimitUntil = new Date(
          now + (cls.retryAfterMs ?? this.policy.baseDelayMs * 4)
        ).toISOString();
      }
    }

    // Provider-level health: do NOT mark provider endpoint UNAVAILABLE solely because one model is missing/retired
    const pHealth = this.ensureHealth(options.providerId);
    pHealth.totalRequests += 1;
    pHealth.totalFailures += 1;
    pHealth.lastObservedAt = iso;
    if (cls.healthImpact !== 'MODEL_UNAVAILABLE' && cls.healthImpact !== null) {
      pHealth.consecutiveFailures += 1;
      pHealth.consecutiveSuccesses = 0;
      pHealth.lastHttpStatus = cls.httpStatus;
      pHealth.lastErrorType = cls.errorType;
      pHealth.lastErrorReason = sanitizeText(cls.reason, 220);
      pHealth.status =
        cls.healthImpact === 'DEGRADED' &&
        pHealth.consecutiveFailures >= this.policy.circuitFailureThreshold
          ? 'UNAVAILABLE'
          : cls.healthImpact;
      if (cls.healthImpact === 'RATE_LIMITED') {
        pHealth.rateLimitUntil = new Date(
          now + (cls.retryAfterMs ?? this.policy.baseDelayMs * 4)
        ).toISOString();
      }
    }

    this.persist();
    this.emitStateChange({
      type: 'failure',
      providerId: options.providerId,
      modelId: options.modelId,
      latencyMs: options.latencyMs,
      classification: cls,
      circuitState: circuit.state,
    });
  }

  // ---- Idempotency Tracking ----

  beginRequest(options: {
    idempotencyKey?: string;
    ownerUid: string;
    projectId: string;
    sessionId: string;
    executionId: string;
    requestId: string;
    providerId: string;
    modelId: string;
    supportsProviderIdempotency?: boolean;
  }): { record: IdempotencyRecord; isDuplicate: boolean; safeToSend: boolean; reason?: string } {
    const key =
      options.idempotencyKey?.trim() ||
      `idem-${crypto
        .createHash('sha256')
        .update(`${options.ownerUid}:${options.projectId}:${options.executionId}:${options.requestId}`)
        .digest('hex')
        .slice(0, 20)}`;
    const nowIso = new Date(this.nowFn()).toISOString();
    const existing = this.idempotencyRecords.get(key);
    if (existing) {
      if (existing.ownerUid !== options.ownerUid || existing.projectId !== options.projectId) {
        return {
          record: { ...existing },
          isDuplicate: true,
          safeToSend: false,
          reason: 'Conflicto de aislamiento en clave de idempotencia.',
        };
      }
      if (existing.state === 'COMPLETED') {
        return {
          record: { ...existing },
          isDuplicate: true,
          safeToSend: false,
          reason: 'La solicitud ya fue completada previamente; se bloquea duplicado.',
        };
      }
      if (existing.state === 'COMPLETED_RESPONSE_LOST') {
        return {
          record: { ...existing },
          isDuplicate: true,
          safeToSend: false,
          reason: 'La solicitud se completó en el proveedor pero su respuesta se perdió; evitar reenvío duplicado.',
        };
      }
      if (existing.state === 'UNKNOWN' && !existing.supportsProviderIdempotency) {
        return {
          record: { ...existing },
          isDuplicate: true,
          safeToSend: false,
          reason: 'Estado de solicitud desconocido y proveedor sin soporte de idempotencia; reenvío bloqueado.',
        };
      }
      if (existing.state === 'SENT_NO_RESPONSE' && !existing.supportsProviderIdempotency) {
        return {
          record: { ...existing },
          isDuplicate: true,
          safeToSend: false,
          reason: 'Solicitud ya enviada sin respuesta confirmada; evitar efecto duplicado.',
        };
      }
      existing.attempts += 1;
      existing.updatedAt = nowIso;
      this.persist();
      return { record: { ...existing }, isDuplicate: true, safeToSend: true };
    }

    const created: IdempotencyRecord = {
      idempotencyKey: key,
      ownerUid: options.ownerUid,
      projectId: options.projectId,
      sessionId: options.sessionId,
      executionId: options.executionId,
      requestId: options.requestId,
      providerId: options.providerId,
      modelId: options.modelId,
      state: 'NOT_SENT',
      supportsProviderIdempotency: Boolean(options.supportsProviderIdempotency),
      attempts: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.idempotencyRecords.set(key, created);
    this.trimIdempotency();
    this.persist();
    return { record: { ...created }, isDuplicate: false, safeToSend: true };
  }

  updateIdempotencyState(
    idempotencyKey: string,
    state: IdempotencyState,
    extra?: { errorType?: ProviderErrorType; resultHash?: string; providerId?: string; modelId?: string }
  ): IdempotencyRecord | null {
    const rec = this.idempotencyRecords.get(idempotencyKey);
    if (!rec) return null;
    rec.state = state;
    rec.updatedAt = new Date(this.nowFn()).toISOString();
    if (extra?.errorType) rec.lastErrorType = extra.errorType;
    if (extra?.resultHash) rec.resultHash = extra.resultHash;
    if (extra?.providerId) rec.providerId = extra.providerId;
    if (extra?.modelId) rec.modelId = extra.modelId;
    this.persist();
    return { ...rec };
  }

  getIdempotencyRecord(idempotencyKey: string, ownerUid: string, projectId?: string): IdempotencyRecord | null {
    const rec = this.idempotencyRecords.get(idempotencyKey);
    if (!rec) return null;
    if (rec.ownerUid !== ownerUid) return null;
    if (projectId && rec.projectId !== projectId) return null;
    return { ...rec };
  }

  // ---- Fallback & Rotation Selection ----

  selectAlternativeProvider(options: {
    failedProviderId: string;
    failedModelId: string;
    classification: ProviderErrorClassification;
    requiredCapabilities: ProviderCapability[];
    candidates: ProviderCandidateSpec[];
    excludeKeys?: Set<string>;
    freeModeOnly?: boolean;
    budgetIdentity?: BudgetIdentity;
    estimatedTokens?: number;
    budgetMode?: BudgetMode;
    customBudgetLimits?: Partial<HierarchicalBudgetLimits>;
    allowAuthFallback?: boolean;
  }): FallbackSelectionResult {
    const skipped: FallbackSelectionResult['skipped'] = [];
    const eligibleForFallback =
      options.classification.fallbackEligible ||
      (Boolean(options.allowAuthFallback) &&
        (options.classification.errorType === 'HTTP_401' ||
          options.classification.errorType === 'INVALID_API_KEY' ||
          options.classification.errorType === 'HTTP_403'));
    if (!eligibleForFallback) {
      return {
        selected: null,
        skipped: [
          {
            providerId: options.failedProviderId,
            modelId: options.failedModelId,
            reason: `Error ${options.classification.errorType} no es elegible para fallback automático.`,
          },
        ],
      };
    }

    const sorted = [...options.candidates].sort(
      (a, b) => (a.priority ?? 100) - (b.priority ?? 100)
    );

    for (const candidate of sorted) {
      const cKey = modelKey(candidate.providerId, candidate.modelId);
      if (cKey === modelKey(options.failedProviderId, options.failedModelId)) continue;
      if (options.excludeKeys?.has(cKey)) {
        skipped.push({ providerId: candidate.providerId, modelId: candidate.modelId, reason: 'Ya intentado en esta ejecución.' });
        continue;
      }
      if (options.freeModeOnly && candidate.isFree === false) {
        skipped.push({ providerId: candidate.providerId, modelId: candidate.modelId, reason: 'Excluido por modo ECONOMY (requiere proveedor gratuito).' });
        continue;
      }
      const missingCaps = options.requiredCapabilities.filter(
        (cap) => !candidate.capabilities.includes(cap)
      );
      if (missingCaps.length > 0) {
        skipped.push({
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          reason: `Capacidades faltantes: ${missingCaps.join(', ')}.`,
        });
        continue;
      }
      const circuit = this.getCircuitBreakerState(candidate.providerId, candidate.modelId);
      if (circuit.state === 'OPEN') {
        skipped.push({
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          reason: `Circuit breaker OPEN hasta ${circuit.openUntil || 'próxima ventana'}.`,
        });
        continue;
      }
      if (circuit.state === 'HALF_OPEN' && circuit.halfOpenInFlight >= this.policy.halfOpenMaxProbes) {
        skipped.push({
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          reason: 'Circuit breaker HALF_OPEN sin ranuras de prueba disponibles.',
        });
        continue;
      }
      const mHealth = this.getHealth(candidate.providerId, candidate.modelId);
      if (
        mHealth.status === 'AUTH_FAILED' ||
        mHealth.status === 'QUOTA_EXHAUSTED' ||
        mHealth.status === 'MODEL_UNAVAILABLE' ||
        mHealth.status === 'UNAVAILABLE' ||
        mHealth.status === 'RATE_LIMITED'
      ) {
        skipped.push({
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          reason: `Estado de salud no operativo: ${mHealth.status}.`,
        });
        continue;
      }
      if (this.budgetManager && options.budgetIdentity) {
        const limitCheck = this.budgetManager.checkExecutionGuard({
          identity: {
            ...options.budgetIdentity,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
          },
          callSignature: `m005:fallback-check:${candidate.providerId}:${candidate.modelId}:${Date.now()}`,
          modeOverride: options.budgetMode,
          customLimits: options.customBudgetLimits,
        });
        if (!limitCheck.allowed) {
          skipped.push({
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            reason: `Presupuesto M-004 bloqueado: ${limitCheck.reason}`,
          });
          continue;
        }
      }
      return { selected: candidate, skipped };
    }

    return { selected: null, skipped };
  }

  // ---- Retry Budget Helpers ----

  private getExecutionRetryCount(ownerUid: string, projectId: string, executionId: string): number {
    return this.executionRetryCounts.get(`${ownerUid}:${projectId}:${executionId}`) ?? 0;
  }

  private incrementExecutionRetryCount(ownerUid: string, projectId: string, executionId: string): void {
    const k = `${ownerUid}:${projectId}:${executionId}`;
    this.executionRetryCounts.set(k, (this.executionRetryCounts.get(k) ?? 0) + 1);
    if (this.executionRetryCounts.size > MAX_COUNT_MAP_SIZE) {
      const oldest = this.executionRetryCounts.keys().next().value;
      if (oldest) this.executionRetryCounts.delete(oldest);
    }
  }

  private getTaskRetryCount(ownerUid: string, projectId: string, taskId: string): number {
    return this.taskRetryCounts.get(`${ownerUid}:${projectId}:${taskId}`) ?? 0;
  }

  private incrementTaskRetryCount(ownerUid: string, projectId: string, taskId: string): void {
    const k = `${ownerUid}:${projectId}:${taskId}`;
    this.taskRetryCounts.set(k, (this.taskRetryCounts.get(k) ?? 0) + 1);
    if (this.taskRetryCounts.size > MAX_COUNT_MAP_SIZE) {
      const oldest = this.taskRetryCounts.keys().next().value;
      if (oldest) this.taskRetryCounts.delete(oldest);
    }
  }

  // ---- Attempt Ledger (Isolated by ownerUid/projectId/sessionId/executionId) ----

  recordAttempt(entry: Omit<RetryAttemptRecord, 'id' | 'timestamp'> & { timestamp?: string }): RetryAttemptRecord {
    const record: RetryAttemptRecord = {
      ...entry,
      id: `rtry-${crypto.randomUUID().slice(0, 12)}`,
      timestamp: entry.timestamp || new Date(this.nowFn()).toISOString(),
      detail: sanitizeText(entry.detail, 260),
    };
    this.attempts.push(record);
    if (this.attempts.length > MAX_PERSISTED_ATTEMPTS) {
      this.attempts = this.attempts.slice(-MAX_PERSISTED_ATTEMPTS);
    }
    this.persist();
    return record;
  }

  listAttempts(filter: {
    ownerUid: string;
    projectId?: string;
    sessionId?: string;
    executionId?: string;
    limit?: number;
  }): RetryAttemptRecord[] {
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    return this.attempts
      .filter((a) => {
        if (a.ownerUid !== filter.ownerUid) return false;
        if (filter.projectId && a.projectId !== filter.projectId) return false;
        if (filter.sessionId && a.sessionId !== filter.sessionId) return false;
        if (filter.executionId && a.executionId !== filter.executionId) return false;
        return true;
      })
      .slice(-limit)
      .reverse();
  }

  // ---- Centralized Execution Orchestrator ----

  async executeWithRetry<T>(options: {
    ownerUid: string;
    projectId: string;
    sessionId: string;
    executionId: string;
    taskId?: string;
    workflowId?: string;
    runId?: string;
    agentId?: string;
    agentName?: string;
    requestId?: string;
    idempotencyKey?: string;
    initialProvider: ProviderCandidateSpec;
    fallbackCandidates?: ProviderCandidateSpec[];
    requiredCapabilities?: ProviderCapability[];
    estimatedTokens?: number;
    freeModeOnly?: boolean;
    budgetMode?: BudgetMode;
    customBudgetLimits?: Partial<HierarchicalBudgetLimits>;
    signal?: AbortSignal;
    hasBackupKey?: (providerId: string) => boolean;
    fallbackOnAuthFailure?: boolean;
    canCompactSafely?: boolean;
    onCompactContext?: () => Promise<boolean> | boolean;
    onEvent?: (event: RetryAttemptRecord) => void;
    validateResponse?: (result: T) => { valid: boolean; reason?: string; errorType?: ProviderErrorType };
    extractUsage?: (result: T) => ProviderUsagePayload | undefined;
    invoke: (ctx: {
      provider: ProviderCandidateSpec;
      attemptNumber: number;
      idempotencyKey: string;
      budgetReservationId?: string;
      signal?: AbortSignal;
      compacted: boolean;
    }) => Promise<T>;
  }): Promise<ManagedRequestOutcome<T>> {
    const requestId = options.requestId || `req-${crypto.randomUUID().slice(0, 12)}`;
    const requiredCapabilities = options.requiredCapabilities ?? ['chat'];
    const estTokens = Math.max(256, Math.floor(options.estimatedTokens ?? 1024));
    const attemptsTrace: RetryAttemptRecord[] = [];
    const triedModels = new Set<string>();

    let currentProvider = options.initialProvider;
    let switchedFrom: { providerId: string; modelId: string } | undefined;
    let providerSwitched = false;
    let compacted = false;
    let totalWaitMs = 0;
    let attemptsMade = 0;
    let retriesMade = 0;
    let sameProviderAttempts = 0;
    let lastErrorType: ProviderErrorType | undefined;
    let lastErrorReason: string | undefined;
    let nonRecoverable = false;
    let haltedByBudget = false;
    let haltedByCancellation = false;
    let haltedByIdempotency = false;
    let retryTokensConfirmed = 0;
    let retryTokensEstimated = 0;
    let retryUnknownCalls = 0;

    const idemCheck = this.beginRequest({
      idempotencyKey: options.idempotencyKey,
      ownerUid: options.ownerUid,
      projectId: options.projectId,
      sessionId: options.sessionId,
      executionId: options.executionId,
      requestId,
      providerId: currentProvider.providerId,
      modelId: currentProvider.modelId,
      supportsProviderIdempotency: currentProvider.supportsIdempotencyKey,
    });

    const idempotencyKey = idemCheck.record.idempotencyKey;
    if (!idemCheck.safeToSend) {
      haltedByIdempotency = true;
      const rec = this.recordAttempt({
        ownerUid: options.ownerUid,
        providerId: currentProvider.providerId,
        modelId: currentProvider.modelId,
        requestId,
        executionId: options.executionId,
        projectId: options.projectId,
        sessionId: options.sessionId,
        taskId: options.taskId,
        attemptNumber: 0,
        retryDecision: 'BLOCK_NO_RETRY',
        idempotencyState: idemCheck.record.state,
        detail: idemCheck.reason || 'Solicitud duplicada bloqueada por idempotencia.',
      });
      attemptsTrace.push(rec);
      options.onEvent?.(rec);
      return {
        ok: false,
        providerId: currentProvider.providerId,
        modelId: currentProvider.modelId,
        requestId,
        idempotencyKey,
        idempotencyState: idemCheck.record.state,
        attemptsMade: 0,
        retriesMade: 0,
        providerSwitched: false,
        totalWaitMs: 0,
        lastErrorReason: idemCheck.reason,
        nonRecoverable: true,
        haltedByBudget: false,
        haltedByCancellation: false,
        haltedByIdempotency: true,
        retryTokensConfirmed: 0,
        retryTokensEstimated: 0,
        retryUnknownCalls: 0,
        attempts: attemptsTrace,
        userMessage: idemCheck.reason || 'Solicitud bloqueada para evitar duplicación.',
      };
    }

    const totalHardCap = Math.min(
      RETRY_POLICY_HARD_LIMITS.maxAttempts + (options.fallbackCandidates?.length ?? 0) * 2,
      12
    );

    while (attemptsMade < totalHardCap) {
      if (options.signal?.aborted) {
        haltedByCancellation = true;
        const cancelRec = this.recordAttempt({
          ownerUid: options.ownerUid,
          providerId: currentProvider.providerId,
          modelId: currentProvider.modelId,
          requestId,
          executionId: options.executionId,
          projectId: options.projectId,
          sessionId: options.sessionId,
          taskId: options.taskId,
          attemptNumber: attemptsMade,
          errorType: 'CANCELLED',
          retryDecision: 'ABORT_CANCELLED',
          idempotencyState: this.idempotencyRecords.get(idempotencyKey)?.state,
          detail: 'Cancelación inmediata antes de enviar nuevo intento.',
        });
        attemptsTrace.push(cancelRec);
        options.onEvent?.(cancelRec);
        break;
      }

      // Check circuit breaker for current provider/model
      const cbCheck = this.canCallProvider(currentProvider.providerId, currentProvider.modelId);
      if (!cbCheck.allowed) {
        triedModels.add(modelKey(currentProvider.providerId, currentProvider.modelId));
        const syntheticCls: ProviderErrorClassification = {
          errorType: 'HTTP_503',
          httpStatus: 503,
          retryable: false,
          fallbackEligible: true,
          shouldRotateKey: false,
          shouldCompact: false,
          countsTowardCircuitBreaker: false,
          healthImpact: 'UNAVAILABLE',
          retryAfterMs: null,
          retryDecision: 'FALLBACK_PROVIDER',
          reason: cbCheck.reason || 'Circuit breaker OPEN.',
        };
        const alt = this.selectAlternativeProvider({
          failedProviderId: currentProvider.providerId,
          failedModelId: currentProvider.modelId,
          classification: syntheticCls,
          requiredCapabilities,
          candidates: options.fallbackCandidates || [],
          excludeKeys: triedModels,
          freeModeOnly: options.freeModeOnly,
          budgetIdentity: {
            ownerUid: options.ownerUid,
            projectId: options.projectId,
            sessionId: options.sessionId,
            executionId: options.executionId,
            taskId: options.taskId,
            workflowId: options.workflowId,
            runId: options.runId,
            agentId: options.agentId,
            agentName: options.agentName,
          },
          estimatedTokens: estTokens,
          budgetMode: options.budgetMode,
          customBudgetLimits: options.customBudgetLimits,
        });
        if (alt.selected) {
          if (!switchedFrom) switchedFrom = { providerId: currentProvider.providerId, modelId: currentProvider.modelId };
          const rec = this.recordAttempt({
            ownerUid: options.ownerUid,
            providerId: alt.selected.providerId,
            modelId: alt.selected.modelId,
            requestId,
            executionId: options.executionId,
            projectId: options.projectId,
            sessionId: options.sessionId,
            taskId: options.taskId,
            attemptNumber: attemptsMade,
            errorType: 'HTTP_503',
            retryDecision: 'FALLBACK_PROVIDER',
            switchedFromProviderId: currentProvider.providerId,
            switchedFromModelId: currentProvider.modelId,
            detail: `${cbCheck.reason} -> Fallback a ${alt.selected.providerId}/${alt.selected.modelId}.`,
          });
          attemptsTrace.push(rec);
          options.onEvent?.(rec);
          currentProvider = alt.selected;
          providerSwitched = true;
          sameProviderAttempts = 0;
          continue;
        }
        lastErrorType = 'HTTP_503';
        lastErrorReason = cbCheck.reason;
        const blockedRec = this.recordAttempt({
          ownerUid: options.ownerUid,
          providerId: currentProvider.providerId,
          modelId: currentProvider.modelId,
          requestId,
          executionId: options.executionId,
          projectId: options.projectId,
          sessionId: options.sessionId,
          taskId: options.taskId,
          attemptNumber: attemptsMade,
          errorType: 'HTTP_503',
          retryDecision: 'BLOCK_NO_RETRY',
          detail: `${cbCheck.reason} Sin alternativa disponible.`,
        });
        attemptsTrace.push(blockedRec);
        options.onEvent?.(blockedRec);
        break;
      }

      // Check M-004 budget before EVERY provider attempt (retries are never free!)
      const budgetIdentity: BudgetIdentity = {
        ownerUid: options.ownerUid,
        projectId: options.projectId,
        sessionId: options.sessionId,
        executionId: options.executionId,
        taskId: options.taskId,
        workflowId: options.workflowId,
        runId: options.runId,
        agentId: options.agentId,
        agentName: options.agentName,
        providerId: currentProvider.providerId,
        modelId: currentProvider.modelId,
      };
      let reservationId: string | undefined;
      if (this.budgetManager) {
        const guard = this.budgetManager.checkExecutionGuard({
          identity: budgetIdentity,
          callSignature: `m005:attempt:${requestId}:${currentProvider.providerId}:${currentProvider.modelId}:a${attemptsMade + 1}`,
          modeOverride: options.budgetMode,
          customLimits: options.customBudgetLimits,
        });
        if (!guard.allowed) {
          this.releaseHalfOpenSlot(currentProvider.providerId, currentProvider.modelId, cbCheck.isHalfOpenProbe);
          haltedByBudget = true;
          lastErrorReason = guard.reason;
          const bRec = this.recordAttempt({
            ownerUid: options.ownerUid,
            providerId: currentProvider.providerId,
            modelId: currentProvider.modelId,
            requestId,
            executionId: options.executionId,
            projectId: options.projectId,
            sessionId: options.sessionId,
            taskId: options.taskId,
            attemptNumber: attemptsMade + 1,
            retryDecision: 'BLOCK_NO_RETRY',
            detail: `Detenido por guardia M-004: ${guard.reason}`,
          });
          attemptsTrace.push(bRec);
          options.onEvent?.(bRec);
          break;
        }
        const reserve = this.budgetManager.reserveBudget({
          identity: budgetIdentity,
          estimatedTokens: estTokens,
          estimatedCalls: 1,
          modeOverride: options.budgetMode,
          customLimits: options.customBudgetLimits,
        });
        if (!reserve.allowed) {
          this.releaseHalfOpenSlot(currentProvider.providerId, currentProvider.modelId, cbCheck.isHalfOpenProbe);
          haltedByBudget = true;
          lastErrorReason = reserve.reason || 'Presupuesto M-004 insuficiente.';
          const bRec = this.recordAttempt({
            ownerUid: options.ownerUid,
            providerId: currentProvider.providerId,
            modelId: currentProvider.modelId,
            requestId,
            executionId: options.executionId,
            projectId: options.projectId,
            sessionId: options.sessionId,
            taskId: options.taskId,
            attemptNumber: attemptsMade + 1,
            retryDecision: 'BLOCK_NO_RETRY',
            detail: `Detenido por presupuesto M-004: ${lastErrorReason}`,
          });
          attemptsTrace.push(bRec);
          options.onEvent?.(bRec);
          break;
        }
        reservationId = reserve.reservation?.reservationId;
      }

      const isRetryAttempt = attemptsMade > 0;
      if (isRetryAttempt) {
        if (this.activeConcurrentRetries >= this.policy.maxConcurrentRetries) {
          if (reservationId && this.budgetManager) {
            this.budgetManager.releaseReservation(reservationId, 'max_concurrent_retries');
          }
          this.releaseHalfOpenSlot(currentProvider.providerId, currentProvider.modelId, cbCheck.isHalfOpenProbe);
          lastErrorReason = `Límite de reintentos concurrentes alcanzado (${this.policy.maxConcurrentRetries}).`;
          const cRec = this.recordAttempt({
            ownerUid: options.ownerUid,
            providerId: currentProvider.providerId,
            modelId: currentProvider.modelId,
            requestId,
            executionId: options.executionId,
            projectId: options.projectId,
            sessionId: options.sessionId,
            taskId: options.taskId,
            attemptNumber: attemptsMade + 1,
            retryDecision: 'BLOCK_NO_RETRY',
            detail: lastErrorReason,
          });
          attemptsTrace.push(cRec);
          options.onEvent?.(cRec);
          break;
        }
        this.activeConcurrentRetries += 1;
      }

      attemptsMade += 1;
      sameProviderAttempts += 1;
      this.updateIdempotencyState(idempotencyKey, 'SENT_NO_RESPONSE', {
        providerId: currentProvider.providerId,
        modelId: currentProvider.modelId,
      });

      const startedAt = this.nowFn();
      try {
        const value = await options.invoke({
          provider: currentProvider,
          attemptNumber: attemptsMade,
          idempotencyKey,
          budgetReservationId: reservationId,
          signal: options.signal,
          compacted,
        });
        const latencyMs = Math.max(0, this.nowFn() - startedAt);

        // HTTP 200 does NOT guarantee a valid model response!
        if (options.validateResponse) {
          const check = options.validateResponse(value);
          if (!check.valid) {
            const invalidErr = new Error(check.reason || 'Respuesta inválida o vacía del modelo.');
            (invalidErr as { code?: string }).code = check.errorType || 'INVALID_RESPONSE';
            throw invalidErr;
          }
        }

        const usage = options.extractUsage?.(value);
        if (this.budgetManager && reservationId) {
          const hasReported =
            usage &&
            usage.source !== 'unknown' &&
            usage.source !== 'minato_estimated' &&
            (typeof usage.totalTokens === 'number' ||
              typeof usage.inputTokens === 'number' ||
              typeof usage.outputTokens === 'number');
          const hasEstimated =
            !hasReported &&
            usage &&
            (typeof usage.inputTokens === 'number' || typeof usage.outputTokens === 'number');
          this.budgetManager.settleUsage({
            reservationId,
            idempotencyKey: `retry-settle:${requestId}:a${attemptsMade}`,
            identity: budgetIdentity,
            reportedUsage: hasReported
              ? {
                  inputTokens: usage?.inputTokens ?? undefined,
                  outputTokens: usage?.outputTokens ?? undefined,
                  reasoningTokens: usage?.reasoningTokens ?? undefined,
                  cachedTokens: usage?.cachedTokens ?? undefined,
                  totalTokens: usage?.totalTokens ?? undefined,
                }
              : undefined,
            estimatedInputTokens: hasEstimated ? (usage?.inputTokens ?? undefined) : undefined,
            estimatedOutputTokens: hasEstimated ? (usage?.outputTokens ?? undefined) : undefined,
            callStatus: 'completed',
            progressProduced: true,
            operation: isRetryAttempt ? 'provider_retry_succeeded' : 'provider_call_succeeded',
          });
          if (isRetryAttempt) {
            if (hasReported) {
              retryTokensConfirmed +=
                usage?.totalTokens ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0));
            } else if (hasEstimated) {
              retryTokensEstimated += (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
            } else {
              retryUnknownCalls += 1;
            }
          }
        }

        const resHash = crypto
          .createHash('sha256')
          .update(typeof value === 'string' ? value : JSON.stringify(value ?? ''))
          .digest('hex')
          .slice(0, 16);
        this.updateIdempotencyState(idempotencyKey, 'COMPLETED', { resultHash: resHash });
        this.recordSuccess({
          providerId: currentProvider.providerId,
          modelId: currentProvider.modelId,
          latencyMs,
          wasHalfOpenProbe: cbCheck.isHalfOpenProbe,
        });

        const okRec = this.recordAttempt({
          ownerUid: options.ownerUid,
          providerId: currentProvider.providerId,
          modelId: currentProvider.modelId,
          requestId,
          executionId: options.executionId,
          projectId: options.projectId,
          sessionId: options.sessionId,
          taskId: options.taskId,
          attemptNumber: attemptsMade,
          retryDecision: 'SUCCEEDED',
          budgetReservationId: reservationId,
          switchedFromProviderId: switchedFrom?.providerId,
          switchedFromModelId: switchedFrom?.modelId,
          idempotencyState: 'COMPLETED',
          detail: providerSwitched
            ? `Completado tras cambio a ${currentProvider.providerId}/${currentProvider.modelId} (intento ${attemptsMade}).`
            : `Completado en ${currentProvider.providerId}/${currentProvider.modelId} (intento ${attemptsMade}).`,
        });
        attemptsTrace.push(okRec);
        options.onEvent?.(okRec);

        return {
          ok: true,
          value,
          providerId: currentProvider.providerId,
          modelId: currentProvider.modelId,
          requestId,
          idempotencyKey,
          idempotencyState: 'COMPLETED',
          attemptsMade,
          retriesMade,
          providerSwitched,
          switchedFrom,
          totalWaitMs,
          lastErrorType,
          lastErrorReason,
          nonRecoverable: false,
          haltedByBudget: false,
          haltedByCancellation: false,
          haltedByIdempotency: false,
          retryTokensConfirmed,
          retryTokensEstimated,
          retryUnknownCalls,
          attempts: attemptsTrace,
          userMessage: providerSwitched
            ? `Completado usando alternativa ${currentProvider.providerId}/${currentProvider.modelId} tras ${retriesMade} reintento(s).`
            : retriesMade > 0
              ? `Completado en ${currentProvider.providerId}/${currentProvider.modelId} tras ${retriesMade} reintento(s).`
              : `Completado en ${currentProvider.providerId}/${currentProvider.modelId}.`,
        };
      } catch (err: unknown) {
        const latencyMs = Math.max(0, this.nowFn() - startedAt);
        const cls = classifyProviderError(err, {
          aborted: options.signal?.aborted,
          nowMs: this.nowFn(),
          hasBackupKey: options.hasBackupKey?.(currentProvider.providerId),
          canCompactSafely: options.canCompactSafely ?? Boolean(options.onCompactContext),
        });
        lastErrorType = cls.errorType;
        lastErrorReason = cls.reason;

        // Release M-004 reservation and record honest unknown/failed attempt
        if (this.budgetManager && reservationId) {
          this.budgetManager.releaseReservation(reservationId, cls.errorType);
          this.budgetManager.settleUsage({
            idempotencyKey: `retry-fail:${requestId}:a${attemptsMade}`,
            identity: budgetIdentity,
            callStatus: cls.errorType === 'CANCELLED' ? 'cancelled' : 'failed',
            progressProduced: false,
            operation: isRetryAttempt ? 'provider_retry_failed' : 'provider_call_failed',
          });
          if (isRetryAttempt) retryUnknownCalls += 1;
        }

        this.recordFailure({
          providerId: currentProvider.providerId,
          modelId: currentProvider.modelId,
          classification: cls,
          latencyMs,
          wasHalfOpenProbe: cbCheck.isHalfOpenProbe,
        });

        // Update idempotency state honestly
        if (cls.errorType === 'TIMEOUT' || cls.errorType === 'HTTP_408' || cls.errorType === 'HTTP_504' || cls.errorType === 'NETWORK_ERROR') {
          this.updateIdempotencyState(idempotencyKey, 'UNKNOWN', { errorType: cls.errorType });
        }

        if (cls.errorType === 'CANCELLED') {
          haltedByCancellation = true;
          const rec = this.recordAttempt({
            ownerUid: options.ownerUid,
            providerId: currentProvider.providerId,
            modelId: currentProvider.modelId,
            requestId,
            executionId: options.executionId,
            projectId: options.projectId,
            sessionId: options.sessionId,
            taskId: options.taskId,
            attemptNumber: attemptsMade,
            errorType: cls.errorType,
            httpStatus: cls.httpStatus,
            retryDecision: 'ABORT_CANCELLED',
            budgetReservationId: reservationId,
            idempotencyState: this.idempotencyRecords.get(idempotencyKey)?.state,
            detail: cls.reason,
          });
          attemptsTrace.push(rec);
          options.onEvent?.(rec);
          break;
        }

        // Strict non-retryable / non-fallback errors: 400, 409, TLS, 401/403 w/o backup key (unless fallbackOnAuthFailure enabled with alternatives)
        const allowAuthFallback =
          Boolean(options.fallbackOnAuthFailure) &&
          (cls.errorType === 'HTTP_401' ||
            cls.errorType === 'INVALID_API_KEY' ||
            cls.errorType === 'HTTP_403') &&
          (options.fallbackCandidates?.length ?? 0) > 0;
        if (
          !allowAuthFallback &&
          (cls.retryDecision === 'BLOCK_NO_RETRY' || cls.retryDecision === 'RESOLVE_CONFLICT')
        ) {
          nonRecoverable = true;
          const rec = this.recordAttempt({
            ownerUid: options.ownerUid,
            providerId: currentProvider.providerId,
            modelId: currentProvider.modelId,
            requestId,
            executionId: options.executionId,
            projectId: options.projectId,
            sessionId: options.sessionId,
            taskId: options.taskId,
            attemptNumber: attemptsMade,
            errorType: cls.errorType,
            httpStatus: cls.httpStatus,
            retryDecision: cls.retryDecision,
            budgetReservationId: reservationId,
            idempotencyState: this.idempotencyRecords.get(idempotencyKey)?.state,
            detail: cls.reason,
          });
          attemptsTrace.push(rec);
          options.onEvent?.(rec);
          break;
        }

        // Enforce execution & task retry budgets
        const execRetries = this.getExecutionRetryCount(options.ownerUid, options.projectId, options.executionId);
        const taskRetries = options.taskId
          ? this.getTaskRetryCount(options.ownerUid, options.projectId, options.taskId)
          : 0;
        if (execRetries >= this.policy.maxRetriesPerExecution) {
          lastErrorReason = `Presupuesto de reintentos por ejecución agotado (${this.policy.maxRetriesPerExecution}).`;
          const rec = this.recordAttempt({
            ownerUid: options.ownerUid,
            providerId: currentProvider.providerId,
            modelId: currentProvider.modelId,
            requestId,
            executionId: options.executionId,
            projectId: options.projectId,
            sessionId: options.sessionId,
            taskId: options.taskId,
            attemptNumber: attemptsMade,
            errorType: cls.errorType,
            httpStatus: cls.httpStatus,
            retryDecision: 'BLOCK_NO_RETRY',
            budgetReservationId: reservationId,
            detail: lastErrorReason,
          });
          attemptsTrace.push(rec);
          options.onEvent?.(rec);
          break;
        }
        if (options.taskId && taskRetries >= this.policy.maxRetriesPerTask) {
          lastErrorReason = `Presupuesto de reintentos por tarea agotado (${this.policy.maxRetriesPerTask}).`;
          const rec = this.recordAttempt({
            ownerUid: options.ownerUid,
            providerId: currentProvider.providerId,
            modelId: currentProvider.modelId,
            requestId,
            executionId: options.executionId,
            projectId: options.projectId,
            sessionId: options.sessionId,
            taskId: options.taskId,
            attemptNumber: attemptsMade,
            errorType: cls.errorType,
            httpStatus: cls.httpStatus,
            retryDecision: 'BLOCK_NO_RETRY',
            budgetReservationId: reservationId,
            detail: lastErrorReason,
          });
          attemptsTrace.push(rec);
          options.onEvent?.(rec);
          break;
        }

        // Compaction retry on 413 if safe
        if (cls.retryDecision === 'RETRY_WITH_COMPACTION' && !compacted && options.onCompactContext) {
          const didCompact = await options.onCompactContext();
          if (didCompact && sameProviderAttempts < this.policy.maxAttempts) {
            compacted = true;
            retriesMade += 1;
            this.incrementExecutionRetryCount(options.ownerUid, options.projectId, options.executionId);
            if (options.taskId) this.incrementTaskRetryCount(options.ownerUid, options.projectId, options.taskId);
            const rec = this.recordAttempt({
              ownerUid: options.ownerUid,
              providerId: currentProvider.providerId,
              modelId: currentProvider.modelId,
              requestId,
              executionId: options.executionId,
              projectId: options.projectId,
              sessionId: options.sessionId,
              taskId: options.taskId,
              attemptNumber: attemptsMade,
              errorType: cls.errorType,
              httpStatus: cls.httpStatus,
              retryDecision: 'RETRY_WITH_COMPACTION',
              budgetReservationId: reservationId,
              detail: 'Contexto compactado de forma segura antes de reintentar.',
            });
            attemptsTrace.push(rec);
            options.onEvent?.(rec);
            continue;
          }
        }

        // Same-provider retry with backoff/jitter/Retry-After if within maxAttempts
        const canRetrySameProvider =
          (cls.retryDecision === 'RETRY_SAME_PROVIDER' || cls.retryDecision === 'ROTATE_KEY') &&
          sameProviderAttempts < this.policy.maxAttempts &&
          this.ensureCircuit(currentProvider.providerId, currentProvider.modelId).state !== 'OPEN';

        if (canRetrySameProvider) {
          const waitMs =
            cls.retryDecision === 'ROTATE_KEY'
              ? 0
              : this.computeRetryDelayMs({
                  attemptNumber: sameProviderAttempts,
                  retryAfterMs: cls.retryAfterMs,
                });
          const nextRetryAt = new Date(this.nowFn() + waitMs).toISOString();
          retriesMade += 1;
          this.incrementExecutionRetryCount(options.ownerUid, options.projectId, options.executionId);
          if (options.taskId) this.incrementTaskRetryCount(options.ownerUid, options.projectId, options.taskId);

          const rec = this.recordAttempt({
            ownerUid: options.ownerUid,
            providerId: currentProvider.providerId,
            modelId: currentProvider.modelId,
            requestId,
            executionId: options.executionId,
            projectId: options.projectId,
            sessionId: options.sessionId,
            taskId: options.taskId,
            attemptNumber: attemptsMade,
            errorType: cls.errorType,
            httpStatus: cls.httpStatus,
            retryDecision: cls.retryDecision,
            nextRetryAt,
            waitMs,
            budgetReservationId: reservationId,
            idempotencyState: this.idempotencyRecords.get(idempotencyKey)?.state,
            detail: `${cls.reason} (${cls.retryDecision}, espera=${waitMs}ms)`,
          });
          attemptsTrace.push(rec);
          options.onEvent?.(rec);

          if (waitMs > 0) {
            totalWaitMs += waitMs;
            try {
              await this.sleepFn(waitMs, options.signal);
            } catch {
              haltedByCancellation = true;
              break;
            }
          }
          continue;
        }

        // Otherwise try fallback to a healthy capable alternative provider
        triedModels.add(modelKey(currentProvider.providerId, currentProvider.modelId));
        const fallback = this.selectAlternativeProvider({
          failedProviderId: currentProvider.providerId,
          failedModelId: currentProvider.modelId,
          classification: cls,
          requiredCapabilities,
          candidates: options.fallbackCandidates || [],
          excludeKeys: triedModels,
          freeModeOnly: options.freeModeOnly,
          budgetIdentity,
          estimatedTokens: estTokens,
          budgetMode: options.budgetMode,
          customBudgetLimits: options.customBudgetLimits,
          allowAuthFallback,
        });
        if (fallback.selected) {
          if (!switchedFrom) switchedFrom = { providerId: currentProvider.providerId, modelId: currentProvider.modelId };
          retriesMade += 1;
          this.incrementExecutionRetryCount(options.ownerUid, options.projectId, options.executionId);
          if (options.taskId) this.incrementTaskRetryCount(options.ownerUid, options.projectId, options.taskId);
          const rec = this.recordAttempt({
            ownerUid: options.ownerUid,
            providerId: fallback.selected.providerId,
            modelId: fallback.selected.modelId,
            requestId,
            executionId: options.executionId,
            projectId: options.projectId,
            sessionId: options.sessionId,
            taskId: options.taskId,
            attemptNumber: attemptsMade,
            errorType: cls.errorType,
            httpStatus: cls.httpStatus,
            retryDecision: 'FALLBACK_PROVIDER',
            switchedFromProviderId: currentProvider.providerId,
            switchedFromModelId: currentProvider.modelId,
            budgetReservationId: reservationId,
            idempotencyState: this.idempotencyRecords.get(idempotencyKey)?.state,
            detail: `Cambio de proveedor ${currentProvider.providerId}/${currentProvider.modelId} -> ${fallback.selected.providerId}/${fallback.selected.modelId} por ${cls.errorType}.`,
          });
          attemptsTrace.push(rec);
          options.onEvent?.(rec);
          currentProvider = fallback.selected;
          providerSwitched = true;
          sameProviderAttempts = 0;
          continue;
        }

        // No more retries and no alternative available
        const failRec = this.recordAttempt({
          ownerUid: options.ownerUid,
          providerId: currentProvider.providerId,
          modelId: currentProvider.modelId,
          requestId,
          executionId: options.executionId,
          projectId: options.projectId,
          sessionId: options.sessionId,
          taskId: options.taskId,
          attemptNumber: attemptsMade,
          errorType: cls.errorType,
          httpStatus: cls.httpStatus,
          retryDecision: 'BLOCK_NO_RETRY',
          budgetReservationId: reservationId,
          idempotencyState: this.idempotencyRecords.get(idempotencyKey)?.state,
          detail: `${cls.reason} Sin reintentos ni proveedores alternativos disponibles.`,
        });
        attemptsTrace.push(failRec);
        options.onEvent?.(failRec);
        break;
      } finally {
        if (isRetryAttempt) {
          this.activeConcurrentRetries = Math.max(0, this.activeConcurrentRetries - 1);
        }
      }
    }

    const finalIdemState = this.idempotencyRecords.get(idempotencyKey)?.state ?? 'UNKNOWN';
    const userMessage = haltedByCancellation
      ? 'Ejecución cancelada inmediatamente; no se iniciaron nuevos reintentos.'
      : haltedByBudget
        ? `Detenido por presupuesto M-004: ${lastErrorReason || 'límite alcanzado'}.`
        : haltedByIdempotency
          ? lastErrorReason || 'Solicitud bloqueada para evitar duplicación.'
          : nonRecoverable
            ? `Error no recuperable (${lastErrorType || 'UNKNOWN'}): ${lastErrorReason || 'requiere revisión.'}`
            : `Fallo tras ${attemptsMade} intento(s) (${lastErrorType || 'UNKNOWN'}): ${lastErrorReason || 'sin proveedores operativos.'}`;

    return {
      ok: false,
      providerId: currentProvider.providerId,
      modelId: currentProvider.modelId,
      requestId,
      idempotencyKey,
      idempotencyState: finalIdemState,
      attemptsMade,
      retriesMade,
      providerSwitched,
      switchedFrom,
      totalWaitMs,
      lastErrorType,
      lastErrorReason,
      nonRecoverable,
      haltedByBudget,
      haltedByCancellation,
      haltedByIdempotency,
      retryTokensConfirmed,
      retryTokensEstimated,
      retryUnknownCalls,
      attempts: attemptsTrace,
      userMessage,
    };
  }

  // ---- Snapshot for Autonomous Control & Global Chat ----

  getSummarySnapshot(scope: {
    ownerUid: string;
    projectId?: string;
    sessionId?: string;
    executionId?: string;
  }): ProviderRecoverySummarySnapshot {
    const allHealth = Array.from(this.globalHealth.values()).map((h) =>
      this.getHealth(h.providerId, h.modelId)
    );
    const allCircuits = Array.from(this.globalCircuits.values()).map((c) =>
      this.getCircuitBreakerState(c.providerId, c.modelId)
    );
    const scopedAttempts = this.listAttempts({
      ownerUid: scope.ownerUid,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      executionId: scope.executionId,
      limit: 60,
    });

    return {
      scope,
      policy: this.getPolicy(),
      providers: {
        healthy: allHealth.filter((h) => h.status === 'HEALTHY'),
        degraded: allHealth.filter((h) => h.status === 'DEGRADED'),
        unavailable: allHealth.filter((h) => h.status === 'UNAVAILABLE'),
        rateLimited: allHealth.filter((h) => h.status === 'RATE_LIMITED'),
        quotaExhausted: allHealth.filter((h) => h.status === 'QUOTA_EXHAUSTED'),
        authFailed: allHealth.filter((h) => h.status === 'AUTH_FAILED'),
        modelUnavailable: allHealth.filter((h) => h.status === 'MODEL_UNAVAILABLE'),
        unknown: allHealth.filter((h) => h.status === 'UNKNOWN'),
        all: allHealth,
      },
      circuitBreakers: {
        closed: allCircuits.filter((c) => c.state === 'CLOSED').length,
        open: allCircuits.filter((c) => c.state === 'OPEN'),
        halfOpen: allCircuits.filter((c) => c.state === 'HALF_OPEN'),
        all: allCircuits,
      },
      recentAttempts: scopedAttempts,
      totals: {
        attemptsRecorded: scopedAttempts.length,
        retriesRecorded: scopedAttempts.filter((a) => a.attemptNumber > 1 && a.retryDecision !== 'SUCCEEDED').length,
        providerSwitches: scopedAttempts.filter((a) => Boolean(a.switchedFromProviderId)).length,
        nonRecoverableErrors: scopedAttempts.filter((a) => a.retryDecision === 'BLOCK_NO_RETRY' || a.retryDecision === 'RESOLVE_CONFLICT').length,
        budgetHalts: scopedAttempts.filter((a) => a.detail.includes('M-004')).length,
        idempotencyBlocks: scopedAttempts.filter((a) => a.detail.includes('idempotencia') || a.detail.includes('duplicad')).length,
        activeConcurrentRetries: this.activeConcurrentRetries,
      },
    };
  }

  // ---- Atomic Persistence (no API keys, no prompts) ----

  private trimIdempotency(): void {
    if (this.idempotencyRecords.size <= MAX_PERSISTED_IDEMPOTENCY) return;
    const keys = Array.from(this.idempotencyRecords.keys());
    const excess = keys.length - MAX_PERSISTED_IDEMPOTENCY;
    for (let i = 0; i < excess; i++) {
      this.idempotencyRecords.delete(keys[i]);
    }
  }

  private persist(): void {
    if (!this.dataFile) return;
    try {
      fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
      const payload: PersistedRetryState = {
        version: 1,
        updatedAt: new Date(this.nowFn()).toISOString(),
        policy: this.policy,
        globalHealth: Array.from(this.globalHealth.values()),
        globalCircuits: Array.from(this.globalCircuits.values()).map((c) => ({
          ...c,
          halfOpenInFlight: 0, // In-flight probes never survive process restart
        })),
        attempts: this.attempts.slice(-MAX_PERSISTED_ATTEMPTS),
        idempotency: Array.from(this.idempotencyRecords.values()).slice(-MAX_PERSISTED_IDEMPOTENCY),
        executionRetryCounts: Object.fromEntries(this.executionRetryCounts.entries()),
        taskRetryCounts: Object.fromEntries(this.taskRetryCounts.entries()),
      };
      const tmp = `${this.dataFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmp, this.dataFile);
    } catch {
      // Non-fatal persistence failure keeps in-memory state consistent
    }
  }

  private load(): void {
    if (!this.dataFile || !fs.existsSync(this.dataFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.dataFile, 'utf-8')) as Partial<PersistedRetryState>;
      if (!raw || typeof raw !== 'object') return;
      if (raw.policy && typeof raw.policy === 'object') {
        this.policy = clampPolicy(raw.policy);
      }
      if (Array.isArray(raw.globalHealth)) {
        for (const h of raw.globalHealth) {
          if (h && typeof h.key === 'string' && typeof h.providerId === 'string') {
            this.globalHealth.set(h.key, { ...h, scope: 'global' });
          }
        }
      }
      if (Array.isArray(raw.globalCircuits)) {
        for (const c of raw.globalCircuits) {
          if (c && typeof c.key === 'string' && typeof c.providerId === 'string') {
            this.globalCircuits.set(c.key, { ...c, scope: 'global', halfOpenInFlight: 0 });
          }
        }
      }
      if (Array.isArray(raw.attempts)) {
        this.attempts = raw.attempts
          .filter((a) => a && typeof a.ownerUid === 'string' && typeof a.providerId === 'string')
          .slice(-MAX_PERSISTED_ATTEMPTS);
      }
      if (Array.isArray(raw.idempotency)) {
        for (const rec of raw.idempotency) {
          if (rec && typeof rec.idempotencyKey === 'string' && typeof rec.ownerUid === 'string') {
            this.idempotencyRecords.set(rec.idempotencyKey, rec);
          }
        }
      }
      if (raw.executionRetryCounts && typeof raw.executionRetryCounts === 'object') {
        for (const [k, v] of Object.entries(raw.executionRetryCounts)) {
          if (typeof v === 'number' && Number.isFinite(v)) this.executionRetryCounts.set(k, v);
        }
      }
      if (raw.taskRetryCounts && typeof raw.taskRetryCounts === 'object') {
        for (const [k, v] of Object.entries(raw.taskRetryCounts)) {
          if (typeof v === 'number' && Number.isFinite(v)) this.taskRetryCounts.set(k, v);
        }
      }
    } catch {
      // Ignore corrupt recovery file and rebuild cleanly from observations
    }
  }
}
