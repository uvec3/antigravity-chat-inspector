/**
 * Chat Inspector sidecar backend (read-only).
 *
 * Reads the currently open conversation's `.system_generated/logs/transcript.jsonl`
 * and `.system_generated/subagents/*.json` (plus each subagent's transcript),
 * caches parsed snapshots by (mtime, size, ino), and serves live telemetry to
 * the Antigravity auxiliary pane.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { parseTranscript, summarizeSubagent } from './parser.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const ID_RE = /^[0-9a-f-]{8,}$/i;
const V1_REALM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const V2_HINT_RE = /^[A-Za-z0-9_-]{1,255}$/;
const V1_ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
const V1_LEAF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function isQualifiedId(id) {
  if (typeof id !== 'string' || id.includes('..')) return false;
  const parts = id.split('/');
  if (parts[0] === 'v1' && parts.length === 4) {
    return V1_REALM_RE.test(parts[1]) && V1_ACTOR_RE.test(parts[2]) && V1_LEAF_RE.test(parts[3]);
  }
  if (parts[0] === 'v2' && parts.length === 5) {
    return V1_REALM_RE.test(parts[1]) && V1_ACTOR_RE.test(parts[2]) && V2_HINT_RE.test(parts[3]) && V1_LEAF_RE.test(parts[4]);
  }
  return false;
}

export function isValidConversationId(id) {
  return typeof id === 'string' && (ID_RE.test(id) || isQualifiedId(id));
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function statKey(filePath) {
  try {
    const s = statSync(filePath);
    if (!s.isFile()) return null;
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// App data directory & brain/ containment validation
// ---------------------------------------------------------------------------

function sidecarAppDataDir() {
  const raw = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (!raw) return null;
  if (raw.trim() !== raw || /[\0,;]/.test(raw) || !isAbsolute(raw)) return '';
  const rest = /^[A-Za-z]:[\\/]/.test(raw) ? raw.slice(2) : raw;
  return rest.includes(':') ? '' : resolvePath(raw);
}

function resolveAppDataDirs() {
  const override = sidecarAppDataDir();
  if (override !== null) {
    return override && existsSync(join(override, 'brain')) ? [override] : [];
  }
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      return existsSync(join(appData, 'brain')) ? [appData] : [];
    }
    return [];
  }
  const root = join(homedir(), '.gemini');
  return safeReaddir(root)
    .sort()
    .map((name) => join(root, name))
    .filter((candidate) => existsSync(join(candidate, 'brain')));
}

function brainPrefix(appData) {
  try {
    const real = realpathSync(join(appData, 'brain'));
    return real.endsWith(sep) ? real : real + sep;
  } catch {
    return '';
  }
}

function withinBrain(appData, targetPath, fileOnly = false) {
  const prefix = brainPrefix(appData);
  if (!prefix || !targetPath) return false;
  try {
    const s = statSync(targetPath);
    if (fileOnly && !s.isFile()) return false;
    const realTarget = realpathSync(targetPath);
    return realTarget.startsWith(prefix);
  } catch {
    return false;
  }
}

function brainPath(appData, convId, ...rel) {
  if (!appData || !isValidConversationId(convId)) return null;
  const root = resolvePath(appData, 'brain');
  const sub = resolvePath(root, ...convId.split('/'));
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  return sub.startsWith(rootPrefix) ? join(sub, ...rel) : null;
}

function locateConversation(convId) {
  if (!isValidConversationId(convId)) return null;
  const dirs = resolveAppDataDirs();
  for (const appData of dirs) {
    const tPath = brainPath(appData, convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (withinBrain(appData, tPath, true)) {
      return { appData, convId, transcriptPath: tPath };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cached transcript & subagent readers
// ---------------------------------------------------------------------------

const transcriptCache = new Map(); // path -> { key, parsed }
const MAX_CACHE_ENTRIES = 64;

const fullStepIndexCache = new Map(); // path -> { key, byLine: Map<number, string>, byStep: Map<number, string> }
const MAX_FULL_INDEX_ENTRIES = 4;
const MAX_FULL_INDEX_BYTES = 25 * 1024 * 1024;
const MAX_FULL_FIELD_CHARS = 500_000;

function readFullStepIndex(appData, filePath) {
  if (!withinBrain(appData, filePath, true)) {
    fullStepIndexCache.delete(filePath);
    return null;
  }
  let stat;
  try {
    stat = statSync(filePath);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }
  const key = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  const hit = fullStepIndexCache.get(filePath);
  if (hit && hit.key === key) {
    fullStepIndexCache.delete(filePath);
    fullStepIndexCache.set(filePath, hit);
    return hit;
  }

  let raw;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }

  const byLine = new Map();
  const byStep = new Map();
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    byLine.set(i, line);
    try {
      const obj = JSON.parse(line);
      if (!obj || typeof obj !== 'object') continue;
      const idx = Number.isInteger(obj.step_index) ? obj.step_index : i;
      byStep.set(idx, line);
    } catch {
      // Tolerate torn final line during active logging.
    }
  }

  const entry = { key, byLine, byStep };
  if (stat.size <= MAX_FULL_INDEX_BYTES) {
    fullStepIndexCache.delete(filePath);
    fullStepIndexCache.set(filePath, entry);
    if (fullStepIndexCache.size > MAX_FULL_INDEX_ENTRIES) {
      fullStepIndexCache.delete(fullStepIndexCache.keys().next().value);
    }
  }
  return entry;
}

function capField(str, maxChars = MAX_FULL_FIELD_CHARS) {
  if (typeof str !== 'string') return { text: '', length: 0, capped: false };
  if (str.length <= maxChars) return { text: str, length: str.length, capped: false };
  return { text: str.slice(0, maxChars), length: str.length, capped: true };
}

export function buildFullStep(convId, stepIndex, lineIndex = null) {
  if (!convId || !isValidConversationId(convId)) {
    return { exists: false, reason: 'invalid_conversation' };
  }
  const idx = Number(stepIndex);
  const lineIdx = lineIndex !== null && lineIndex !== undefined && lineIndex !== '' ? Number(lineIndex) : null;
  const hasValidLine = lineIdx !== null && Number.isInteger(lineIdx) && lineIdx >= 0;
  const hasValidStep = Number.isInteger(idx) && idx >= 0;
  if (!hasValidLine && !hasValidStep) {
    return { exists: false, reason: 'invalid_step' };
  }

  const loc = locateConversation(convId);
  if (!loc) {
    return { exists: false, reason: 'no_transcript' };
  }

  const fullPath = brainPath(loc.appData, loc.convId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const hasFull = Boolean(fullPath && withinBrain(loc.appData, fullPath, true));
  const targetPath = hasFull ? fullPath : loc.transcriptPath;
  const sourceFile = hasFull ? 'transcript_full.jsonl' : 'transcript.jsonl';

  const lookup = (indexObj) => {
    if (!indexObj) return undefined;
    if (hasValidLine) {
      const exact = indexObj.byLine.get(lineIdx);
      if (exact !== undefined) return exact;
    }
    return hasValidStep ? indexObj.byStep.get(idx) : undefined;
  };

  const fullIdxObj = readFullStepIndex(loc.appData, targetPath);
  let rawLine = lookup(fullIdxObj);
  let actualSource = sourceFile;

  // Fallback to compact transcript if the step wasn't flushed to transcript_full.jsonl yet.
  if (rawLine === undefined && hasFull) {
    const compactIdxObj = readFullStepIndex(loc.appData, loc.transcriptPath);
    rawLine = lookup(compactIdxObj);
    actualSource = 'transcript.jsonl';
  }

  if (rawLine === undefined) {
    return { exists: false, conversationId: convId, stepIndex: idx, lineIndex: lineIdx, reason: 'step_not_found' };
  }

  let step;
  try {
    step = JSON.parse(rawLine);
  } catch {
    return { exists: false, conversationId: convId, stepIndex: idx, lineIndex: lineIdx, reason: 'parse_error' };
  }

  const content = capField(step.content || '');
  const thinking = capField(step.thinking || '');
  const error = capField(step.error || '');
  const rawJson = capField(rawLine);

  const toolCalls = Array.isArray(step.tool_calls)
    ? step.tool_calls.map((tc) => ({
        name: typeof tc?.name === 'string' ? tc.name : 'unknown',
        args: tc?.args && typeof tc.args === 'object' ? tc.args : {},
      }))
    : [];

  return {
    exists: true,
    conversationId: convId,
    stepIndex: Number.isInteger(step.step_index) ? step.step_index : idx,
    lineIndex: hasValidLine ? lineIdx : null,
    sourceFile: actualSource,
    content: content.text,
    contentLength: content.length,
    contentCapped: content.capped,
    thinking: thinking.text,
    thinkingLength: thinking.length,
    thinkingCapped: thinking.capped,
    error: error.text,
    toolCalls,
    rawJson: rawJson.text,
    rawLength: rawJson.length,
    rawCapped: rawJson.capped,
  };
}

function readParsedTranscript(appData, filePath) {
  if (!withinBrain(appData, filePath, true)) {
    transcriptCache.delete(filePath);
    return { key: 'missing', parsed: null };
  }
  const key = statKey(filePath);
  if (!key) {
    transcriptCache.delete(filePath);
    return { key: 'missing', parsed: null };
  }
  const hit = transcriptCache.get(filePath);
  if (hit && hit.key === key) {
    transcriptCache.delete(filePath);
    transcriptCache.set(filePath, hit);
    return hit;
  }
  let raw;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return { key: 'error', parsed: null };
  }
  const parsed = parseTranscript(raw);
  const entry = { key, parsed };
  transcriptCache.delete(filePath);
  transcriptCache.set(filePath, entry);
  if (transcriptCache.size > MAX_CACHE_ENTRIES) {
    transcriptCache.delete(transcriptCache.keys().next().value);
  }
  return entry;
}

function readSubagentDescriptors(appData, convId) {
  const dir = brainPath(appData, convId, '.system_generated', 'subagents');
  if (!dir || !withinBrain(appData, dir, false)) return { keyParts: [], descriptors: [] };
  const files = safeReaddir(dir).filter((f) => f.endsWith('.json')).sort();
  const keyParts = [];
  const descriptors = [];
  for (const name of files) {
    if (name.includes('/') || name.includes('\\') || name.includes('..')) continue;
    const full = join(dir, name);
    if (!withinBrain(appData, full, true)) continue;
    const k = statKey(full);
    if (!k) continue;
    keyParts.push(`${name}:${k}`);
    try {
      const obj = JSON.parse(readFileSync(full, 'utf-8'));
      if (obj && typeof obj === 'object' && isValidConversationId(obj.conversationId)) {
        descriptors.push(obj);
      }
    } catch {
      // Ignore malformed descriptor file.
    }
  }
  return { keyParts, descriptors };
}

export function buildInspectSnapshot(convId, clientEtag = '') {
  if (!convId || !isValidConversationId(convId)) {
    return { conversationId: convId || '', exists: false, reason: 'no_conversation' };
  }

  const loc = locateConversation(convId);
  if (!loc) {
    return { conversationId: convId, exists: false, reason: 'no_transcript' };
  }

  const mainStat = statKey(loc.transcriptPath);
  if (!mainStat) {
    return { conversationId: convId, exists: false, reason: 'no_transcript' };
  }

  const { keyParts: subDescKeys, descriptors } = readSubagentDescriptors(loc.appData, loc.convId);
  const subTranscriptPaths = descriptors.map((d) => ({
    descriptor: d,
    path: brainPath(loc.appData, d.conversationId, '.system_generated', 'logs', 'transcript.jsonl'),
  }));

  const etagInputs = [`main:${mainStat}`, ...subDescKeys];
  for (const item of subTranscriptPaths) {
    const sk = item.path && withinBrain(loc.appData, item.path, true) ? statKey(item.path) : 'missing';
    etagInputs.push(`sub:${item.descriptor.conversationId}:${sk || 'missing'}`);
  }

  const etag = createHash('sha1').update(etagInputs.join('|')).digest('hex').slice(0, 16);
  if (clientEtag && clientEtag === etag) {
    return { conversationId: convId, exists: true, etag, unchanged: true };
  }

  const { parsed: mainParsed } = readParsedTranscript(loc.appData, loc.transcriptPath);
  if (!mainParsed) {
    return { conversationId: convId, exists: false, reason: 'read_error' };
  }

  const subagents = subTranscriptPaths.map(({ descriptor, path }) => {
    const subParsed = path ? readParsedTranscript(loc.appData, path).parsed : null;
    return summarizeSubagent(descriptor, subParsed);
  });
  subagents.sort((a, b) => (a.spawnStepIndex ?? 0) - (b.spawnStepIndex ?? 0));

  // Combined totals (main + subagents)
  const buildCombined = (mainSum) => {
    let combinedNew = mainSum.totalNewInput;
    let combinedCache = mainSum.totalCacheRead;
    let combinedOut = mainSum.totalOutput;
    let combinedSteps = mainSum.totalSteps;
    let combinedTools = mainSum.toolCallCount;
    let combinedErrors = mainSum.errorCount;
    let combinedCompactions = mainSum.compactionCount;

    for (const sub of subagents) {
      combinedNew += sub.totalNewInput;
      combinedCache += sub.totalCacheRead;
      combinedOut += sub.totalOutput;
      combinedSteps += sub.totalSteps;
      combinedTools += sub.toolCallCount;
      combinedErrors += sub.errorCount;
      combinedCompactions += sub.compactionCount;
    }
    const combinedIn = combinedNew + combinedCache;
    return {
      totalNewInput: combinedNew,
      totalCacheRead: combinedCache,
      totalOutput: combinedOut,
      totalTokensProcessed: combinedNew + combinedCache + combinedOut,
      overallCacheHitRate: combinedIn > 0 ? combinedCache / combinedIn : null,
      totalSteps: combinedSteps,
      toolCallCount: combinedTools,
      errorCount: combinedErrors,
      compactionCount: combinedCompactions,
      subagentCount: subagents.length,
    };
  };

  return {
    conversationId: convId,
    exists: true,
    etag,
    unchanged: false,
    updatedAt: new Date().toISOString(),
    summary: mainParsed.summary,
    summaryAll: mainParsed.summaryAll,
    combinedTotals: buildCombined(mainParsed.summary),
    combinedTotalsAll: buildCombined(mainParsed.summaryAll),
    chart: mainParsed.chart,
    compactions: mainParsed.compactions,
    rewinds: mainParsed.rewinds,
    truncatedEvents: mainParsed.truncatedEvents,
    modelErrors: mainParsed.modelErrors,
    subagents,
    tools: mainParsed.tools,
    toolsAll: mainParsed.toolsAll,
    failedTools: mainParsed.failedTools,
    steps: mainParsed.steps,
  };
}

// ---------------------------------------------------------------------------
// Start SidecarApp server when run as entrypoint
// ---------------------------------------------------------------------------

function startServer() {
  const app = new SidecarApp();
  console.log(`[chat_inspector] app data dirs: ${resolveAppDataDirs().join(', ')}`);

  for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
    const fullPath = join(__dirname, file);
    app.page(route, () => new Response(readFileSync(fullPath, 'utf-8'), {
      contentType,
      headers: { 'Cache-Control': 'no-store' },
    }));
  }

  app.api('/api/inspect', (data) => {
    const convId = (typeof data?.conversationId === 'string' && data.conversationId.trim())
      || app.config.conversationId
      || '';
    const etag = typeof data?.etag === 'string' ? data.etag : '';
    return buildInspectSnapshot(convId, etag);
  }, 'GET');

  app.api('/api/step', (data) => {
    const convId = (typeof data?.conversationId === 'string' && data.conversationId.trim())
      || app.config.conversationId
      || '';
    const rawStep = data?.step ?? data?.stepIndex;
    const stepIndex = typeof rawStep === 'number' ? rawStep : Number.parseInt(String(rawStep ?? ''), 10);
    const rawLine = data?.line ?? data?.lineIndex;
    const lineIndex = rawLine !== undefined && rawLine !== ''
      ? (typeof rawLine === 'number' ? rawLine : Number.parseInt(String(rawLine), 10))
      : null;
    return buildFullStep(convId, stepIndex, lineIndex);
  }, 'GET');

  app.run();
}

const isMain = process.argv[1] && resolvePath(process.argv[1]) === resolvePath(fileURLToPath(import.meta.url));
if (isMain) {
  startServer();
}
