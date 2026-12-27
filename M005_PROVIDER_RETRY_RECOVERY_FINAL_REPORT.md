# M-005 — INFORME FINAL: PROVIDER RETRY & RECOVERY

**Proyecto:** MINATO AI STUDIO 5.4.0  
**Fase:** M-005  
**Veredicto Final:** **PASS**  
**Alcance:** M-005 exclusivamente (no se inició M-006)

---

## 1. Auditoría Inicial

Antes de modificar código se inspeccionaron:
- `M004_AGENT_BUDGETS_FINAL_REPORT.md` y la arquitectura de M-001..M-004.
- `server/providers.ts` (`ProviderRegistry.ask` y `askStream`): ya contaba con rotación de claves (`keyPool`), cooldowns (`usageTracker`), retiro permanente de modelos y compactación ante overflow, pero carecía de un coordinador centralizado de reintentos con registro estructurado, circuit breaker de 3 estados, monitor de salud de 8 estados por proveedor/modelo, máquina de estados de idempotencia y acoplamiento por intento al presupuesto M-004.
- `server/resilience/keyEngine.ts`: `getErrorRecoveryPolicy` clasificaba HTTP 401/403 como `retryable: true` y no separaba DNS, TLS, conexión rechazada, JSON malformado, respuestas HTTP 200 vacías ni incompatibilidad de capacidades como decisiones estrictas M-005.
- `server/autonomous/multiAgentCoordinator.ts`, `server/autonomous/autonomousControlHub.ts`, `server/routes/autonomous.ts`, `src/components/AutonomousControlTab.tsx` y `src/components/GlobalChatTab.tsx`.

---

## 2. Arquitectura Implementada

Se creó `server/autonomous/providerRetryManager.ts` (`ProviderRetryManager`) como única fuente de verdad para clasificación de errores, políticas de reintento, circuit breakers, monitor de salud, idempotencia, selección alternativa y telemetría aislada de recuperación, integrado en `AutonomousControlHub`, `MultiAgentCoordinator`, rutas REST `/api/autonomous/providers/recovery*`, Control Autónomo y Chat Global.

---

## 3. Clasificación Inteligente de Errores

`classifyProviderError` clasifica de forma determinista:
- **HTTP:** `400` (`BLOCK_NO_RETRY`), `401` (`ROTATE_KEY` con respaldo o `BLOCK_NO_RETRY` sin bucle), `403` (`BLOCK_NO_RETRY`, sin fallback automático), `404`/`MODEL_NOT_FOUND` (`FALLBACK_PROVIDER`, impacto `MODEL_UNAVAILABLE`), `408` (`RETRY_SAME_PROVIDER`), `409` (`RESOLVE_CONFLICT`), `410`/`MODEL_RETIRED` (`FALLBACK_PROVIDER`, impacto `MODEL_UNAVAILABLE`), `413` (`RETRY_WITH_COMPACTION` solo si es seguro), `429` (`ROTATE_KEY` o `RETRY_SAME_PROVIDER` respetando `Retry-After`), `500`/`502`/`503`/`504` (`RETRY_SAME_PROVIDER` acotado).
- **Transporte y contenido:** `DNS_ERROR` (`EAI_AGAIN` reintentable, `ENOTFOUND` fallback), `TLS_ERROR` (`BLOCK_NO_RETRY`), `CONNECTION_REFUSED` (`FALLBACK_PROVIDER`), `NETWORK_ERROR`, `TIMEOUT`, `MALFORMED_JSON`, `INVALID_RESPONSE` (incluye HTTP 200 vacío), `QUOTA_EXHAUSTED`, `INVALID_API_KEY`, `CAPABILITY_MISMATCH`, `CANCELLED` (`ABORT_CANCELLED`) y `UNKNOWN_ERROR` (conservador: `BLOCK_NO_RETRY`).

---

## 4. Política de Reintentos

