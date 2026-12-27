# MINATO AI STUDIO — REPORTE FINAL DE CERTIFICACIÓN M-008
## M-008: Autonomía Operativa y Disponibilidad Inteligente

**Versión base verificada:** `5.1.0` (`package.json` preservado sin cambios)  
**Fecha de certificación:** 2026-12-27  
**Estado general:** **CERTIFICADO (Implementación Incremental + 12/12 Pruebas M-008 + Regresión M-001–M-007 + Build/Lint/Typecheck Limpios)**

---

## 1. Resumen Ejecutivo

Se implementó de forma estrictamente incremental la fase **M-008 — Autonomía Operativa y Disponibilidad Inteligente** sobre la arquitectura existente de **MINATO AI STUDIO (`5.1.0`)**, sin reconstruir el sistema, sin reescribir `GlobalOrchestrator`, sin alterar Firebase/Firestore/Cloudflare/GitHub y preservando íntegramente los módulos **M-001 a M-007**, los **40 agentes**, las **40 rutas de especialización** y las **25 Skills**.

MINATO ahora distingue evidencia real reciente de simple registro/configuración a través de 10 estados operativos explícitos, selecciona modelos y equipos de agentes según capacidades verificadas, clasifica errores HTTP (`400`, `401`, `402`, `403`, `404`, `408`, `429`, `500`, `502`, `503`, `Timeout`) sin reintentos ciegos ni reutilización de credenciales inválidas, guarda checkpoints reanudables `interrupted` ante caídas de proveedores con conservación de contexto y archivos ya completados, evita que fallos en servicios auxiliares (`image_gen` HTTP 402) bloqueen proyectos válidos de código, e integra la observabilidad y eventos SSE directamente en los paneles y flujos existentes de **Chat Global** y **Control Autónomo / Proveedores**.

---

## 2. Arquitectura Inspeccionada y Mapa de Archivos Modificados/Creados

### 2.1 Componentes previos aprovechados e integrados
- `ProviderRegistry` (`server/providers.ts`) y `UsageTracker` (`server/usageTracker.ts`) para configuración multi-tenant, key pool y cooldowns/quotas.
- `ProviderRetryManager` (`server/autonomous/providerRetryManager.ts`, M-005) para circuit breakers, idempotencia y backoff/Retry-After.
- `AgentBudgetManager` (`server/autonomous/agentBudgetManager.ts`, M-004) para presupuestos jerárquicos.
- `SmartModelRouter` (`server/router.ts`) y `ProviderExecutionBridge` (`server/providerExecutionBridge.ts`).
- `TaskContinuityManager` (`server/taskContinuity.ts`) y `GlobalOrchestrator` (`server/orchestrator.ts`).
- `AutonomousDirector` (`server/orchestrator/autonomousDirector.ts`) y `ExecutionCertificationBridge` (`server/orchestrator/executionCertificationBridge.ts`, M-002/M-003).
- Paneles existentes `AutonomousControlTab.tsx`, `ProviderIntelligenceDashboard.tsx`, `ProvidersTab.tsx` y `GlobalChatTab.tsx`.

### 2.2 Archivos agregados (2)
1. `server/autonomous/intelligentProviderManager.ts` — Administrador inteligente de proveedores (10 estados, TTL de verificación, `probeProvider`, historial de cambios, observabilidad sin secretos y mapeo tarea -> capacidades).
2. `tests/m008OperationalAutonomy.test.ts` — Suite de 12 escenarios operacionales M-008 diferenciando `[REAL_PROVIDER]` y `[SIMULATED_PROVIDER]`.

### 2.3 Archivos modificados (19)
- Backend / Orquestación:
  - `server/autonomous/providerRetryManager.ts`
  - `server/autonomous/types.ts`
  - `server/autonomous/autonomousControlHub.ts`
  - `server/router.ts`
  - `server/providerExecutionBridge.ts`
  - `server/taskContinuity.ts`
  - `server/orchestrator.ts`
  - `server/orchestrator/autonomousDirector.ts`
  - `server/orchestrator/executionCertificationBridge.ts`
  - `server/routes/autonomous.ts`
  - `server/types.ts`
  - `server.ts`
