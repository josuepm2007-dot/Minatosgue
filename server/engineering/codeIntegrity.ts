import fs from 'node:fs';
import path from 'node:path';

/**
 * Permanent integrity guards shared across Global Chat, Orchestrator, Workspace,
 * and Live Studio to prevent:
 * 1. Corrupt / placeholder JSON files (e.g. `package.json` containing `"..."`).
 * 2. Standalone ellipsis placeholder source files (`...`).
 * 3. React 18/19 `react-dom` root API imports (`createRoot`, `hydrateRoot`)
 *    imported from `'react-dom'` or root CDN URLs instead of `'/client'`, which
 *    crash in native browser ESM (`esm.sh/react-dom@19.0.0` does not export `createRoot`).
 */

const REACT_DOM_CLIENT_EXPORTS = new Set(['createRoot', 'hydrateRoot']);

const NODE_BUILTIN_MODULES = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http',
  'http2', 'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
  'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'sys',
  'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi',
  'worker_threads', 'zlib',
]);

const DEFAULT_RECOVERY_VERSIONS: Record<string, string> = {
  react: '^19.0.0',
  'react-dom': '^19.0.0',
  'react-router-dom': '^7.1.0',
  'react-router': '^7.1.0',
  'lucide-react': '^0.460.0',
  'framer-motion': '^11.11.17',
  three: '^0.170.0',
  '@types/three': '^0.170.0',
  firebase: '^11.0.0',
  clsx: '^2.1.1',
  'tailwind-merge': '^2.5.4',
  zod: '^3.23.8',
  vite: '^6.0.0',
  '@vitejs/plugin-react': '^4.3.4',
  typescript: '^5.7.2',
  '@types/react': '^19.0.0',
  '@types/react-dom': '^19.0.0',
};

const RECOVERY_DEV_ONLY_PACKAGES = new Set([
  'vite',
  '@vitejs/plugin-react',
  'typescript',
  'vitest',
  'eslint',
  'prettier',
  'tsx',
  'tailwindcss',
  '@tailwindcss/vite',
  'postcss',
  'autoprefixer',
]);

export interface JsonIntegrityResult {
  valid: boolean;
  error?: string;
  isPlaceholder?: boolean;
}

export interface ReactDomNormalizationResult {
  code: string;
  rewrittenCount: number;
}

/**
 * Detects files whose entire content is just an ellipsis placeholder
 * (optionally wrapped in braces or comments), e.g.:
 *   ...
 *   // ...
 *   { ... }
 */
export function isStandaloneEllipsisPlaceholder(content: string): boolean {
  const raw = String(content || '');
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^(?:\.\.\.|…)$/.test(trimmed)) return true;

  // Strip JS/JSON comments and check what remains
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .trim();

  if (!stripped) return false;
  if (/^(?:\.\.\.|…)$/.test(stripped)) return true;
  if (/^[\{\[]\s*(?:\.\.\.|…)\s*[\}\]]$/.test(stripped)) return true;
  return false;
}

/**
 * Detects unusable stub/placeholder writes produced by truncated/lazy completions:
 * - Ellipsis placeholders (`...`, `{ ... }`)
 * - Comment-only JS/TS source stubs (`/* Código de Projects.js *\/`, `// TODO: ...`)
 * - Deferred-response prose (`¡Contenido completo en respuesta!`, `Full code in response`)
 */