- Configurable y acotada por `RETRY_POLICY_HARD_LIMITS` (`maxAttempts <= 6`, `maxDelayMs <= 60_000`, `maxRetriesPerExecution <= 24`, `maxRetriesPerTask <= 48`, `maxConcurrentRetries <= 12`).
- Presupuestos separados de reintentos por ejecución (`executionId`) y por tarea (`taskId`).
- Semáforo de reintentos concurrentes (`activeConcurrentRetries`).
- Cancelación inmediata por `AbortSignal` antes de enviar o esperar nuevos intentos.

---

## 5. Backoff Exponencial y Jitter

`computeRetryDelayMs`:
- Backoff exponencial `baseDelayMs * backoffFactor^(attemptNumber - 1)` limitado a `maxDelayMs`.
- Jitter simétrico configurable (`jitterRatio`), con generador inyectable para pruebas deterministas.
- Prioridad de `Retry-After` (segundos, duración o fecha HTTP) siempre acotado por `maxDelayMs`.

---

## 6. Circuit Breaker

Tres estados explícitos por clave global `(providerId, modelId)`:
- `CLOSED`: tráfico permitido.
- `OPEN`: bloquea llamadas durante `circuitOpenDurationMs`.
- `HALF_OPEN`: permite como máximo `halfOpenMaxProbes` sondas simultáneas; una sola sonda fallida reabre inmediatamente a `OPEN`; requiere `halfOpenSuccessThreshold` éxitos consecutivos para volver a `CLOSED`.

---

## 7. Health Monitor

Ocho estados explícitos a nivel de **modelo** y de **proveedor** (ámbito global sin datos privados):
`HEALTHY`, `DEGRADED`, `UNAVAILABLE`, `RATE_LIMITED`, `QUOTA_EXHAUSTED`, `AUTH_FAILED`, `MODEL_UNAVAILABLE`, `UNKNOWN`.
- Un error `404`/`410` de modelo marca `MODEL_UNAVAILABLE` sin declarar caído el endpoint general del proveedor.
- Actualizaciones basadas exclusivamente en observaciones reales de ejecución (sin sondeos periódicos que consuman tokens).

---

## 8. Fallback y Rotación de Proveedores

`selectAlternativeProvider`:
1. Comprueba `classification.fallbackEligible` (nunca cambia ante `400`, `403`, `409` ni `CANCELLED`).
2. Filtra por compatibilidad estricta de `requiredCapabilities`.
3. Respeta `freeModeOnly` (modo `ECONOMY`).
4. Verifica estado del circuit breaker (`OPEN` / ranuras `HALF_OPEN`) y salud (`AUTH_FAILED`, `QUOTA_EXHAUSTED`, `MODEL_UNAVAILABLE`, `UNAVAILABLE`, `RATE_LIMITED`).
5. Consulta disponibilidad de presupuesto M-004 antes de seleccionar la alternativa.
6. Preserva el contexto de la tarea y registra el cambio (`switchedFromProviderId`, `switchedFromModelId`).

---

## 9. Idempotencia y Prevención de Duplicados

Cinco estados explícitos: `NOT_SENT`, `SENT_NO_RESPONSE`, `COMPLETED`, `COMPLETED_RESPONSE_LOST`, `UNKNOWN`.
- Bloquea reenvío automático ante `COMPLETED`, `COMPLETED_RESPONSE_LOST`, y ante `UNKNOWN` o `SENT_NO_RESPONSE` cuando el proveedor no soporta clave de idempotencia.
- Verifica aislamiento por `ownerUid` y `projectId` en cada clave de idempotencia.

---

## 10. Integración con M-004