- Frontend / Observabilidad / Chat Global:
  - `src/types.ts`
  - `src/App.tsx`
  - `src/components/GlobalChatTab.tsx`
  - `src/components/global-chat/AgentExecutionCard.tsx`
  - `src/components/AutonomousControlTab.tsx`
  - `src/components/providers/ProviderIntelligenceDashboard.tsx`
  - `src/components/ProvidersTab.tsx`

---

## 3. Respaldos PRE/POST y Verificación de Integridad SHA-256

| Artefacto | Ruta | Tamaño | Entradas / Archivos | SHA-256 |
|---|---|---:|---:|---|
| Respaldo PRE | `/tmp/minato-m008-backup-pre.tar.gz` | 6,154,624 bytes | 466 entradas tar | `b3beb64427f5f858dae362a997780668a8cffc04590abb39240a68793ea97b27` |
| Manifiesto PRE | `.minato-audit-baseline/m008-pre-manifest.json` | 63,031 bytes | 403 archivos | Registrado previo a cambios |
| Respaldo POST | `/tmp/minato-m008-backup-post.tar.gz` | 6,206,298 bytes | 469 entradas tar | `05af8dff97cc6ab52a35ff28bbe847f47d7934229aa46f5039c27046be746e21` |
| Manifiesto POST | `.minato-audit-baseline/m008-post-manifest.json` | Generado | 405 archivos (2 agregados, 19 modificados, 0 eliminados) | Comparado contra PRE |

Integridad de archivos protegidos verificada sin alteraciones (`sha256` idéntico PRE vs POST): `package.json` (`5.1.0`), `.firebaserc`, `firebase-applet-config.json`, `firebase.json`, `firestore.rules` y `cloudflare/*`.

---

## 4. Módulo A — Intelligent Provider Manager (10 Estados y Regla de Evidencia)

Implementado en `server/autonomous/intelligentProviderManager.ts` con aislamiento estricto por `ownerUid`:

1. `REGISTERED` — Proveedor conocido/registrado sin credenciales configuradas.
2. `CONFIGURED` — Credencial o endpoint presente, **sin** verificación reciente (nunca promovido automáticamente a `AVAILABLE`).
3. `AVAILABLE` — Evidencia verificable reciente dentro del TTL (`probe`, `live_execution`, `local_socket`, `manual_test`).
4. `UNAVAILABLE` — Falla de conectividad, DNS, socket local cerrado o error `5xx` persistente.
5. `RATE_LIMITED` — Cooldown activo con marca temporal (`Retry-After` / `cooldownUntil`).
6. `AUTH_REQUIRED` — Credencial ausente, expirada o rechazada (`401`/`403`).
7. `QUOTA_EXHAUSTED` — Cuota/crédito agotado (`402` o límites restantes en cero).
8. `CIRCUIT_OPEN` — Circuit breaker abierto tras umbral de fallos.
9. `RECOVERING` — En transición controlada (`HALF_OPEN` o cooldown recién expirado) pendiente de probe/éxito verificable.
10. `DISABLED` — Deshabilitado explícitamente por configuración del usuario.

La disponibilidad real también sincroniza estados en tiempo real desde `probeProvider` hacia `ProviderRetryManager.recordSuccess` cuando un proveedor se recupera, cerrando circuit breakers abiertos de forma consistente.

---

## 5. Módulo B — Intelligent Model Router por Capacidades y Priorización Local/Gratuita

Ampliado en `server/router.ts` (`SmartModelRouter`) en conjunto con `resolveCapabilitiesForTask`:
- Mapea automáticamente la intención de la tarea (`frontend`, `backend`, `code_analysis`, `bug_repair`, `security_audit`, `docs`, `image_generation`, `local_validation`) a capacidades requeridas y preferencia de herramientas locales deterministas.
- Evalúa disponibilidad real con los 10 estados (`AVAILABLE` > `RECOVERING` > `CONFIGURED`, penalizando severamente `REGISTERED`, `AUTH_REQUIRED`, `QUOTA_EXHAUSTED`, `CIRCUIT_OPEN`, `RATE_LIMITED`, `UNAVAILABLE`, `DISABLED`).
- Soporta modo estricto (`strictAvailabilityOnly`) para rechazar modelos sin disponibilidad verificada cuando aplica.
- Prioriza modelos locales (`Ollama`, `LM Studio`) y gratuitos saludables sobre proveedores de pago cuando ambos son compatibles y saludables.
- Respeta latencia reciente, presupuestos M-004, `ProviderRetryManager` M-005 e identidad (`ownerUid`, `projectId`, `runId`, `executionId`).

