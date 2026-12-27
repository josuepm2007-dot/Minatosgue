# M-006 — Final Validation & External Verification Closure Report

**Proyecto:** MINATO AI STUDIO 5.4.0 (metadatos del paquete: `5.1.0`, marca `MINATO Beta`)  
**Fase:** M-006 — Validación Final sobre **Configuración → Respaldo remoto**  
**Fecha (UTC):** 2026-12-24  
**Veredicto Final M-006:** **`PARTIAL`**

> **Motivo exacto del veredicto (`PARTIAL`):** Todas las verificaciones técnicas, de seguridad, contención temporal, protección contra *traversal* y *symlinks*, aislamiento de rutas HTTP, compilación, TypeScript, escaneo de secretos e invariantes (40 / 40 / 25) **PASAN** (`0` defectos bloqueantes). Sin embargo, dos verificaciones externas reales permanecen pendientes fuera de este entorno de terminal: (1) la ejecución autenticada en vivo de **Verificación SHA-256 en seco** contra los respaldos reales de GitHub usando la sesión del navegador (donde reside la cookie HttpOnly y el token RS256 en memoria del servidor), y (2) la comparación de identidad dual real con una **segunda cuenta Google/Firebase independiente** en ventana de incógnito. No se simulan respuestas ni se declara `PASS` sin evidencia real de dos cuentas independientes.

---

## 1. Verificación de Respaldos Reales y Estado del Gateway

### 1.1 Evidencia previa confirmada desde sesión autenticada de Cuenta A (Fase 2)
- `GET /api/workspace/persistence/gateway/config` → **`HTTP 200`**, `configured: true`, `mode: "gateway"`, `firebaseSessionActive: true`, `firebaseEmailVerified: true`, `firebaseTokenCached: true`, `deleteSupportedByGateway: false`.
- `GET /api/workspace/persistence/status` → **`HTTP 200`**, `local_cas.verified: true`, `remoteConfigured: true`, `pendingBackups: 0`, `failedBackups: 0`.
  - Defecto previo corregido en código: `github_private.verified` permanecía en `false` tras verificaciones exitosas; ahora `GitHubArtifactStore.markVerified()` actualiza `lastVerifiedAt` únicamente cuando una verificación (`verifyVersion` o `dryRunVerifyRemoteVersion`) finaliza con `ok: true`.
- `GET /api/workspace/persistence/remote-projects` → **`HTTP 200`**, **`9` proyectos reales respaldados** detectados:
  - `proj-1c66bcad-c18`, `proj-33d42a21-b4b`, `proj-58b44c53-10c`, `proj-6ba70432-186`, `proj-7f6c65d1-862`, `proj-866d5a6a-85f`, `proj-b0438d9f-d08`, `proj-c7d7d6f5-925`, `proj-f4114004-416`.
- Manifiestos remotos leídos (`GET /api/workspace/persistence/remote-projects/:projectId/versions`):
  - `proj-1c66bcad-c18` → `v1-20261222_184303_326000` (`complete: true`, `2` archivos, `1818` bytes, `treeHash` SHA-256 `53ab229a1e107f4de33bf31363ca811637de4b0af3d752231cb4b9ba0a59e840`).
    - `project.json`: `1228` bytes, SHA-256 `1897d8e34e4335c7a75f19f6c9deee7520e5f84b156cddf8d7513098e3e2de16`.
    - `README.md`: `590` bytes, SHA-256 `b6d3af8932fa562f0a71b89f1eb979ef6d1d5f4647e5cc07ab5d3d641ad6e1d1`.
  - `proj-33d42a21-b4b` → `v23-20261222_174818_767000` (`complete: true`, `43` archivos).

### 1.2 Pruebas en vivo de acceso no autorizado y fuera de ámbito (ejecutadas hoy)
- Local `http://127.0.0.1:3000`:
  - `GET /api/health` → **`HTTP 200`**
  - `GET /api/auth/session` → **`HTTP 401`**
  - `GET /api/workspace/persistence/gateway/config` → **`HTTP 401`**
  - `GET /api/workspace/persistence/status` → **`HTTP 401`**
  - `GET /api/workspace/persistence/remote-projects` → **`HTTP 401`**
  - `POST /api/workspace/persistence/remote-projects/proj-1c66bcad-c18/versions/v1-20261222_184303_326000/dry-run-verify` → **`HTTP 401`**
  - `POST /api/workspace/persistence/isolation-self-check` → **`HTTP 401`**
- Cloudflare Backup Gateway:
  - `GET /health` → **`HTTP 200`**
  - `GET /repos/josuepm2007-dot/MINATO-PROJECT-BACKUPS/contents/minato-backups/shared/` (sin token) → **`HTTP 401`**
  - `GET /repos/josuepm2007-dot/minato.5.1.0/contents/` (repo principal bloqueado, sin token) → **`HTTP 401`**