En `ProviderRetryManager.executeWithRetry`:
- Antes de **cada** intento (incluidos reintentos y fallbacks) ejecuta `budgetManager.checkExecutionGuard` y `budgetManager.reserveBudget`.
- `callSignature` incluye `requestId` e índice de intento para que un reintento controlado no dispare falsamente el guardia de bucle infinito.
- Liquida uso confirmado/estimado/desconocido una sola vez con `idempotencyKey` única o libera la reserva y registra fallo honesto sin doble conteo.
- Cuando `MultiAgentCoordinator` tiene `retryManager` activo, delega la reserva/liquidación M-004 al `ProviderRetryManager` para evitar doble contabilidad.

---

## 11. Integración con Chat Global

En `src/components/GlobalChatTab.tsx`, dentro de la tarjeta de resultado autónomo (`autoResult`), se muestra el resumen compacto de recuperación (intentos, reintentos, cambios de proveedor, proveedor/modelo final, decisión, espera y origen del cambio), sin exponer secretos ni marcar como exitosas operaciones agotadas.

---

## 12. Integración con Control Autónomo

En `src/components/AutonomousControlTab.tsx` se agregó una tarjeta compacta manteniendo el diseño existente que muestra conteos de salud de proveedores, circuit breakers abiertos con botón de restablecimiento (`POST /api/autonomous/providers/recovery/circuit-reset`), reintentos y cambios de proveedor.

---

## 13. Persistencia y Aislamiento

- Archivo atómico `dataDir/provider-retry-recovery.json` (temporal + `renameSync`, modo `0o600`).
- Salud y circuit breakers en ámbito `global` explícito (sin prompts ni API keys).
- Intentos, idempotencia y contadores estrictamente aislados por `ownerUid`, `projectId`, `sessionId` y `executionId`.
- Todos los mensajes técnicos pasan por `redactSecrets`.
- Las ranuras `halfOpenInFlight` se reinician a `0` al cargar tras reinicio.

---

## 14. Archivos Modificados

- `server/autonomous/types.ts`
- `server/autonomous/multiAgentCoordinator.ts`
- `server/autonomous/autonomousControlHub.ts`
- `server/routes/autonomous.ts`
- `src/components/AutonomousControlTab.tsx`
- `src/components/GlobalChatTab.tsx`

---

## 15. Archivos Nuevos

- `server/autonomous/providerRetryManager.ts`
- `tests/m005ProviderRetryRecovery.test.ts`
- `M005_PROVIDER_RETRY_RECOVERY_FINAL_REPORT.md`

---

## 16. Pruebas M-005

`tests/m005ProviderRetryRecovery.test.ts`: **10/10 bloques PASS** (214 ms), cubriendo:
- Clasificación estricta de HTTP 400–504, DNS (`ENOTFOUND`/`EAI_AGAIN`), TLS, timeout, modelo inexistente/retirado, cuota agotada, clave inválida, JSON malformado, conexión rechazada, incompatibilidad de capacidad y cancelación.
- Backoff exponencial, jitter, `Retry-After`, límite máximo de espera, máximo de intentos y clamping de política.
- Bloqueo sin reintentos para 400/401/403 y cancelación inmediata.
- Respuesta HTTP 200 vacía rechazada y reintentada.
- Circuit breaker `CLOSED -> OPEN -> HALF_OPEN -> CLOSED` y reapertura ante sonda fallida.
- Selección alternativa por capacidades y modo `ECONOMY`, preservación de contexto y aislamiento de salud modelo vs proveedor.
- Idempotencia en los 5 estados y bloqueo de duplicados.
- Integración con M-004 `AgentBudgetManager` deteniendo reintentos al agotar el presupuesto.
- Concurrencia, aislamiento por usuario/proyecto, persistencia/recuperación tras reinicio y redacción de secretos.
- Integración con `AutonomousControlHub`, rutas Express (`/providers/recovery`, `/providers/recovery/policy`, `/providers/recovery/circuit-reset`) e invariantes `40/40/25`.

---

## 17. Regresiones

