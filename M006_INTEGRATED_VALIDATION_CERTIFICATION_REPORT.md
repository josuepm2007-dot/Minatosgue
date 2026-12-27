# M-006 — INFORME DE VALIDACIÓN INTEGRAL Y CERTIFICACIÓN

**Proyecto:** MINATO AI STUDIO 5.4.0  
**Fase:** M-006  
**Veredicto Final:** **PARTIAL** (núcleo M-001..M-005 validado al 100% en entorno ejecutable: **21/21 suites, 221/221 pruebas PASS**; se mantiene `PARTIAL` de forma honesta por verificaciones externas no disponibles en este contenedor: OAuth dual real en navegador, backup remoto GitHub y `npm audit` de registro).

---

## 1. Resumen Ejecutivo

Se realizó la auditoría integral de seguridad, arquitectura, ejecución real, pipelines, presupuestos, reintentos/recuperación de proveedores, persistencia, concurrencia, rendimiento y respaldos de **MINATO AI STUDIO 5.4.0**, certificando el funcionamiento conjunto de **M-001, M-002, M-003, M-004 y M-005** sin añadir nuevas funcionalidades ni alterar Firebase, credenciales, proveedores ni dependencias.

No se detectaron defectos nuevos en el núcleo M-001..M-005, por lo que no fue necesario modificar código fuente.

---

## 2. Estado Inicial

- Servidor Express + Vite operativo en puerto 3000 (`GET /api/health` → HTTP `200`, `{"ok":true,"brandName":"MINATO Beta","version":"5.1.0"}`).
- Rutas protegidas verificadas sin sesión:
  - `GET /api/status` → HTTP `401`.
  - `GET /api/autonomous/providers/recovery` → HTTP `401`.
  - `GET /api/autonomous/budgets` → HTTP `401`.
- Informes M-001..M-005 revisados íntegramente.
- Respaldo previo verificado (`379/379` archivos, `0` discrepancias).
- Sin repositorio `.git` local ni variables `MINATO_GITHUB_BACKUP_TOKEN` / `MINATO_GITHUB_BACKUP_GATEWAY_URL` activas en este entorno.

---

## 3. Auditoría M-001 — Aislamiento

**Estado de código y pruebas automatizadas:** **PASS** (`63/63` en las 5 suites M-001 + `globalChatProjectIsolation` `5/5` + `contextIsolation480` `7/7`).

Verificado:
- Aislamiento por `ownerUid`, `projectId`, `projectPath`, `canonicalProjectRoot`, `sessionId`, `executionId`, `runId`.
- `AutonomousExecutionContext`, `verifyProjectIdentity`, `resolveExecutionContext` y `workspace.safePath`.
- Denegación de acceso cruzado entre usuarios y proyectos, aislamiento de memoria, historial, checkpoints, herramientas, aprobaciones y planes autónomos.
- Bloqueo de ejecuciones sin identidad válida, proyectos inexistentes e invalidación de planes incompatibles tras cambio de proyecto.

**Limitación externa preservada (no convertida a PASS):** no existe navegador automatizado ni dos cuentas OAuth reales autorizadas en este contenedor para repetir la verificación visual dual de M-001.

---

## 4. Auditoría M-002 — Ejecución Real

**Estado:** **PASS** (`12/12` en `tests/m002RealExecutionVerification.test.ts`).

Verificado directamente en runtime:
- `normalizePipelineState('EXECUTED', { verified: true, simulated: false })` → `'SUCCEEDED'`.
- `normalizePipelineState('EXECUTED', { verified: false, simulated: false })` → `'VERIFICATION_FAILED'`.
- `normalizePipelineState('COMPLETED', { simulated: true, verified: true })` → `'SIMULATED'`.
- `canDeclarePipelineSucceeded({ ok: true, verified: true, simulated: true }).ok` → `false`.
- Comprobación de existencia, contenido, SHA-256, diff real, exit codes y procesos en `ToolDispatchStatus` y `ExecutionVerifier`.

---

## 5. Auditoría M-003 — Pipelines

**Estado:** **PASS** (`9/9` en `tests/m003UnifiedPipelineSemantics.test.ts`).

Verificado:
- Coherencia entre Chat Global, `UniversalExecutionDispatcher`, `ToolCapabilityRegistry`, `AutonomousControlHub`, `MultiAgentCoordinator`, `WorkflowEngine`, `ExecutionVerifier`, rutas backend y espejo UI `src/utils/pipelineSemantics.ts`.
- Transiciones válidas, eventos correlacionados, persistencia atómica, recuperación honesta tras reinicio, cancelación, reanudación y prevención de falsos éxitos prematuros.