### 1.3 Verificación SHA-256 en seco (`dryRunVerifyRemoteVersion`)
- **Validada en pruebas automatizadas contra Worker real en loopback (`tests/m006DryRunAndIsolationPanel.test.ts`):** **`PASS`**
  - Caso válido: `ok: true`, `status: 'verified'`, `nonDestructive: true`, `tempCleaned: true`, `treeHashMatch: true`, coincidencia de bytes y SHA-256 por archivo, cero archivos extra/faltantes/corruptos, y `github_private.verified` cambia de `false` → `true` únicamente después de pasar.
  - Caso corrupto: `ok: false`, `status: 'corrupted'`, `corruptedFiles.length >= 1`, `tempCleaned: true`, archivo local intacto.
  - Caso faltante: `ok: false`, `missingFiles.length >= 1`, `tempCleaned: true`.
  - Caso inválido / *traversal* (`../evil`, `../../etc`): rechazado con `WorkspaceProjectError('PROJECT_PATH_UNSAFE', ..., 400)`.
- **Ejecución autenticada en vivo contra respaldo real de GitHub desde sesión de navegador:** **`PENDING`** (la sesión HttpOnly y el token RS256 en RAM no son accesibles desde la terminal CLI; lista para ejecutarse con un clic en **Configuración → Respaldo remoto → Verificar pasarela y respaldos → Ver versiones → Verificación SHA-256 en seco**).

---

## 2. Seguridad de Restauración Temporal y Contención

Auditado en `server/workspace.ts` (`dryRunVerifyRemoteVersion`) y `server/persistence/projectArtifactStore.ts` (`restoreVersionToDir`, `isSafeRelativeFilePath`, `isStrictlyInsideDir`, `verifyDirectoryAgainstManifest`):

- **Directorio temporal aislado:** `fs.mkdtempSync(path.join(os.tmpdir(), 'minato-dry-run-'))`; `restoreDir` y `.gh-restore-staging-*` viven estrictamente dentro de `tempRoot`. **`PASS`**
- **Cero escrituras en proyectos originales / workspace activo:** verificado con archivo centinela local modificado tras el respaldo; permanece intacto tras éxito, corrupción y archivo faltante. **`PASS`**
- **Limpieza garantizada en `finally`:** `tempRoot` se elimina en éxito, discrepancia, error y excepciones; `tempCleaned` devuelve el valor real `!fs.existsSync(tempRoot)` calculado después de la limpieza. `restoreVersionToDir` también elimina su `stagingDir` en su propio `finally`. **`PASS`**
- **Archivos temporales residuales en `/tmp` tras la batería completa:** **`ZERO_RESIDUAL_DRY_RUN_TMP`** (`0` directorios `minato-dry-run-*`). **`PASS`**
- **Protección contra *traversal*, rutas absolutas y *symlinks*:**
  - `projectId` y `versionId` validados con `/^[A-Za-z0-9._-]{1,128}$/` y bloqueo explícito de `..` (`400`, `PROJECT_PATH_UNSAFE`).
  - `isSafeRelativeFilePath` rechaza `\0`, rutas absolutas, letras de unidad (`C:`), `..`, `.` y `.git`.
  - `isStrictlyInsideDir` verifica `path.resolve` y `fs.realpathSync` (impide escape vía *symlinks*).
  - `verifyDirectoryAgainstManifest` rechaza *symlinks* y archivos no regulares (`NOT_REGULAR_FILE`) y omite *symlinks* en el escaneo de archivos extra.
- **Limitación no bloqueante documentada:** no hay cancelación anticipada vía `AbortController` ante desconexión HTTP del cliente (`req.on('close')`), y un `SIGKILL` del proceso a nivel de sistema operativo no ejecuta bloques `finally`.

---

## 3. Aislamiento M-006 (Dos Cuentas Reales Independientes)

- **Endpoint `POST /api/workspace/persistence/isolation-self-check`:** **`PASS` (controles de sesión única)**
  - Sin autenticación → **`HTTP 401`** (verificado en vivo y en pruebas).
  - Con sesión verificada → **`HTTP 200`**, cero fugas de correo, UID, cookie o JWT (solo `accountTag` = primeros 12 hex de SHA-256 de `minato-m006:<uid>`).
  - Comprobaciones reales ejecutadas:
    - `session_identity`: **`ok`** (cuando `emailVerified === true`)
    - `path_traversal_guard` (`readFile('../../etc/passwd')`): **`ok`**
    - `cross_project_isolation` (`!getProjectRecord(foreignProbeId)`): **`ok`**
    - `approval_token_guard` (`verifyApprovalToken` *fail-closed*): **`ok`**
    - `dual_account_comparison`: **`skipped`** (honesto: no se fabrica aprobación sin Cuenta B real)
