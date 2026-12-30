/**
 * Persistent USD rate card store for Chat Inspector.
 *
 * Stores ONLY the user's model USD $/1M rate card (`rates.json`) inside
 * Antigravity's dedicated per-sidecar data directory:
 *   `<appDataDir>/sidecar_data/chat-inspector/chat_inspector/data/rates.json`
 *
 * Shared by both the sidecar HTTP backend (`main.mjs`) and the bundled
 * `chat-inspector-rates` skill CLI (`rates_cli.mjs`) so path resolution,
 * model-family normalization, schema validation, and atomic writes never drift.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';

export const RATES_FILENAME = 'rates.json';
export const RATES_SCHEMA_VERSION = 1;
const MAX_RATES_FILE_BYTES = 256 * 1024;
const MAX_MODEL_ENTRIES = 500;
const MAX_RATE_VALUE = 1_000_000;
const MAX_KEY_LENGTH = 160;
const MAX_SOURCE_LENGTH = 512;

export function emptyRates() {
  return {
    version: RATES_SCHEMA_VERSION,
    updatedAt: null,
    useFallback: false,
    fallback: { cache: null, new: null, out: null },
    models: {},
  };
}

// Purely structural family normalization (zero hardcoded model names):
// strips trailing effort/tier tags like -high, -xhigh, -medium, -low, -thinking, -tiered.
export function modelRateKey(model) {
  let k = String(model || '').trim();
  const suffixRe = /[-_](?:xhigh|extra|high|medium|med|low|minimal|thinking|tiered)$/i;
  let guard = 0;
  while (suffixRe.test(k) && guard++ < 4) {
    k = k.replace(suffixRe, '');
  }
  return k || String(model || '').trim();
}

export function parseRateNum(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > MAX_RATE_VALUE) return null;
  return n;
}

export function isValidRateEntry(r) {
  if (!r || typeof r !== 'object') return false;
  return (
    parseRateNum(r.cache) !== null ||
    parseRateNum(r.new) !== null ||
    parseRateNum(r.out) !== null
  );
}

export function sanitizeIso(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 64) return null;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function sanitizeSource(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > MAX_SOURCE_LENGTH) return null;
  if (s.toLowerCase() === 'manual') return 'manual';
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' && u.hostname) {
      return u.toString();
    }
  } catch {
    // Reject malformed or non-HTTPS URLs.
  }
  return null;
}

export function sanitizeRateEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cache = parseRateNum(raw.cache);
  const fresh = parseRateNum(raw.new);
  const out = parseRateNum(raw.out);
  if (cache === null && fresh === null && out === null) return null;
  const entry = { cache, new: fresh, out };
  const updatedAt = sanitizeIso(raw.updatedAt);
  if (updatedAt) entry.updatedAt = updatedAt;
  const source = sanitizeSource(raw.source);
  if (source) entry.source = source;
  return entry;
}

export function sanitizeRates(raw) {
  const clean = emptyRates();
  if (!raw || typeof raw !== 'object') return clean;

  clean.useFallback = Boolean(raw.useFallback);
  clean.fallback = {
    cache: parseRateNum(raw.fallback?.cache),
    new: parseRateNum(raw.fallback?.new),
    out: parseRateNum(raw.fallback?.out),
  };

  const updatedAt = sanitizeIso(raw.updatedAt);
  if (updatedAt) clean.updatedAt = updatedAt;

  if (raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models)) {
    let count = 0;
    for (const [rawKey, rawVal] of Object.entries(raw.models)) {
      if (count >= MAX_MODEL_ENTRIES) break;
      if (typeof rawKey !== 'string') continue;
      const key = rawKey.trim();
      if (!key || key.length > MAX_KEY_LENGTH || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      const entry = sanitizeRateEntry(rawVal);
      if (!entry) continue;
      clean.models[key] = entry;
      count++;
    }
  }

  return clean;
}

// ---------------------------------------------------------------------------
// Data directory & rates.json path resolution
// ---------------------------------------------------------------------------

function cleanAbsDir(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  if (raw.trim() !== raw || /[\0,;]/.test(raw) || !isAbsolute(raw)) return '';
  const rest = /^[A-Za-z]:[\\/]/.test(raw) ? raw.slice(2) : raw;
  return rest.includes(':') ? '' : resolvePath(raw);
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export function resolveSidecarDataDir(overrideDir = null) {
  if (overrideDir) {
    const clean = cleanAbsDir(overrideDir);
    if (!clean) throw new Error('Invalid data directory override');
    return clean;
  }

  const customDir = cleanAbsDir(process.env.CHAT_INSPECTOR_DATA_DIR);
  if (customDir) return customDir;

  // Set automatically by Antigravity when launching the sidecar:
  // `<appDataDir>/sidecar_data/chat-inspector/chat_inspector/data`
  const execDataDir = cleanAbsDir(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  if (execDataDir) return execDataDir;

  // Fallback for CLI / out-of-process callers (e.g. bundled skill script).
  const appDataOverride = cleanAbsDir(process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR);
  if (appDataOverride) {
    return join(appDataOverride, 'sidecar_data', 'chat-inspector', 'chat_inspector', 'data');
  }

  const geminiRoot = join(homedir(), '.gemini');
  const candidates = safeReaddir(geminiRoot)
    .sort()
    .map((name) => join(geminiRoot, name));

  // Prefer an existing chat-inspector sidecar_data directory if present.
  for (const appData of candidates) {
    const candidate = join(appData, 'sidecar_data', 'chat-inspector', 'chat_inspector', 'data');
    if (existsSync(candidate)) return candidate;
  }
  // Otherwise prefer an existing appData directory containing brain/.
  for (const appData of candidates) {
    if (existsSync(join(appData, 'brain'))) {
      return join(appData, 'sidecar_data', 'chat-inspector', 'chat_inspector', 'data');
    }
  }
  return join(geminiRoot, 'antigravity', 'sidecar_data', 'chat-inspector', 'chat_inspector', 'data');
}

export function resolveRatesPath(overrideDir = null) {
  return join(resolveSidecarDataDir(overrideDir), RATES_FILENAME);
}

export function getRatesStatKey(overrideDir = null) {
  try {
    const filePath = resolveRatesPath(overrideDir);
    const s = statSync(filePath);
    if (!s.isFile()) return 'missing';
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch {
    return 'missing';
  }
}

export function readRatesFile(overrideDir = null) {
  const filePath = resolveRatesPath(overrideDir);
  let stat;
  try {
    stat = statSync(filePath);
    if (!stat.isFile()) {
      return { exists: false, path: filePath, mtimeMs: null, statKey: 'missing', rates: emptyRates() };
    }
  } catch {
    return { exists: false, path: filePath, mtimeMs: null, statKey: 'missing', rates: emptyRates() };
  }

  if (stat.size > MAX_RATES_FILE_BYTES) {
    return {
      exists: false,
      path: filePath,
      mtimeMs: stat.mtimeMs,
      statKey: `${stat.mtimeMs}:${stat.size}:${stat.ino}`,
      rates: emptyRates(),
      error: 'rates_file_too_large',
    };
  }

  try {
    const raw = readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    const rates = sanitizeRates(parsed);
    return {
      exists: true,
      path: filePath,
      mtimeMs: stat.mtimeMs,
      statKey: `${stat.mtimeMs}:${stat.size}:${stat.ino}`,
      rates,
    };
  } catch {
    return {
      exists: false,
      path: filePath,
      mtimeMs: stat.mtimeMs,
      statKey: `${stat.mtimeMs}:${stat.size}:${stat.ino}`,
      rates: emptyRates(),
      error: 'parse_error',
    };
  }
}

export function writeRatesFile(payload, overrideDir = null) {
  const filePath = resolveRatesPath(overrideDir);
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });

  const clean = sanitizeRates(payload);
  clean.version = RATES_SCHEMA_VERSION;
  clean.updatedAt = new Date().toISOString();

  // Sort model keys deterministically for clean, readable diffs.
  const sortedModels = {};
  for (const key of Object.keys(clean.models).sort()) {
    sortedModels[key] = clean.models[key];
  }
  clean.models = sortedModels;

  const serialized = `${JSON.stringify(clean, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf-8') > MAX_RATES_FILE_BYTES) {
    throw new Error('Rates payload exceeds maximum allowed size');
  }

  const tmpPath = join(dir, `.rates.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    writeFileSync(tmpPath, serialized, { encoding: 'utf-8', mode: 0o600 });
    try {
      renameSync(tmpPath, filePath);
    } catch {
      // Windows fallback when antivirus/indexer briefly holds the target handle.
      writeFileSync(filePath, serialized, { encoding: 'utf-8', mode: 0o600 });
      try { unlinkSync(tmpPath); } catch {}
    }
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }

  const s = statSync(filePath);
  return {
    ok: true,
    exists: true,
    path: filePath,
    mtimeMs: s.mtimeMs,
    statKey: `${s.mtimeMs}:${s.size}:${s.ino}`,
    rates: clean,
  };
}

export function mergeRatesFile(modelUpdates, overrideDir = null) {
  const current = readRatesFile(overrideDir);
  const next = sanitizeRates(current.rates);
  const nowIso = new Date().toISOString();
  const applied = [];
  const rejected = [];

  const entries = modelUpdates && typeof modelUpdates === 'object' && !Array.isArray(modelUpdates)
    ? Object.entries(modelUpdates)
    : [];

  for (const [rawKey, rawVal] of entries) {
    const family = modelRateKey(rawKey);
    if (!family || family.length > MAX_KEY_LENGTH || family === '__proto__' || family === 'constructor' || family === 'prototype') {
      rejected.push({ model: String(rawKey), reason: 'invalid_model_key' });
      continue;
    }
    const sanitized = sanitizeRateEntry({
      ...rawVal,
      updatedAt: rawVal?.updatedAt || nowIso,
    });
    if (!sanitized) {
      rejected.push({ model: family, reason: 'invalid_rate_numbers' });
      continue;
    }
    next.models[family] = sanitized;
    applied.push({ model: family, ...sanitized });
  }

  if (applied.length === 0) {
    return {
      ok: false,
      changed: false,
      path: current.path,
      applied,
      rejected,
      rates: next,
    };
  }

  const saved = writeRatesFile(next, overrideDir);
  return {
    ok: true,
    changed: true,
    path: saved.path,
    mtimeMs: saved.mtimeMs,
    statKey: saved.statKey,
    applied,
    rejected,
    rates: saved.rates,
  };
}