---

## 6. Auditoría M-004 — Presupuestos

**Estado:** **PASS** (`11/11` en `tests/m004AgentBudgetManager.test.ts`).

Verificado:
- Jerarquía completa: `project -> session -> workflow -> task -> execution -> agent`.
- Modos `ECONOMY`, `BALANCED`, `QUALITY` y `CUSTOM` acotados bajo `BUDGET_HARD_SAFETY_CEILINGS` (`maxProjectTokens = 10,000,000`).
- Reservas concurrentes con TTL, liberación de reservas, tokens confirmados/estimados/desconocidos, reasoning/cache, deduplicación sin doble conteo y parada inmediata al agotar el presupuesto.

---

## 7. Auditoría M-005 — Proveedores

**Estado:** **PASS** (`10/10` en `tests/m005ProviderRetryRecovery.test.ts`).

Verificado:
- `ProviderRetryManager` con clasificación estricta (`400`, `401`, `403`, `404`, `408`, `409`, `410`, `413`, `429`, `500`, `502`, `503`, `504`, DNS, TLS, conexión rechazada, red, timeout, JSON malformado, HTTP 200 vacío, modelo retirado/inexistente, cuota agotada, clave inválida, incompatibilidad de capacidades y cancelación).
- Backoff exponencial, jitter, `Retry-After`, tope duro `RETRY_POLICY_HARD_LIMITS.maxAttempts = 6` (`default = 3`).
- Circuit breaker `CLOSED` / `OPEN` / `HALF_OPEN` con límite de sondas y reapertura inmediata ante sonda fallida.
- Health Monitor de 8 estados por proveedor y modelo.
- Idempotencia de 5 estados, bloqueo de duplicados, fallback por capacidades y modo `ECONOMY`, integración M-004 sin doble conteo, persistencia atómica y redacción de secretos.

---

## 8. Resultados E2E — Chat Global y Flujo Integral

Verificado mediante `tests/universalGlobalChatE2E.test.ts` (**7/7 PASS**), `tests/globalChatAutonomous480.test.ts` (**15/15 PASS**), `tests/globalChatProjectIsolation.test.ts` (**5/5 PASS**), `tests/multiAgentWriteCoordination.test.ts` (**10/10 PASS**) y `tests/m005ProviderRetryRecovery.test.ts` (**10/10 PASS**):
- **Escenario A (consulta sencilla):** no activa los 40 agentes ni fuerza pipeline innecesario.
- **Escenario B (proyecto nuevo):** creación aislada en sandbox (apps web, 3D Three.js, CLI y analizador de grafos), validación y pruebas ejecutadas.
- **Escenario C (modificación incremental):** preservación de archivos no tocados, reparación acotada ante error de compilación y bloqueo de conflictos concurrentes.
- **Escenario D (error de proveedor):** detección, backoff/Retry-After, fallback a alternativa compatible, respeto al presupuesto M-004 y reporte honesto.
- **Escenario E (ejecución autónoma):** aprobaciones (`approvalsFlow.test.ts` **4/4 PASS**), evidencias, checkpoints y trazabilidad.
- **Escenario F (aislamiento):** identidades separadas, denegación de accesos cruzados y ausencia de filtraciones.

---

## 9. Seguridad

- `tests/security.test.ts`: **22/22 PASS**.
- `tests/security31.test.ts`: **16/16 PASS**.
- `tests/securityAuditPhase1.test.ts`: **2/2 PASS**.
- `tests/approvalsFlow.test.ts`: **4/4 PASS**.
- Rutas `/api/status`, `/api/autonomous/providers/recovery`, `/api/autonomous/budgets` rechazaron solicitudes sin sesión con HTTP `401`.
- Validación de rutas, path traversal, symlinks, separación de usuarios/proyectos, redacción de secretos y validación Zod verificados.

---

## 10. Estabilidad y Rendimiento

- Ejecución aislada de verificación de backup/recuperación: **15 ms**, **RSS 127 MB**, **heapUsed 6 MB**, **heapDelta 0.03 MB**.
- Suites de concurrencia (`multiAgentWriteCoordination.test.ts`, `globalChatProjectIsolation.test.ts`, `m004AgentBudgetManager.test.ts`, `m005ProviderRetryRecovery.test.ts`): **PASS**, sin bloqueos ni corrupción de archivos.
- Escenarios SSE/reconexión/cancelación cubiertos en `universalGlobalChatE2E.test.ts` y `approvalsFlow.test.ts`: **PASS**.