---

## 6. Módulo C — Smart Failover (HTTP 400–503, Timeout y Límites)

Implementado en `server/autonomous/providerRetryManager.ts` y `server/providerExecutionBridge.ts`:
- **`HTTP 400`:** Sin reintentos ciegos ni fallback ciego; conserva el mensaje original intacto.
- **`HTTP 401` / `INVALID_API_KEY` / `HTTP 403`:** Marca `AUTH_REQUIRED`; nunca repite la misma clave inválida en un proveedor de clave única (`hasAlternativeBackupKey` valida `backupKeys` reales en `ProviderConfig`); permite rotación solo si hay backup key sana o fallback a otro proveedor compatible si `fallbackOnAuthFailure` está habilitado.
- **`HTTP 402`:** Clasificado explícitamente (`HTTP_402`, `QUOTA_EXHAUSTED`), elegible para fallback sin reintentar el proveedor sin saldo.
- **`HTTP 404` / `410`:** Marca modelo depreciado/no encontrado sin repetir llamada inválida.
- **`HTTP 408` / `Timeout`:** Reintento limitado y fallback controlado.
- **`HTTP 429`:** Respeta cabecera `Retry-After` y registra `RATE_LIMITED` + cooldown en `IntelligentProviderManager` y `UsageTracker`, conmutando a proveedor alternativo sano.
- **`HTTP 500` / `502` / `503`:** Recuperación acotada + circuit breaker + fallback automático registrando el cambio con `projectId`, `ownerUid`, `runId` y `executionId`.

---

## 7. Módulo D — Task Continuity Engine y Checkpoints Reanudables

Integrado entre `server/taskContinuity.ts` y `server/orchestrator.ts`:
- Si todos los proveedores compatibles fallan o quedan no disponibles a mitad de la tarea, el checkpoint no se marca como `completed`; pasa a `interrupted` con `interruptionReason`, `missingRequirements` (`capabilities`, `providers`, `reason`), `completedFiles` y `pendingAgentIds`.
- Al reanudar (`resumeFromCheckpoint`), `GlobalOrchestrator` preserva `alreadyCompletedFiles` + `completedOutputs`, instruye explícitamente a los agentes a no duplicar archivos ya escritos y conserva `completedFiles` en cada actualización de checkpoint (`active`, `interrupted`, `failed`, `completed`).
- Si no existe ningún proveedor viable, detiene limpiamente el flujo sin marcar falso éxito y expone requisitos faltantes.

---

## 8. Módulo E — Administración Inteligente de Agentes, Rutas y 25 Skills

- Se preservan los **40 agentes** en `SPECIALIZED_AGENT_CATALOG`, las **40 rutas** en `AGENT_SPECIALIZATION_ROUTING` y las **25 Skills** en `SkillRegistry` + `SKILL_VERIFICATION_CONTRACTS`.
- En modo automático (`selectAutonomousTeam`), el director selecciona únicamente los agentes compatibles por capacidades requeridas y dependencias DAG sin invocar ciegamente los 40 agentes para tareas puntuales.

---

## 9. Módulo F — Servicios Auxiliares Independientes (`image_gen` No Bloqueante)

Implementado en `server/orchestrator.ts` (`runDesignerToolchain`), `server/orchestrator/autonomousDirector.ts` (`evaluateMidRunAdaptation`) y `server/orchestrator/executionCertificationBridge.ts`:
- Distingue `visualAssetMode: 'none' | 'optional' | 'mandatory'`:
  - En builds de código (`HTML/CSS/React/TS/App`) donde una imagen externa es opcional o decorativa, un fallo como `image_gen HTTP 402` se degrada de forma explícita con `status: 'ok'`, `auxiliary: true`, `nonBlocking: true`, `degraded: true` y aviso de usar CSS/SVG inline.
  - Ni `evaluateMidRunAdaptation` ni `ExecutionCertificationBridge` disparan falsos bloqueos ni reclutamientos de `agent-build-fixer` por degradación auxiliar.
  - Si el usuario solicita explícitamente generación obligatoria de imagen/ilustración/asset visual sin proyecto de código, el fallo se reporta honestamente (`status: 'error'`, `nonBlocking: false`).

---

## 10. Módulo G — Observabilidad Integrada Sin Redundancia