export function detectPlaceholderOrStubContent(
  filePath: string,
  content: string
): { isPlaceholder: boolean; reason?: string } {
  const raw = String(content ?? '');
  if (isStandaloneEllipsisPlaceholder(raw)) {
    return {
      isPlaceholder: true,
      reason: 'Contenido placeholder ("...") sin implementación real.',
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { isPlaceholder: false };
  }
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  if (
    /^(?:js|jsx|ts|tsx|mjs|cjs|mts|cts|css|scss|html?|json)$/i.test(ext) &&
    (/^\s*¡?\s*(?:contenido|c[oó]digo|implementaci[oó]n)\s+completo\s+(?:en\s+(?:la\s+)?respuesta|aqu[ií]|arriba|abajo)\s*[!.]*\s*$/i.test(
      trimmed
    ) ||
      /^\s*(?:full|complete)\s+(?:code|content|file)\s+(?:in\s+response|above|below|here)\s*[!.]*\s*$/i.test(
        trimmed
      ))
  ) {
    return {
      isPlaceholder: true,
      reason: `Texto placeholder sin código real ("${trimmed.slice(0, 60)}").`,
    };
  }
  if (
    /^(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/i.test(ext) &&
    !/\.d\.[cm]?ts$/i.test(filePath)
  ) {
    const stripped = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .trim();
    if (!stripped) {
      return {
        isPlaceholder: true,
        reason: 'Archivo contiene únicamente comentarios placeholder sin código ejecutable.',
      };
    }
  }
  return { isPlaceholder: false };
}

/**
 * Validates JSON file integrity fail-closed.
 * For `package.json`, also guarantees the parsed root is a plain object.
 */
export function validateJsonContent(filePath: string, content: string): JsonIntegrityResult {
  const raw = String(content ?? '');
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, error: 'Archivo JSON vacío.', isPlaceholder: true };
  }
  if (isStandaloneEllipsisPlaceholder(raw)) {
    return {
      valid: false,
      error: 'Contenido placeholder ("...") no es JSON válido.',
      isPlaceholder: true,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const baseName = filePath.split(/[\\/]+/).pop()?.toLowerCase() || '';
  if (baseName === 'package.json') {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        valid: false,
        error: 'package.json debe contener un objeto JSON raíz válido.',
      };
    }
  }
  return { valid: true };
}

function isPackageJsonPath(filePath: string): boolean {
  return (filePath.split(/[\\/]+/).pop()?.toLowerCase() || '') === 'package.json';
}

export function isPackageJsonFile(filePath: string): boolean {
  return isPackageJsonPath(filePath);
}

/**
 * Matches bare `'react-dom'` (or `'react-dom/index*'`) as well as CDN URLs pointing to the
 * root `react-dom` entry (NOT `/client` or `/server`), e.g.:
 *   https://esm.sh/react-dom@19.0.0?external=react
 *   https://esm.sh/react-dom@19.0.0
 *   https://cdn.jsdelivr.net/npm/react-dom@19.0.0/+esm
 */
const ROOT_REACT_DOM_SPECIFIER_BODY =
  `react-dom(?:\\/index(?:\\.[a-z]+)?)?|https?:\\/\\/(?:esm\\.sh|cdn\\.jsdelivr\\.net\\/npm|unpkg\\.com|cdn\\.skypack\\.dev|ga\\.jspm\\.io\\/npm:)\\/(?:npm\\/)?react-dom(?:@[^/?#'"\\s]+)?(?:\\/index(?:\\.[a-z]+)?)?(?:\\/\\+esm)?(?:\\?[^'"\\s]*)?`;