---

## 11. Persistencia

- `tests/projectPersistenceAndRecovery.test.ts`: **9/9 PASS**.
- Persistencia atómica (temporal + `renameSync`) verificada para presupuestos M-004 (`agent-budgets.json`) y recuperación de proveedores M-005 (`provider-retry-recovery.json`).
- Recuperación honesta tras reinicio verificada en M-003, M-004 y M-005.

---

## 12. Recuperación

Ciclo aislado de respaldo y recuperación verificado (sin tocar proyectos ni respaldos reales):
- Proyecto temporal de `3` archivos (`index.html`, `src/app.ts`, `nested/config.json`) empaquetado en ZIP (`SHA-256: b773edc32e3962d8e03fc1c330e184db7ca9ba7462ba0c2896f5469f78cb607b`).
- Extraído en directorio temporal independiente: **`3/3` hashes SHA-256 idénticos**.
- Modificación posterior sobre la copia restaurada mantuvo el proyecto original **intacto (`origUnchanged: true`)**.

**Distinción explícita:** recuperación **local** comprobada; recuperación externa (**GitHub / Cloudflare**) **no comprobada** en este contenedor por ausencia de credenciales externas.

---

## 13. Backups

- **Pre-M-006:** `/home/appuser/minato-safe-backups/MINATO_5.4.0_M006_PRE_BACKUP.zip`
  - Manifiesto: `/home/appuser/minato-safe-backups/MINATO_5.4.0_M006_PRE_MANIFEST.json`
  - Archivos: `379` | Tamaño: `6,035,842` bytes
  - SHA-256: `10eca39ae79c872f257bc3af051a2031e7195e7e0a5a1dbb7ac2834e83fbc05a`
  - Extracción temporal: **379/379 OK (0 discrepancias)**
- **Post-M-006:** `/home/appuser/minato-safe-backups/MINATO_5.4.0_M006_POST_BACKUP.zip`
  - Manifiesto: `/home/appuser/minato-safe-backups/MINATO_5.4.0_M006_POST_MANIFEST.json`
  - Archivos: `379` | Tamaño: `6,035,842` bytes
  - SHA-256: `9d41278392c1f4495353d2adcf8f372aed2130f06c6dd41295f82db7108f7f8e`
  - Extracción temporal: **379/379 OK (0 discrepancias)**

---

## 14. Pruebas Automatizadas

Ejecutadas con `vitest run --no-file-parallelism`:

**Núcleo M-001..M-005 (9/9 suites, 105/105 PASS):**
- `tests/m001Phase1Context.test.ts`: **5/5 PASS**
- `tests/m001Phase2Isolation.test.ts`: **15/15 PASS**
- `tests/m001Phase2WorkflowRoutesE2E.test.ts`: **6/6 PASS**
- `tests/m001Phase3MemoryIsolation.test.ts`: **20/20 PASS**
- `tests/m001Phase4FrontendIsolation.test.ts`: **17/17 PASS**
- `tests/m002RealExecutionVerification.test.ts`: **12/12 PASS**
- `tests/m003UnifiedPipelineSemantics.test.ts`: **9/9 PASS**
- `tests/m004AgentBudgetManager.test.ts`: **11/11 PASS**
- `tests/m005ProviderRetryRecovery.test.ts`: **10/10 PASS**

**E2E, Seguridad, Aislamiento, Persistencia y Concurrencia (12/12 suites, 116/116 PASS):**
- `tests/universalGlobalChatE2E.test.ts`: **7/7 PASS**
- `tests/globalChatAutonomous480.test.ts`: **15/15 PASS**
- `tests/globalChatProjectIsolation.test.ts`: **5/5 PASS**
- `tests/multiAgentWriteCoordination.test.ts`: **10/10 PASS**
- `tests/autonomousControl.test.ts`: **14/14 PASS**
- `tests/security.test.ts`: **22/22 PASS**
- `tests/security31.test.ts`: **16/16 PASS**
- `tests/securityAuditPhase1.test.ts`: **2/2 PASS**
- `tests/approvalsFlow.test.ts`: **4/4 PASS**
- `tests/falseSuccessPrevention480.test.ts`: **5/5 PASS**
- `tests/projectPersistenceAndRecovery.test.ts`: **9/9 PASS**
- `tests/contextIsolation480.test.ts`: **7/7 PASS**