- **Separación de proyectos, memoria, historial, ejecuciones autónomas, aprobaciones y reglas Firestore:** verificada en las suites automatizadas M-001 (Fases 1–4), `approvalsFlow`, `security`, `security31`, `securityAuditPhase1`, `bootSessionAuth` y `firestore.rules` (**todas `PASS`**).
- **Comparación con segunda cuenta Google/Firebase real e independiente (Cuenta B):** **`PENDING`**.
  - Las pruebas automatizadas o cookies HMAC **no cuentan** como dos cuentas Google/Firebase reales.
  - Procedimiento disponible en la UI (**Configuración → Respaldo remoto → Autoverificación de aislamiento M-006**):
    1. Con **Cuenta A**, pulsar **Ejecutar autoverificación** y **Copiar resumen seguro** (`m006-isolation-v1`).
    2. En ventana de incógnito con **Cuenta B** (otra cuenta Google/Firebase real), repetir **Ejecutar autoverificación** y copiar su resumen seguro.
    3. Pegar el JSON de Cuenta B en el comparador de Cuenta A y pulsar **Comparar con Cuenta B** (comprueba huellas distintas y `0` proyectos compartidos).

---

## 4. Regresiones, Build, TypeScript y Escaneo de Secretos

### 4.1 Suites ejecutadas hoy — **`28 / 28` suites, `211 / 211` pruebas `PASS`**
- **M-001 a M-005:**
  - `m001Phase1Context.test.ts` (5/5)
  - `m001Phase2Isolation.test.ts` (15/15)
  - `m001Phase2WorkflowRoutesE2E.test.ts` (6/6)
  - `m001Phase3MemoryIsolation.test.ts` (20/20)
  - `m001Phase4FrontendIsolation.test.ts` (17/17)
  - `m002RealExecutionVerification.test.ts` (12/12)
  - `m003UnifiedPipelineSemantics.test.ts` (9/9)
  - `m004AgentBudgetManager.test.ts` (11/11)
  - `m005ProviderRetryRecovery.test.ts` (10/10)
- **M-006 nueva suite (DRY-RUN + aislamiento):**
  - `m006DryRunAndIsolationPanel.test.ts` (2/2)
- **Persistencia, pasarela y recuperación (12 suites):**
  - `gatewayDiagnostic.test.ts` (5/5)
  - `githubBackupGateway.test.ts` (4/4)
  - `githubArtifactStore.test.ts` (5/5)
  - `syncExistingProjects.test.ts` (1/1)
  - `projectPersistenceAndRecovery.test.ts` (9/9)
  - `backupE2ERecovery.test.ts` (3/3)
  - `autobackupRepair.test.ts` (3/3)
  - `universalAutobackup.test.ts` (2/2)
  - `outboxCasRetry.test.ts` (3/3)
  - `projectsProtection480.test.ts` (8/8)
  - `projectsRecovery480.test.ts` (6/6)
  - `projectsSourceRecovery480.test.ts` (5/5)
- **Seguridad, aprobaciones, sesión y reglas Firestore (6 suites):**
  - `security.test.ts` (22/22)
  - `security31.test.ts` (16/16)
  - `securityAuditPhase1.test.ts` (2/2)
  - `approvalsFlow.test.ts` (4/4)
  - `bootSessionAuth.test.ts` (1/1)
  - `firestore.rules.test.ts` (5/5)

### 4.2 Build, TypeScript, Secretos e Invariantes
- **Build de producción (`compile_applet`):** **`PASS`** (`Build succeeded - the applet is compiled`).
- **TypeScript (`tsc --noEmit` via `lint_applet`):** **`PASS`** (`0` errores).
- **Escaneo de secretos (`src/`, `server/`, `cloudflare/`):** **`PASS`** (`0` coincidencias para PATs de GitHub, API keys Google/OpenAI, claves privadas PEM, JWT literales y claves AWS).
- **Invariantes verificados en ejecución:**
  - `SPECIALIZED_AGENT_CATALOG.length`: **`40`**
  - `Object.keys(AGENT_SPECIALIZATION_ROUTING).length`: **`40`**
  - `SkillRegistry.list().length`: **`25`**

