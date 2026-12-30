#!/usr/bin/env node
/**
 * Helper CLI for the bundled `chat-inspector-rates` skill.
 *
 * Commands:
 *   discover [--recent 40] [--conv <id>] [--data-dir <dir>]
 *     Scans recent Antigravity transcripts in `brain/` plus existing entries in
 *     `rates.json` and prints compact JSON listing all discovered model families.
 *
 *   apply (--json '<json>' | --file <path> | --stdin) [--allow-manual] [--data-dir <dir>]
 *     Validates and atomically merges verified USD $/1M rates into `rates.json`,
 *     preserving `useFallback`, `fallback`, and any untouched model entries.
 *
 *   show [--data-dir <dir>]
 *     Prints the resolved `rates.json` path and current persisted contents.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import {
  mergeRatesFile,
  modelRateKey,
  readRatesFile,
  resolveRatesPath,
  sanitizeSource,
} from '../../../sidecars/chat_inspector/rates.mjs';

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function cleanAbsDir(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  if (raw.trim() !== raw || /[\0,;]/.test(raw) || !isAbsolute(raw)) return '';
  const rest = /^[A-Za-z]:[\\/]/.test(raw) ? raw.slice(2) : raw;
  return rest.includes(':') ? '' : resolvePath(raw);
}

function resolveAppDataDirs() {
  const override = cleanAbsDir(process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR);
  if (override) {
    return existsSync(join(override, 'brain')) ? [override] : [];
  }
  const execDir = cleanAbsDir(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  if (execDir) {
    for (let d = execDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      return existsSync(join(appData, 'brain')) ? [appData] : [];
    }
  }
  const root = join(homedir(), '.gemini');
  return safeReaddir(root)
    .filter((d) => d.isDirectory())
    .map((d) => join(root, d.name))
    .sort()
    .filter((candidate) => existsSync(join(candidate, 'brain')));
}

function collectTranscriptFiles(brainDir, maxDepth = 5) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    const tPath = join(dir, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const s = statSync(tPath);
      if (s.isFile()) {
        found.push({ path: tPath, mtimeMs: s.mtimeMs, size: s.size });
        return;
      }
    } catch {
      // Not a conversation leaf; descend into child dirs.
    }
    if (depth === maxDepth) return;
    for (const ent of safeReaddir(dir)) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith('.')) continue;
      walk(join(dir, ent.name), depth + 1);
    }
  };
  walk(brainDir, 0);
  return found;
}

function extractModelsFromTranscript(filePath) {
  const models = new Set();
  try {
    const raw = readFileSync(filePath, 'utf-8');
    const re = /"model"\s*:\s*"([^"\\]{1,160})"/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const val = m[1].trim();
      if (val) models.add(val);
    }
  } catch {
    // Ignore unreadable or transiently locked transcript.
  }
  return models;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function cmdDiscover(args) {
  const recentLimit = Math.max(1, Math.min(200, Number.parseInt(String(args.recent ?? '40'), 10) || 40));
  const dataDir = typeof args['data-dir'] === 'string' ? args['data-dir'] : null;
  const targetConv = typeof args.conv === 'string' ? args.conv.trim() : '';

  const current = readRatesFile(dataDir);
  const appDirs = resolveAppDataDirs();

  let transcripts = [];
  for (const appData of appDirs) {
    transcripts.push(...collectTranscriptFiles(join(appData, 'brain')));
  }
  transcripts.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const selected = transcripts.slice(0, recentLimit);
  if (targetConv) {
    for (const appData of appDirs) {
      const specific = join(appData, 'brain', ...targetConv.split('/'), '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const s = statSync(specific);
        if (s.isFile() && !selected.some((t) => t.path === specific)) {
          selected.unshift({ path: specific, mtimeMs: s.mtimeMs, size: s.size });
        }
      } catch {}
    }
  }

  const familyVariants = new Map(); // family -> Set(rawModel)
  for (const t of selected) {
    for (const rawModel of extractModelsFromTranscript(t.path)) {
      const fam = modelRateKey(rawModel);
      if (!fam) continue;
      if (!familyVariants.has(fam)) familyVariants.set(fam, new Set());
      familyVariants.get(fam).add(rawModel);
    }
  }

  // Always include existing saved rate keys so all known models get refreshed.
  for (const savedKey of Object.keys(current.rates.models || {})) {
    const fam = modelRateKey(savedKey);
    if (fam && !familyVariants.has(fam)) {
      familyVariants.set(fam, new Set());
    }
  }

  const discoveredFamilies = [...familyVariants.keys()].sort();
  const rawVariants = {};
  for (const fam of discoveredFamilies) {
    rawVariants[fam] = [...familyVariants.get(fam)].sort();
  }

  console.log(JSON.stringify({
    ratesPath: current.path,
    exists: current.exists,
    scannedConversations: selected.length,
    discoveredFamilies,
    rawVariants,
    existingRates: current.rates.models,
  }, null, 2));
}

function cmdApply(args) {
  const dataDir = typeof args['data-dir'] === 'string' ? args['data-dir'] : null;
  const allowManual = Boolean(args['allow-manual']);

  let rawText = '';
  if (typeof args.file === 'string') {
    rawText = readFileSync(args.file, 'utf-8');
  } else if (typeof args.json === 'string') {
    rawText = args.json;
  } else if (args.stdin) {
    rawText = readFileSync(0, 'utf-8');
  } else {
    throw new Error('Provide --json <json>, --file <path>, or --stdin');
  }

  const parsed = JSON.parse(rawText);
  const rawModels = parsed && typeof parsed === 'object' && parsed.models && typeof parsed.models === 'object'
    ? parsed.models
    : parsed;

  if (!rawModels || typeof rawModels !== 'object' || Array.isArray(rawModels)) {
    throw new Error('Expected a JSON object mapping model families to { cache, new, out, source }');
  }

  const verifiedUpdates = {};
  const rejected = [];

  for (const [k, v] of Object.entries(rawModels)) {
    if (!v || typeof v !== 'object') {
      rejected.push({ model: k, reason: 'invalid_entry' });
      continue;
    }
    const src = sanitizeSource(v.source);
    if (!src || (!allowManual && src === 'manual')) {
      rejected.push({ model: modelRateKey(k), reason: 'missing_official_https_source' });
      continue;
    }
    verifiedUpdates[k] = { ...v, source: src };
  }

  const result = mergeRatesFile(verifiedUpdates, dataDir);
  result.rejected = [...rejected, ...(result.rejected || [])];
  console.log(JSON.stringify({
    ok: result.ok,
    changed: result.changed,
    path: result.path,
    applied: result.applied,
    rejected: result.rejected,
  }, null, 2));

  if (!result.ok) process.exitCode = 1;
}

function cmdShow(args) {
  const dataDir = typeof args['data-dir'] === 'string' ? args['data-dir'] : null;
  const current = readRatesFile(dataDir);
  console.log(JSON.stringify({
    path: current.path || resolveRatesPath(dataDir),
    exists: current.exists,
    rates: current.rates,
  }, null, 2));
}

try {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'show';
  if (cmd === 'discover') {
    cmdDiscover(args);
  } else if (cmd === 'apply') {
    cmdApply(args);
  } else if (cmd === 'show') {
    cmdShow(args);
  } else {
    console.error(`Unknown command: ${cmd}. Use: discover | apply | show`);
    process.exitCode = 2;
  }
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
  process.exitCode = 1;
}