Ejecutadas con `vitest run --no-file-parallelism`:
- `tests/m005ProviderRetryRecovery.test.ts`: **10/10 PASS**
- `tests/m004AgentBudgetManager.test.ts`: **11/11 PASS**
- `tests/m003UnifiedPipelineSemantics.test.ts`: **9/9 PASS**
- `tests/m002RealExecutionVerification.test.ts`: **12/12 PASS**
- `tests/m001Phase1Context.test.ts`: **5/5 PASS**
- `tests/m001Phase2Isolation.test.ts`: **15/15 PASS**
- `tests/m001Phase2WorkflowRoutesE2E.test.ts`: **6/6 PASS**
- `tests/m001Phase3MemoryIsolation.test.ts`: **20/20 PASS**
- `tests/m001Phase4FrontendIsolation.test.ts`: **17/17 PASS**
- `tests/autonomousControl.test.ts`: **PASS**
- `tests/approvalsFlow.test.ts`: **4/4 PASS**
- `tests/falseSuccessPrevention480.test.ts`: **5/5 PASS**
- `tests/multiAgentWriteCoordination.test.ts`: **PASS**
- `tests/globalChatAutonomous480.test.ts`: **15/15 PASS**

**Total verificado:** **14/14 suites, 153/153 pruebas PASS.**

---

## 18. TypeScript

`lint_applet` (`tsc --noEmit`): **PASS (0 errores)**.

---

## 19. Build

`compile_applet` (build de producción Vite): **PASS (`Build succeeded - the applet is compiled`)**.

---

## 20. Seguridad

- Escaneo de secretos sobre todos los archivos nuevos/modificados: **PASS (`CLEAN_NO_SECRETS`)**.
- Todas las rutas nuevas usan `resolveOwnerUid(req)` y validación Zod acotada.
- Redacción de secretos aplicada en todos los registros de intento y salud.

---

## 21. Invariantes 40/40/25

Confirmados por script y test:
`{"specializedAgents":40,"engineeringAgents":40,"skills":25}` — **PASS**.

---

## 22. Backup Previo y Posterior

- **Pre-M-005:** `/home/appuser/minato-safe-backups/MINATO_5.4.0_M005_PRE_BACKUP.zip`
  - Manifiesto: `/home/appuser/minato-safe-backups/MINATO_5.4.0_M005_PRE_MANIFEST.json`
  - Archivos: `376` | Tamaño: `6,002,524` bytes
  - SHA-256: `ae30d069915f2d0f5c93079cfb3b58b827fcb9ac535386a42aca329a434ed555`
  - Extracción temporal y verificación de hashes: **376/376 OK (0 discrepancias)**
- **Post-M-005:** `/home/appuser/minato-safe-backups/MINATO_5.4.0_M005_POST_BACKUP.zip`
  - Manifiesto: `/home/appuser/minato-safe-backups/MINATO_5.4.0_M005_POST_MANIFEST.json`
  - Archivos: `378` | Tamaño: `6,030,570` bytes
  - SHA-256: `29478ca0074894518c5b1e1ddc3e7a12dfac9205e6c9d52f001d62896b776b5a`
  - Extracción temporal y verificación de hashes: **378/378 OK (0 discrepancias)**

---

## 23. Limitaciones

- Los respaldos se guardaron localmente en `/home/appuser/minato-safe-backups/` al no existir token de respaldo remoto configurado en este entorno.
- El flujo directo `ProviderRegistry.ask()` conserva compatibilidad con sus consumidores heredados; la coordinación centralizada M-005 envuelve las ejecuciones multi-agente y autónomas mediante `ProviderRetryManager` sin alterar credenciales ni configuraciones de proveedores existentes.

---

## 24. Fallos Preexistentes

No se modificaron pruebas fuera del alcance de M-005. Durante la verificación M-005 no se introdujeron fallos nuevos en ninguna de las 14 suites ejecutadas.

---

## 25. Veredicto Final

**Veredicto M-005:** **PASS**  
**Estado:** Detenido a la espera de autorización explícita antes de iniciar M-006.