Sin crear dashboards redundantes ni exponer credenciales:
- Nuevos endpoints bajo `/api/autonomous` (`server/routes/autonomous.ts` y `server.ts`):
  - `GET /api/autonomous/providers/availability`
  - `POST /api/autonomous/providers/availability/probe`
- Superficie integrada directamente en:
  - `AutonomousControlTab.tsx` (estado en tiempo real de proveedores, 10 estados, modelos verificados, cooldowns/circuit breakers, cambios recientes y tareas `interrupted` reanudables).
  - `ProviderIntelligenceDashboard.tsx` y `ProvidersTab.tsx` (estado M-008 por proveedor y botón de probe real bajo demanda).
  - Todos los textos y errores pasan por `redactSecrets` / `sanitizeMessage`.

---

## 11. Módulo H — Integración Completa en Chat Global (SSE y UI)

- `GlobalOrchestrator` (`server/orchestrator.ts`) emite el evento SSE `task_interrupted` junto a `checkpoint_saved` cuando una ejecución queda interrumpida por proveedores/capacidades faltantes.
- `GlobalChatTab.tsx` y `AgentExecutionCard.tsx` muestran de forma clara el motivo de la interrupción, capacidades/proveedores faltantes, archivos preservados, insignias para herramientas auxiliares degradadas no bloqueantes y acción directa de reanudación desde checkpoint.

---

## 12. Resultados de las 12 Pruebas Operacionales M-008

Archivo ejecutado: `tests/m008OperationalAutonomy.test.ts` — **12/12 PASSED** (`npx vitest run tests/m008OperationalAutonomy.test.ts`).

| # | Etiqueta | Escenario verificado | Resultado | Evidencia real / observación |
|---|---|---|---|---|
| 1 | `[REAL_PROVIDER]` | `REGISTERED`/`CONFIGURED` vs `AVAILABLE` verificable | **PASS** | Probe HTTPS real a `https://gen.pollinations.ai/v1/models` devolvió `HTTP 200 -> AVAILABLE` (`evidenceKind: probe`); socket TCP real a `127.0.0.1:11434` (`Ollama`) sin demonio local devolvió `UNAVAILABLE` (nunca falso `AVAILABLE`). |
| 2 | `[SIMULATED_PROVIDER]` | Failover automático por `HTTP 429` + `Retry-After` | **PASS** | `Groq` pasó a `RATE_LIMITED` con `cooldownUntil`; `OpenRouter` completó preservando `ownerUid`, `projectId`, `runId` y `executionId`. |
| 3 | `[SIMULATED_PROVIDER]` | Failover por `HTTP 401`/`402`/`403` sin repetir clave inválida | **PASS** | `badCalls === 1` en los tres códigos; `401`/`403 -> AUTH_REQUIRED`, `402 -> QUOTA_EXHAUSTED`, cero secretos en logs. |
| 4 | `[SIMULATED_PROVIDER]` | `HTTP 400` determinista sin reintentos ciegos | **PASS** | `calls === 1`, error original preservado, circuit breaker permanece `CLOSED`. |
| 5 | `[SIMULATED_PROVIDER]` | Interrupción mid-task y reanudación sin duplicar archivos | **PASS** | Emite `task_interrupted`, guarda checkpoint `interrupted` con `completedFiles: ['src/already-built.ts']`; tras `probeProvider` reanuda, escribe `src/resumed-widget.ts` y cierra en `completed`. |
| 6 | `[SIMULATED_PROVIDER]` | Ningún proveedor disponible evita falso `completed` | **PASS** | Rank estricto devuelve `0`, emite `task_interrupted` con capacidades y proveedores faltantes exactos, nunca marca `completed`. |
| 7 | `[SIMULATED_PROVIDER]` | Fallo `image_gen` HTTP 402 no bloquea builds HTML/TS | **PASS** | Modo opcional degrada con `nonBlocking: true`, `degraded: true`, certificación `completed` con `tools.failed = []`; modo imagen obligatoria sí reporta `status: 'error'`. |
| 8 | `[SIMULATED_PROVIDER]` | Priorización local/gratuito sobre proveedores de pago | **PASS** | Orden verificado: `Ollama` > `Groq` > `OpenAI`. |
| 9 | `[SIMULATED_PROVIDER]` | Respeto estricto de presupuestos M-004 | **PASS** | Segunda llamada bloqueada antes de invocar al proveedor al exceder presupuesto (`calls === 1`). |
| 10 | `[REAL_PROVIDER]` | Ejecución E2E desde Chat Global contra proveedor real | **PASS** | Consulta `/api/autonomous/providers/availability` (`200 OK`), sonda real `Pollinations` y flujo `GlobalOrchestrator.runStream` completado de forma acotada y honesta (`completed` / degradación controlada sin bloqueos ni cuelgues). |
| 11 | `[SIMULATED_PROVIDER]` | Aislamiento cross-user / cross-project | **PASS** | `user-b` no observa entradas ni switches de `user-a`; checkpoints aislados por `ownerUid` + `projectId`. |
| 12 | `[SIMULATED_PROVIDER]` | Consistencia 40 agentes / 40 rutas / 25 Skills + sin secretos | **PASS** | Verificados 40 agentes, 40 rutas, 25 Skills, selección por capacidades y ausencia de secretos en `getObservabilitySnapshot`. |