export function isRootReactDomSpecifier(specifier: string): boolean {
  const s = String(specifier || '').trim();
  if (!s) return false;
  if (/\/(?:client|server)(?:[/?#.]|$)/i.test(s)) return false;
  return new RegExp(`^(?:${ROOT_REACT_DOM_SPECIFIER_BODY})$`, 'i').test(s);
}

export function toReactDomSubpathSpecifier(
  specifier: string,
  subpath: 'client' | 'server' = 'client'
): string {
  const s = String(specifier || '').trim();
  if (!s) return `react-dom/${subpath}`;
  if (/^(?:react-dom)(?:\/index(?:\.[a-z]+)?)?$/i.test(s)) {
    return `react-dom/${subpath}`;
  }
  if (/^https?:\/\//i.test(s)) {
    if (new RegExp(`/${subpath}(?:[/?#.]|$)`, 'i').test(s)) {
      return s;
    }
    const qIdx = s.search(/[?#]/);
    const basePart = (qIdx >= 0 ? s.slice(0, qIdx) : s)
      .replace(/\/+$/, '')
      .replace(/\/\+esm$/i, '')
      .replace(/\/index(?:\.[a-z]+)?$/i, '');
    const suffixPart = qIdx >= 0 ? s.slice(qIdx) : '';
    // Keep bare react-dom/client if query has /+esm on jsDelivr? Wait: jsDelivr doesn't serve subpath via +esm cleanly, esm.sh does.
    return `${basePart}/${subpath}${suffixPart}`;
  }
  return `react-dom/${subpath}`;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Rewrites React 18/19 client-entry imports (`createRoot`, `hydrateRoot`) from
 * `'react-dom'` (or root `react-dom` CDN URLs like `https://esm.sh/react-dom@19.0.0?external=react`)
 * to `'react-dom/client'` (or `${cdnUrl}/client`), preserving aliases and other named/default
 * imports from `'react-dom'`.
 *
 * Handles:
 * - Named imports & re-exports (`import { createRoot } from ...`, `export { createRoot } from ...`)
 * - Minified / multiline imports (`import{createRoot}from"..."`)
 * - Default imports calling `ReactDOM.createRoot(...)` or destructuring `const { createRoot } = ReactDOM`
 * - Namespace imports (`import * as ReactDOM from ...`) calling `ReactDOM.createRoot(...)` or destructuring
 * - Dynamic imports (`await import('react-dom')` destructured or `.createRoot`)
 */
export function normalizeReactDomClientImports(codeText: string): ReactDomNormalizationResult {
  if (!codeText || !/react-dom/i.test(codeText)) {
    return { code: codeText, rewrittenCount: 0 };
  }
  if (!/\b(?:createRoot|hydrateRoot)\b/.test(codeText)) {
    return { code: codeText, rewrittenCount: 0 };
  }

  let rewrittenCount = 0;
  let result = codeText;

  // 1. Named imports (with optional default import, formatted, minified, or multiline):
  //    import { createRoot } from 'react-dom';
  //    import{createRoot}from"react-dom";
  //    import ReactDOM, { createRoot as cr, createPortal } from "react-dom";
  //    import { createRoot } from "https://esm.sh/react-dom@19.0.0?external=react";
  const namedImportRx = new RegExp(
    `\\b(import|export)\\s*(?:([A-Za-z_$][A-Za-z0-9_$]*)\\s*,\\s*)?\\{([^}]+)\\}\\s*from\\s*(['"])(${ROOT_REACT_DOM_SPECIFIER_BODY})\\4\\s*;?`,
    'g'
  );

  result = result.replace(
    namedImportRx,
    (
      fullMatch,
      keyword: 'import' | 'export',
      defaultLocal: string | undefined,
      specBlock: string,
      quote: string,
      rawSpecifier: string
    ) => {
      if (keyword === 'export' && defaultLocal) {
        return fullMatch;
      }
      const specs = specBlock
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);

      const keepSpecs: string[] = [];
      const clientSpecs: string[] = [];

      for (const spec of specs) {
        if (/^type\s+/.test(spec)) {
          keepSpecs.push(spec);
          continue;
        }
        const m = spec.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/);
        if (m && REACT_DOM_CLIENT_EXPORTS.has(m[1])) {
          clientSpecs.push(spec);
        } else {
          keepSpecs.push(spec);
        }
      }

      if (clientSpecs.length === 0) {
        return fullMatch;
      }

      const clientSpecifier = toReactDomSubpathSpecifier(rawSpecifier, 'client');
      rewrittenCount += clientSpecs.length;
      const lines: string[] = [];
      if (keyword === 'export') {
        if (keepSpecs.length > 0) {
          lines.push(`export { ${keepSpecs.join(', ')} } from ${quote}${rawSpecifier}${quote};`);
        }
        lines.push(`export { ${clientSpecs.join(', ')} } from ${quote}${clientSpecifier}${quote};`);
        return lines.join('\n');
      }

      if (defaultLocal && keepSpecs.length > 0) {
        lines.push(
          `import ${defaultLocal}, { ${keepSpecs.join(', ')} } from ${quote}${rawSpecifier}${quote};`
        );
      } else if (defaultLocal) {
        lines.push(`import ${defaultLocal} from ${quote}${rawSpecifier}${quote};`);
      } else if (keepSpecs.length > 0) {
        lines.push(`import { ${keepSpecs.join(', ')} } from ${quote}${rawSpecifier}${quote};`);
      }
      lines.push(`import { ${clientSpecs.join(', ')} } from ${quote}${clientSpecifier}${quote};`);
      return lines.join('\n');
    }
  );

  // 2. Default or Namespace import calling ReactDOM.createRoot(...) / ReactDOM.hydrateRoot(...)
  //    or destructuring `const { createRoot } = ReactDOM;`
  const defaultOrNsImportRx = new RegExp(
    `\\bimport\\s*(?:(\\*\\s*as\\s+)([A-Za-z_$][A-Za-z0-9_$]*)|\\s+([A-Za-z_$][A-Za-z0-9_$]*))\\s*from\\s*(['"])(${ROOT_REACT_DOM_SPECIFIER_BODY})\\4\\s*;?`,
    'g'
  );

  const defaultMatches = [...result.matchAll(defaultOrNsImportRx)];
  for (const match of defaultMatches) {
    const fullMatch = match[0];
    const nsPrefix = match[1] || '';
    const localName = match[2] || match[3];
    const quote = match[4];
    const rawSpecifier = match[5];
    if (!localName || !rawSpecifier) continue;

    const clientSpecifier = toReactDomSubpathSpecifier(rawSpecifier, 'client');
    const escapedLocal = escapeRegExp(localName);
    const createRootCallRx = new RegExp(`\\b${escapedLocal}\\s*\\.\\s*createRoot\\b`, 'g');
    const hydrateRootCallRx = new RegExp(`\\b${escapedLocal}\\s*\\.\\s*hydrateRoot\\b`, 'g');
    const destructureRx = new RegExp(
      `\\b(?:const|let|var)\\s*\\{([^}]*\\b(?:createRoot|hydrateRoot)\\b[^}]*)\\}\\s*=\\s*${escapedLocal}\\s*;?`,
      'g'
    );

    const usesCreateRoot = createRootCallRx.test(result);
    const usesHydrateRoot = hydrateRootCallRx.test(result);
    const destructureMatches = [...result.matchAll(destructureRx)];
    if (!usesCreateRoot && !usesHydrateRoot && destructureMatches.length === 0) continue;

    const strippedCalls = result
      .replace(fullMatch, '')
      .replace(new RegExp(`\\b${escapedLocal}\\s*\\.\\s*(?:createRoot|hydrateRoot)\\b`, 'g'), '')
      .replace(destructureRx, '');
    const stillUsed = new RegExp(`\\b${escapedLocal}\\b`).test(strippedCalls);

    if (!stillUsed && !nsPrefix && destructureMatches.length === 0) {
      result = result.replace(
        fullMatch,
        `import ${localName} from ${quote}${clientSpecifier}${quote};`
      );
      rewrittenCount += 1;
      continue;
    }

    const clientNamedImports = new Set<string>();
    const replacements: Array<{ pattern: RegExp; replacement: string }> = [];

    if (usesCreateRoot) {
      clientNamedImports.add('createRoot as __minatoCreateRoot');
      replacements.push({
        pattern: new RegExp(`\\b${escapedLocal}\\s*\\.\\s*createRoot\\b`, 'g'),
        replacement: '__minatoCreateRoot',
      });
      rewrittenCount += 1;
    }
    if (usesHydrateRoot) {
      clientNamedImports.add('hydrateRoot as __minatoHydrateRoot');
      replacements.push({
        pattern: new RegExp(`\\b${escapedLocal}\\s*\\.\\s*hydrateRoot\\b`, 'g'),
        replacement: '__minatoHydrateRoot',
      });
      rewrittenCount += 1;
    }

    for (const dMatch of destructureMatches) {
      const fullDestructure = dMatch[0];
      const specList = (dMatch[1] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const keepDestructure: string[] = [];
      for (const item of specList) {
        const kv = item.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*))?$/);
        if (kv && REACT_DOM_CLIENT_EXPORTS.has(kv[1])) {
          const origName = kv[1];
          const aliasName = kv[2];
          clientNamedImports.add(
            aliasName && aliasName !== origName ? `${origName} as ${aliasName}` : origName
          );
          rewrittenCount += 1;
        } else {
          keepDestructure.push(item);
        }
      }
      const replacementLine =
        keepDestructure.length > 0
          ? `const { ${keepDestructure.join(', ')} } = ${localName};`
          : '';
      result = result.replace(fullDestructure, replacementLine);
    }

    for (const r of replacements) {
      result = result.replace(r.pattern, r.replacement);
    }

    if (clientNamedImports.size > 0) {
      const clientImportLine = `import { ${Array.from(clientNamedImports).join(', ')} } from ${quote}${clientSpecifier}${quote};`;
      const localStillReferenced = new RegExp(`\\b${escapedLocal}\\b`).test(
        result.replace(fullMatch, '')
      );
      if (!localStillReferenced) {
        result = result.replace(fullMatch, clientImportLine);
      } else {
        result = result.replace(fullMatch, `${fullMatch}\n${clientImportLine}`);
      }
    }
  }

  // 3. Dynamic imports used specifically for createRoot / hydrateRoot:
  //    const { createRoot } = await import('react-dom')
  //    (await import('https://esm.sh/react-dom@19.0.0?external=react')).createRoot
  const dynDestructureRx = new RegExp(
    `(\\{[^}]*\\b(?:createRoot|hydrateRoot)\\b[^}]*\\}\\s*=\\s*await\\s+import\\s*\\(\\s*(['"]))(${ROOT_REACT_DOM_SPECIFIER_BODY})(\\2\\s*\\))`,
    'g'
  );
  result = result.replace(
    dynDestructureRx,
    (_full, pre: string, _q: string, spec: string, post: string) => {
      rewrittenCount += 1;
      return `${pre}${toReactDomSubpathSpecifier(spec, 'client')}${post}`;
    }
  );

  const dynDotRx = new RegExp(
    `(\\bimport\\s*\\(\\s*(['"]))(${ROOT_REACT_DOM_SPECIFIER_BODY})(\\2\\s*\\)(?:\\s*\\.\\s*(?:then|\\s*)?[^;]*?\\b(?:createRoot|hydrateRoot)\\b|\\s*\\)\\s*\\.\\s*(?:createRoot|hydrateRoot)\\b))`,
    'g'
  );
  result = result.replace(
    dynDotRx,
    (_full, pre: string, _q: string, spec: string, post: string) => {
      rewrittenCount += 1;
      return `${pre}${toReactDomSubpathSpecifier(spec, 'client')}${post}`;
    }
  );

  return { code: result, rewrittenCount };
}

/**
 * Ensures any `<script type="importmap">` object maps `'react-dom/client'` and `'react-dom/server'`
 * to valid `/client` / `/server` endpoints (never leaving bare root `react-dom` URLs like
 * `https://esm.sh/react-dom@19.0.0?external=react` in `'react-dom/client'`, which lack `createRoot`).
 */
export function sanitizeReactDomImportMapEntries(
  imports: Record<string, string>,
  fallbackClientUrl?: string,
  fallbackServerUrl?: string
): boolean {
  if (!imports || typeof imports !== 'object') return false;
  let changed = false;

  const existingClient = imports['react-dom/client'];
  if (existingClient) {
    if (isRootReactDomSpecifier(existingClient) || !/\/client(?:[/?#]|$)/i.test(existingClient)) {
      const fixed = /^https?:\/\//i.test(existingClient)
        ? toReactDomSubpathSpecifier(existingClient, 'client')
        : fallbackClientUrl || 'https://esm.sh/react-dom@19.0.0/client?external=react';
      if (fixed !== existingClient) {
        imports['react-dom/client'] = fixed;
        changed = true;
      }
    }
  } else if (fallbackClientUrl) {
    imports['react-dom/client'] = fallbackClientUrl;
    changed = true;
  } else if (imports['react-dom']) {
    imports['react-dom/client'] = toReactDomSubpathSpecifier(imports['react-dom'], 'client');
    changed = true;
  }

  const existingServer = imports['react-dom/server'];
  if (existingServer) {
    if (isRootReactDomSpecifier(existingServer) || !/\/server(?:[/?#]|$)/i.test(existingServer)) {
      const fixed = /^https?:\/\//i.test(existingServer)
        ? toReactDomSubpathSpecifier(existingServer, 'server')
        : fallbackServerUrl || 'https://esm.sh/react-dom@19.0.0/server?external=react';
      if (fixed !== existingServer) {
        imports['react-dom/server'] = fixed;
        changed = true;
      }
    }
  } else if (fallbackServerUrl) {
    imports['react-dom/server'] = fallbackServerUrl;
    changed = true;
  }

  // If a broken `'react-dom/'` prefix lacks a trailing `/` before query (e.g. `...?external=react`),
  // removing it avoids browser importmap resolving `react-dom/client` to `...?external=reactclient`.
  if (typeof imports['react-dom/'] === 'string') {
    const prefixVal = imports['react-dom/'];
    if (/\?/.test(prefixVal) || !prefixVal.endsWith('/')) {
      delete imports['react-dom/'];
      changed = true;
    }
  }

  return changed;
}

/**
 * Applies `normalizeReactDomClientImports` to JS/TS/JSX/TSX module files,
 * and inside `<script ...>` module tags of HTML files.
 */
export function normalizeReactDomForFile(
  filePath: string,
  content: string
): ReactDomNormalizationResult {
  const lower = filePath.toLowerCase();
  if (/\.(?:jsx?|mjs|cjs|tsx?|mts|cts)$/.test(lower)) {
    return normalizeReactDomClientImports(content);
  }
  if (/\.html?$/.test(lower)) {
    let total = 0;
    const updated = content.replace(
      /(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi,
      (full, openTag: string, body: string, closeTag: string) => {
        if (/\bsrc\s*=/i.test(openTag)) return full;
        const norm = normalizeReactDomClientImports(body);
        if (norm.rewrittenCount === 0) return full;
        total += norm.rewrittenCount;
        return `${openTag}${norm.code}${closeTag}`;
      }
    );
    return { code: updated, rewrittenCount: total };
  }
  return { code: content, rewrittenCount: 0 };
}

function collectSourceFilesForPkgRecovery(rootDir: string, maxFiles = 220): string[] {
  const out: string[] = [];
  const skip = new Set(['node_modules', '.git', 'dist', 'build', '.minato-worktrees', 'coverage']);
  const walk = (dir: string) => {
    if (out.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(?:tsx?|jsx?|mjs|cjs|html)$/i.test(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(rootDir);
  return out;
}

function normalizePkgRootForRecovery(spec: string): string {
  const clean = spec.trim();
  if (clean.startsWith('@')) {
    const parts = clean.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : clean;
  }
  return clean.split('/')[0] || clean;
}

export interface HealPackageJsonResult {
  exists: boolean;
  valid: boolean;
  healed: boolean;
  reason?: string;
  recoveredPackage?: Record<string, unknown>;
}

/**
 * Deterministically detects and repairs an invalid/corrupt/placeholder `package.json`
 * (e.g. literally `"..."` or truncated JSON left by an earlier failure) by reconstructing
 * a valid `package.json` from any salvageable fields + actual workspace source imports.
 */
export function healCorruptPackageJsonOnDisk(
  projectRoot: string,
  options?: {
    backupBeforeWrite?: (pkgAbsPath: string, corruptContent: string) => void;
    saveContent?: (repairedJson: string) => void;
  }
): HealPackageJsonResult {
  const resolvedRoot = path.resolve(projectRoot);
  const pkgPath = path.join(resolvedRoot, 'package.json');
  if (!fs.existsSync(pkgPath) || !fs.statSync(pkgPath).isFile()) {
    return { exists: false, valid: true, healed: false };
  }

  let raw = '';
  try {
    raw = fs.readFileSync(pkgPath, 'utf-8');
  } catch (err: unknown) {
    return {
      exists: true,
      valid: false,
      healed: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const check = validateJsonContent('package.json', raw);
  if (check.valid) {
    return { exists: true, valid: true, healed: false };
  }

  // Salvage name / version cleanly if present in corrupt text
  const rawNameMatch = raw.match(/"name"\s*:\s*"([a-zA-Z0-9._/@-]+)"/);
  const fallbackName = path
    .basename(resolvedRoot)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'minato-app';
  const pkgName = rawNameMatch?.[1] || fallbackName;
  const rawVerMatch = raw.match(/"version"\s*:\s*"([0-9]+\.[0-9]+\.[0-9]+[^"]*)"/);
  const pkgVersion = rawVerMatch?.[1] || '1.0.0';

  const sourceFiles = collectSourceFilesForPkgRecovery(resolvedRoot);
  const discoveredDeps = new Set<string>();
  let hasTs = false;
  let hasViteConfig = false;
  let hasReactCode = false;

  const importRe =
    /(?:import|export)\s+(?:[^"'`;\n]+\s+from\s+)?["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)|import\(\s*["']([^"']+)["']\s*\)/g;

  for (const abs of sourceFiles) {
    const base = path.basename(abs).toLowerCase();
    if (/^vite\.config\./.test(base)) hasViteConfig = true;
    if (/\.(?:ts|tsx|mts)$/.test(base)) hasTs = true;
    let code = '';
    try {
      code = fs.readFileSync(abs, 'utf-8');
    } catch {
      continue;
    }
    if (/\bfrom\s+["']react["']|from\s+["']react-dom(?:\/client)?["']/.test(code)) {
      hasReactCode = true;
    }
    for (const m of code.matchAll(importRe)) {
      const spec = (m[1] || m[2] || m[3] || '').trim();
      if (
        !spec ||
        spec.startsWith('.') ||
        spec.startsWith('/') ||
        spec.startsWith('@/') ||
        spec.startsWith('~/') ||
        spec.startsWith('#') ||
        /^(?:https?:|data:|blob:|node:)/i.test(spec)
      ) {
        continue;
      }
      const rootPkg = normalizePkgRootForRecovery(spec);
      if (!rootPkg || NODE_BUILTIN_MODULES.has(rootPkg)) continue;
      discoveredDeps.add(rootPkg);
    }
  }

  const dependencies: Record<string, string> = {};
  const devDependencies: Record<string, string> = {};

  if (hasReactCode) {
    discoveredDeps.add('react');
    discoveredDeps.add('react-dom');
  }

  for (const pkg of Array.from(discoveredDeps).sort()) {
    const ver = DEFAULT_RECOVERY_VERSIONS[pkg] || 'latest';
    if (RECOVERY_DEV_ONLY_PACKAGES.has(pkg)) {
      devDependencies[pkg] = ver;
    } else {
      dependencies[pkg] = ver;
    }
  }

  if (hasViteConfig || hasReactCode) {
    if (!devDependencies.vite) devDependencies.vite = DEFAULT_RECOVERY_VERSIONS.vite;
    if (hasReactCode && !devDependencies['@vitejs/plugin-react']) {
      devDependencies['@vitejs/plugin-react'] = DEFAULT_RECOVERY_VERSIONS['@vitejs/plugin-react'];
    }
  }
  if (hasTs) {
    if (!devDependencies.typescript) devDependencies.typescript = DEFAULT_RECOVERY_VERSIONS.typescript;
    if (hasReactCode) {
      if (!devDependencies['@types/react']) {
        devDependencies['@types/react'] = DEFAULT_RECOVERY_VERSIONS['@types/react'];
      }
      if (!devDependencies['@types/react-dom']) {
        devDependencies['@types/react-dom'] = DEFAULT_RECOVERY_VERSIONS['@types/react-dom'];
      }
    }
  }

  const scripts: Record<string, string> = {};
  if (devDependencies.vite) {
    scripts.dev = 'vite';
    scripts.build = hasTs ? 'tsc -b && vite build' : 'vite build';
    scripts.preview = 'vite preview';
  }
  if (hasTs) {
    scripts.typecheck = 'tsc --noEmit';
  }

  const recovered: Record<string, unknown> = {
    name: pkgName,
    private: true,
    version: pkgVersion,
    type: 'module',
    ...(Object.keys(scripts).length > 0 ? { scripts } : {}),
    ...(Object.keys(dependencies).length > 0 ? { dependencies } : {}),
    ...(Object.keys(devDependencies).length > 0 ? { devDependencies } : {}),
  };

  const formatted = `${JSON.stringify(recovered, null, 2)}\n`;
  if (!validateJsonContent('package.json', formatted).valid) {
    return {
      exists: true,
      valid: false,
      healed: false,
      reason: 'No se pudo sintetizar un package.json válido.',
    };
  }

  if (options?.saveContent) {
    options.saveContent(formatted);
  } else {
    options?.backupBeforeWrite?.(pkgPath, raw);
    const tmp = `${pkgPath}.minato-tmp`;
    try {
      fs.writeFileSync(tmp, formatted, 'utf-8');
      fs.renameSync(tmp, pkgPath);
    } catch (err) {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      throw err;
    }
  }

  return {
    exists: true,
    valid: true,
    healed: true,
    reason: check.error,
    recoveredPackage: recovered,
  };
}

export interface RouterProviderNormalizationResult {
  code: string;
  rewritten: boolean;
}

/**
 * Detects `<RouterProvider router={window.__ROUTER__} />` (raw JSX or esbuild-compiled
 * jsx/jsxDEV/createElement) where `window.__ROUTER__` is never assigned in the module.
 */
export function detectUndefinedRouterProvider(codeText: string): boolean {
  if (!codeText || !/\bRouterProvider\b/.test(codeText)) return false;
  if (!/window\s*\.\s*__ROUTER__\b/.test(codeText)) return false;
  if (/window\s*\.\s*__ROUTER__\s*=/.test(codeText)) return false;
  return true;
}

/**
 * Permanently prevents `TypeError: can't access property "state", e is undefined`
 * caused by LLM-generated entry files that import `App` yet render
 * `<RouterProvider router={window.__ROUTER__} />` without ever initializing `window.__ROUTER__`.
 *
 * Works on BOTH:
 * - Raw JSX/TSX source (Orchestrator / Global Chat write pipelines)
 * - esbuild-transformed ESM output (`jsx`, `jsxDEV`, `React.createElement`) in Live Studio
 *
 * Leaves valid data routers (`createBrowserRouter` + `<RouterProvider router={router} />`)
 * and modules that assign `window.__ROUTER__ = ...` completely untouched.
 */
export function normalizeBrokenMainRouterProvider(
  codeText: string
): RouterProviderNormalizationResult {
  if (!detectUndefinedRouterProvider(codeText)) {
    return { code: codeText, rewritten: false };
  }
  const appImportMatch = codeText.match(
    /\bimport\s+(?:([A-Za-z_$][A-Za-z0-9_$]*)|\{\s*App(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s*\})\s+from\s*['"]\.\/App(?:\.[a-z]+)?['"]/
  );
  // Also match esbuild-bundled identifiers after `./App` has been inlined (e.g. App_default, function App)
  const appIdent =
    appImportMatch?.[1] ||
    appImportMatch?.[2] ||
    (/\bApp_default\b/.test(codeText)
      ? 'App_default'
      : /\b(?:function|const|class)\s+App\b/.test(codeText)
        ? 'App'
        : '');
  if (!appIdent) {
    return { code: codeText, rewritten: false };
  }

  let updated = codeText;
  let rewritten = false;

  // 1. Raw JSX: <RouterProvider router={window.__ROUTER__} />
  const jsxRx = /<RouterProvider\b[^>]*\brouter\s*=\s*\{\s*window\s*\.\s*__ROUTER__\s*\}[^>]*\/>/g;
  if (jsxRx.test(updated)) {
    updated = updated.replace(jsxRx, `<${appIdent} />`);
    rewritten = true;
  }

  // 2. esbuild automatic runtime: jsx(RouterProvider, { router: window.__ROUTER__ })
  //    or jsxDEV(RouterProvider, { router: window.__ROUTER__ }, void 0, false, {...}, this)
  //    or (0, import_jsx_runtime.jsx)(RouterProvider, { router: window.__ROUTER__ })
  const esbuildJsxRx =
    /((?:\(\s*0\s*,\s*[A-Za-z0-9_$.]+\s*\)|[A-Za-z0-9_$.]*jsx(?:DEV)?)\s*\(\s*)RouterProvider(\s*,\s*\{\s*router\s*:\s*window\s*\.\s*__ROUTER__\s*\})/g;
  if (esbuildJsxRx.test(updated)) {
    updated = updated.replace(esbuildJsxRx, `$1${appIdent}, {}`);
    rewritten = true;
  }

  // 3. Classic runtime: createElement(RouterProvider, { router: window.__ROUTER__ })
  const createElRx =
    /(\bcreateElement\s*\(\s*)RouterProvider(\s*,\s*\{\s*router\s*:\s*window\s*\.\s*__ROUTER__\s*\})/g;
  if (createElRx.test(updated)) {
    updated = updated.replace(createElRx, `$1${appIdent}, null`);
    rewritten = true;
  }

  return { code: updated, rewritten };
}