### 4.3 Cuatro suites heredadas (sin modificar, documentadas honestamente)
Resultado real de ejecución: **`4` suites con `5` fallos / `38` aciertos** (todas expectativas obsoletas previas a M-001 / 5.1; `0` defectos de producción):
1. `tests/autonomous32.test.ts:167` — espera `'code_syntax_or_runtime'`, recibe la taxonomía más específica `'javascript_runtime:js_syntax_error'`.
2. `tests/engineeringRefinement460.test.ts:360` — `skillRec?.verifiedUsed` es `false` porque `cap:truncation_detector` exige `projectId` verificado (aislamiento M-001 intencional).
3. `tests/minato440Evolution.test.ts:138` — `TaskMemoryStore.list('u1', { verifiedOnly: true })` sin `projectId` devuelve `0` en lugar de `1` (aislamiento M-001 intencional).
4. `tests/minato440Evolution.test.ts:378` — `POST /api/autonomous/execute` sin `projectId` devuelve `400` en lugar de `200` (aislamiento M-001 intencional).
5. `tests/surgicalRepair490.test.ts:409` — espera `package.json` `version === '5.0.0'`, el paquete actual es `'5.1.0'`.

---

## 5. Integridad y Respaldos Locales

- **Respaldo PREVIO (esta validación):**
  - ZIP: `/home/appuser/minato-safe-backups/MINATO_5.4.0_M006_FINAL_VAL_PRE_BACKUP.zip`
  - Manifiesto: `/home/appuser/minato-safe-backups/MINATO_5.4.0_M006_FINAL_VAL_PRE_MANIFEST.json`
  - Tamaño: `6,052,914` bytes · Archivos: `382 / 382` (`0` discrepancias)
  - SHA-256: `3d29b0df3f28741f9b174bca851e2b749bbf0feb98952f9480f364efd85c35b4`
- **Respaldo POSTERIOR (tras actualizar este informe):** registrado al pie tras su generación y verificación SHA-256.
- **Respaldos previos preservados sin sobrescribir:** `M005_PRE`, `M005_POST`, `M006_PRE`, `M006_POST`, `M006_CLOSURE_POST`.
- **Git remotes / publicaciones manuales:** no aplican (`NO_GIT`); sin cambios en Firebase, reglas, IAM, Cloudflare, proveedores ni claves.

---

## 6. Limitaciones Externas Restantes y Resumen de Veredicto

| Área | Estado | Evidencia |
|---|---|---|
| Autenticación y lectura remota (Cuenta A, Fase 2 previa) | **`PASS`** | `200` en config/status/remote-projects (`9` proyectos, manifiestos SHA-256). |
| Controles de acceso no autorizado (`401`) en vivo | **`PASS`** | Todas las rutas locales (incluidas `dry-run-verify` e `isolation-self-check`) y gateway → `401`. |
| Seguridad de restauración temporal, *traversal*, *symlinks* y limpieza | **`PASS`** | `tempRoot` en `os.tmpdir()`, `finally` con `tempCleaned` real, `0` residuales en `/tmp`. |
| Verificación SHA-256 en seco (pruebas automatizadas loopback) | **`PASS`** | Válido/corrupto/faltante/*traversal* y transición `github_private.verified` `false → true`. |
| Verificación SHA-256 en seco en vivo (sesión de navegador Cuenta A) | **`PENDING`** | Requiere clic del usuario en **Configuración → Respaldo remoto** (token RS256 solo en RAM de sesión). |
| Aislamiento de sesión única y comparador M-006 (sin PII) | **`PASS`** | `accountTag` hash 12 hex; sin correos, UIDs, cookies ni JWTs. |
| Aislamiento dual real (dos cuentas Google/Firebase independientes) | **`PENDING`** | Requiere segunda cuenta real en ventana de incógnito y comparación en el panel. |
| Regresiones M-001..M-006 + persistencia + seguridad + reglas | **`PASS`** | `28 / 28` suites (`211 / 211` tests). |
| TypeScript, build de producción, secretos e invariantes | **`PASS`** | `tsc --noEmit` `0` errores, build OK, `0` secretos, `40 / 40 / 25`. |
| 4 suites heredadas fuera de M-001..M-005 | **`DOCUMENTED`** | `5` fallos por expectativas obsoletas; sin modificar y sin defectos de producción. |
| `npm audit` CLI | **`ENOLOCK`** | Sin `package-lock.json` (solo `bun.lock`); bulk advisory previo `0/425`. |
| **VEREDICTO FINAL M-006** | **`PARTIAL`** | **Listo técnicamente; pendiente solo la ejecución en navegador de la verificación SHA-256 en seco real y la comparación con Cuenta B real.** |

*No se inició M-007, no se añadieron funcionalidades nuevas, no se modificó Firebase/reglas/IAM/Cloudflare ni se alteraron las 4 suites heredadas.*