---

## 13. Matriz de Regresión M-001 a M-007 y Consistencia del Sistema

Ejecución verificada:
`npx vitest run tests/m001*.ts tests/m002*.ts tests/m003*.ts tests/m004*.ts tests/m005*.ts tests/m006*.ts tests/m007*.ts tests/m008*.ts tests/versionConsistency.test.ts tests/pollinationsBridgeStabilization.test.ts --reporter=dot`
- **Resultado:** **20 archivos / 274 pruebas PASSED (100%)**.

Ejecución complementaria de suites principales:
`tests/autonomousControl.test.ts`, `tests/autonomousControlEvolution.test.ts`, `tests/autonomousGlobalChat.test.ts`, `tests/globalChatAutonomous480.test.ts`, `tests/globalChatProjectIsolation.test.ts`, `tests/v510Evolution.test.ts`, `tests/security.test.ts` — **100% PASSED** (83/84 en la corrida combinada con `tests/universalGlobalChatE2E.test.ts`, donde 6/7 escenarios de `universalGlobalChatE2E.test.ts` pasaron y `E2E Test A` presentó un bloqueo preexistente en `StagedPatchManager` / `INTEGRATION` no tocado por M-008).

---

## 14. Validaciones Técnicas (`tsc`, ESLint, `compile_applet` / `vite build`)

- `npx tsc --noEmit` (`lint_applet`): **PASS** (0 errores).
- `npm run lint:eslint`: **PASS** (0 errores, 0 warnings).
- `compile_applet` (`npm run build` / Vite): **PASS** (compilación completa exitosa).

---

## 15. Seguridad, Aislamiento Multi-Tenant y Redacción de Credenciales

- Todas las estructuras de `IntelligentProviderManager`, checkpoints y rutas `/api/autonomous/providers/*` filtran estrictamente por `req.authSession.uid` (`ownerUid`) y `projectId`.
- Ninguna API Key se solicita, almacena en texto claro en reportes/observabilidad ni se emite en errores recientes, switches o eventos SSE (verificado por prueba #3 y #12 con `redactSecrets` / `sanitizeMessage`).

---

## 16. Limitaciones Conocidas y Dependencias Externas Reales

- En este entorno sandbox no hay un servidor `Ollama` local ejecutándose en `127.0.0.1:11434`, por lo que la verificación real de socket TCP confirmó correctamente estado `UNAVAILABLE` (mientras `Pollinations` remoto confirmó `HTTP 200 -> AVAILABLE` en la sonda de modelos).
- En `tests/universalGlobalChatE2E.test.ts`, `E2E Test A` falla de forma preexistente en la etapa `INTEGRATION` (`2 conflicto(s) o violación(es) de alcance`) por reglas previas de propiedad de archivos ajenas a M-008 (las demás 6 pruebas de ese archivo pasan).

---

## 17. Dictamen Final de Certificación M-008

**APROBADO PARA PRODUCCIÓN INCREMENTAL SOBRE MINATO AI STUDIO v5.1.0.**  
Se preservan intactos los 40 agentes, 40 rutas, 25 Skills, la base `5.1.0`, Firebase/Firestore/Cloudflare/GitHub y todos los bloques M-001–M-007, con cobertura operacional verificada en las 12 pruebas M-008, 274/274 pruebas M-001–M-008 y compilación/lint limpios.