**Total verificado M-006:** **21/21 suites, 221/221 pruebas PASS.**

---

## 15. TypeScript

`lint_applet` (`tsc --noEmit`): **PASS (0 errores)**.

---

## 16. Build

`compile_applet` (build de producción Vite): **PASS (`Build succeeded - the applet is compiled`)**.

---

## 17. Dependencias

Auditoría de solo lectura sin actualizar paquetes (`npm audit --omit=dev --json`): **`{"unavailable":true}`** en este contenedor (sin respuesta de registro externo para vulnerability DB). No se modificó `package.json` ni `package-lock.json`.

---

## 18. Secretos

Escaneo regex en `server/`, `src/` y `shared/`: **PASS (`CLEAN_NO_SECRETS`)**.

---

## 19. Integridad de 40 Agentes y 25 Skills

Verificado directamente en runtime:
- `SPECIALIZED_AGENT_CATALOG.length`: **`40`**
- `createInitialEngineeringAgents().length`: **`40`**
- `new SkillRegistry().list().length`: **`25`**

---

## 20. Archivos Modificados

Ninguno en código fuente (solo se creó este informe `M006_INTEGRATED_VALIDATION_CERTIFICATION_REPORT.md` y los respaldos locales en `/home/appuser/minato-safe-backups/`).

---

## 21. Defectos Encontrados

**0 defectos nuevos** en M-001, M-002, M-003, M-004 o M-005.

---

## 22. Correcciones Realizadas

No se requirieron correcciones de código en M-006.

---

## 23. Limitaciones

1. Sin token/gateway externo (`MINATO_GITHUB_BACKUP_TOKEN`) ni `.git` local para certificar recuperación remota en GitHub.
2. Sin dos cuentas OAuth reales con navegador automatizado para repetir la prueba visual dual de M-001.
3. Sin acceso a la base de datos de vulnerabilidades de `npm audit` en este entorno (`unavailable`).

---

## 24. Fallos Preexistentes

Se mantienen documentados sin modificar (fuera del alcance de M-001..M-005):
- `tests/autonomous32.test.ts` — fallo preexistente en clasificación del supervisor (`Supervisor classifies cancellations...`).
- `tests/engineeringRefinement460.test.ts` — fallo preexistente en `executes skill-context-budget-compaction E2E...`.
- `tests/surgicalRepair490.test.ts` y `tests/minato440Evolution.test.ts` — aserciones heredadas previas a M-001/v5.1.0 ya documentadas en M-004.

---

## 25. Evidencias

- Salida de suites: `21/21` suites, `221/221` tests `PASS`.
- HTTP live probe: `/api/health` → `200`, rutas protegidas sin sesión → `401`.
- Invariantes runtime: `{"specializedAgents":40,"engineeringAgents":40,"skills":25}`.
- M-002 runtime probe: `EXECUTED+verified -> SUCCEEDED`, `EXECUTED+unverified -> VERIFICATION_FAILED`, `SIMULATED` nunca promovido a `SUCCEEDED`.
- Ciclo de backup/recuperación aislado: `3/3` SHA-256 idénticos, original intacto.
- Manifiestos verificados: `MINATO_5.4.0_M006_PRE_MANIFEST.json` y `MINATO_5.4.0_M006_POST_MANIFEST.json`.

---

## 26. Riesgos Residuales

- Validar respaldo externo en GitHub/Cloudflare cuando se proporcionen credenciales en producción.
- Ejecutar `npm audit` en CI con acceso al registro npm.
- Repetir prueba visual dual OAuth de M-001 cuando existan dos cuentas de prueba autorizadas.
- Actualizar o retirar en una tarea aparte las pruebas heredadas pre-M-001 listadas en la sección 24.

---

## 27. Veredicto Final

**Veredicto M-006:** **`PARTIAL`**

- **M-001:** **PASS** en código/aislamiento/rutas (pendiente re-certificación visual OAuth dual externa).
- **M-002:** **PASS**
- **M-003:** **PASS**
- **M-004:** **PASS**
- **M-005:** **PASS**
- **E2E / Seguridad / Persistencia / Recuperación local / TypeScript / Build / Secretos / 40-40-25:** **PASS**

Detenido sin iniciar nuevas funcionalidades ni fases adicionales, a la espera de autorización expresa.
