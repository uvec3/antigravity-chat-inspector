/**
 * Chat Inspector sidecar backend.
 *
 * Strictly read-only toward `.system_generated/logs/transcript.jsonl`,
 * `transcript_full.jsonl`, and `.system_generated/subagents/*.json` (enforced
 * via `brain/` realpath containment). Persists only the user's USD rate card
 * (`rates.json`) inside the sidecar's own dedicated data directory.
 */

import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { extractTranscriptDigest, parseTranscript, summarizeSideQuestion, summarizeSubagent } from './parser.mjs';
import { getRatesStatKey, readRatesFile, resolveRatesPath, writeRatesFile } from './rates.mjs';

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
const MAX_CACHE_ENTRIES = 128;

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

function collectSubagentTree(appData, rootConvId, maxDepth = 6, maxNodes = 64) {
  const visited = new Set([rootConvId]);
  const etagKeys = [];
  const nodes = [];

  const walk = (parentConvId, parentLabel, depth) => {
    if (depth > maxDepth || nodes.length >= maxNodes) return 0;
    const { keyParts, descriptors } = readSubagentDescriptors(appData, parentConvId);
    for (const k of keyParts) {
      etagKeys.push(`subdesc:${parentConvId}:${k}`);
    }

    const sorted = [...descriptors].sort((a, b) => {
      const diff = (a.spawnStepIndex ?? 0) - (b.spawnStepIndex ?? 0);
      return diff !== 0 ? diff : String(a.conversationId).localeCompare(String(b.conversationId));
    });

    let added = 0;
    for (const d of sorted) {
      if (nodes.length >= maxNodes) break;
      if (visited.has(d.conversationId)) continue;
      visited.add(d.conversationId);

      const tPath = brainPath(appData, d.conversationId, '.system_generated', 'logs', 'transcript.jsonl');
      const sk = tPath && withinBrain(appData, tPath, true) ? statKey(tPath) : 'missing';
      etagKeys.push(`sub:${d.conversationId}:${sk || 'missing'}`);

      const desc = d?.subagentDescriptor && typeof d.subagentDescriptor === 'object' ? d.subagentDescriptor : {};
      const label = (typeof desc.role === 'string' && desc.role.trim())
        || (typeof desc.typeName === 'string' && desc.typeName.trim())
        || d.conversationId.slice(0, 8);

      const node = {
        descriptor: d,
        path: tPath,
        depth,
        parentConversationId: parentConvId,
        parentLabel,
        childCount: 0,
      };
      nodes.push(node);
      added++;
      node.childCount = walk(d.conversationId, label, depth + 1);
    }
    return added;
  };

  walk(rootConvId, '', 1);
  return { etagKeys, nodes };
}

// ---------------------------------------------------------------------------
// Side-question (/btw) discovery (strictly read-only inside brain/)
// ---------------------------------------------------------------------------

const sideQuestionIndexCache = new Map(); // appData -> { dirMtimeMs, lastScanMs, nonSideIds: Set, sideMeta: Map }
const SIDE_SCAN_MIN_INTERVAL_MS = 4000;

function readFirstLineFast(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(8192);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return '';
    const chunk = buf.toString('utf-8', 0, bytesRead);
    const nl = chunk.indexOf('\n');
    return (nl >= 0 ? chunk.slice(0, nl) : chunk).trim();
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function getSideQuestionMetaMap(appData) {
  const brainDir = join(appData, 'brain');
  let dirMtimeMs = 0;
  try {
    const s = statSync(brainDir);
    if (!s.isDirectory()) return new Map();
    dirMtimeMs = s.mtimeMs;
  } catch {
    return new Map();
  }

  let cache = sideQuestionIndexCache.get(appData);
  if (!cache) {
    cache = { dirMtimeMs: -1, lastScanMs: 0, nonSideIds: new Set(), sideMeta: new Map() };
    sideQuestionIndexCache.set(appData, cache);
  }

  const now = Date.now();
  const shouldRescanDir = cache.dirMtimeMs !== dirMtimeMs || (now - cache.lastScanMs) >= SIDE_SCAN_MIN_INTERVAL_MS;

  if (shouldRescanDir) {
    cache.dirMtimeMs = dirMtimeMs;
    cache.lastScanMs = now;
    const entries = safeReaddir(brainDir);
    const presentIds = new Set();

    for (const id of entries) {
      if (!isValidConversationId(id)) continue;
      presentIds.add(id);
      if (cache.nonSideIds.has(id)) continue;

      const tPath = brainPath(appData, id, '.system_generated', 'logs', 'transcript.jsonl');
      if (!tPath || !withinBrain(appData, tPath, true)) continue;

      const sk = statKey(tPath);
      if (!sk) continue;

      const existing = cache.sideMeta.get(id);
      if (existing && existing.statKey === sk) continue;

      if (!existing) {
        const line1 = readFirstLineFast(tPath);
        if (!line1) continue;
        let first;
        try {
          first = JSON.parse(line1);
        } catch {
          continue;
        }
        const firstStep = Number.isInteger(first?.step_index) ? first.step_index : 0;
        const firstType = String(first?.type || '');
        if (firstStep === 0 || firstType !== 'USER_INPUT') {
          cache.nonSideIds.add(id);
          continue;
        }
      }

      const { parsed } = readParsedTranscript(appData, tPath);
      if (!parsed || !parsed.steps || parsed.steps.length === 0) continue;
      const first = parsed.steps[0];
      const firstStep = Number.isInteger(first.stepIndex) ? first.stepIndex : 0;
      if (firstStep <= 0 || first.type !== 'USER_INPUT') {
        cache.nonSideIds.add(id);
        cache.sideMeta.delete(id);
        continue;
      }
      const firstMs = Date.parse(first.createdAt || '');
      if (!Number.isFinite(firstMs)) continue;

      let firstModelCtx = null;
      for (const st of parsed.steps) {
        if (st.type === 'PLANNER_RESPONSE' && st.totalContext != null) {
          firstModelCtx = (st.inputTokens || 0) + (st.cacheReadTokens || 0);
          break;
        }
      }

      cache.sideMeta.set(id, {
        id,
        path: tPath,
        statKey: sk,
        firstStep,
        firstMs,
        firstModelCtx,
      });
    }

    // Prune deleted directories from cache.
    for (const id of cache.sideMeta.keys()) {
      if (!presentIds.has(id)) cache.sideMeta.delete(id);
    }
  } else {
    // Refresh statKey of already-known side questions (fast O(K) statSync for live /btw streaming).
    for (const [id, meta] of cache.sideMeta.entries()) {
      const sk = statKey(meta.path);
      if (!sk) {
        cache.sideMeta.delete(id);
        continue;
      }
      if (sk !== meta.statKey) {
        meta.statKey = sk;
        if (meta.firstModelCtx == null) {
          const { parsed } = readParsedTranscript(appData, meta.path);
          if (parsed?.steps) {
            for (const st of parsed.steps) {
              if (st.type === 'PLANNER_RESPONSE' && st.totalContext != null) {
                meta.firstModelCtx = (st.inputTokens || 0) + (st.cacheReadTokens || 0);
                break;
              }
            }
          }
        }
      }
    }
  }

  return cache.sideMeta;
}

export function matchSideQuestionToParent(mainParsed, sqMeta) {
  const steps = mainParsed?.steps || [];
  if (steps.length === 0 || !sqMeta) return false;

  // Side questions themselves are not parents of other side questions.
  const parentFirstStep = Number.isInteger(steps[0].stepIndex) ? steps[0].stepIndex : 0;
  if (parentFirstStep > 0) return false;

  const parentFirstMs = Date.parse(steps[0].createdAt || '');
  if (!Number.isFinite(parentFirstMs) || parentFirstMs > sqMeta.firstMs + 2000) return false;

  let parentLastStep = 0;
  let prevIdx = -1;
  let prevMs = -Infinity;
  let nextAtOrAfterMs = Infinity;
  let ctxBefore = null;

  for (const st of steps) {
    const si = st.stepIndex;
    if (Number.isInteger(si) && si > parentLastStep) parentLastStep = si;
    const ms = Date.parse(st.createdAt || '');
    if (!Number.isInteger(si) || !Number.isFinite(ms)) continue;

    if (si <= sqMeta.firstStep - 1 && ms <= sqMeta.firstMs + 2000) {
      if (si > prevIdx || (si === prevIdx && ms > prevMs)) {
        prevIdx = si;
        prevMs = ms;
      }
    }
    if (si >= sqMeta.firstStep && ms < nextAtOrAfterMs) {
      nextAtOrAfterMs = ms;
    }
    if (
      (st.type === 'PLANNER_RESPONSE' || st.type === 'CHECKPOINT') &&
      st.totalContext != null &&
      si <= sqMeta.firstStep &&
      ms <= sqMeta.firstMs + 2000
    ) {
      ctxBefore = st.totalContext;
    }
  }

  if (parentLastStep < sqMeta.firstStep - 2) return false;
  // Parent must have reached at least (forkStep - 2) by the time /btw was sent.
  if (prevIdx < sqMeta.firstStep - 2) return false;

  const hasLaterStep = Number.isFinite(nextAtOrAfterMs);
  if (hasLaterStep) {
    // Parent must not have already passed forkStep more than 10s before /btw was sent.
    if (nextAtOrAfterMs < sqMeta.firstMs - 10_000) return false;
  } else {
    // Idle parent with no subsequent main steps yet: require tight step & recency bracket.
    if (parentLastStep > sqMeta.firstStep + 1) return false;
    if (sqMeta.firstMs - prevMs > 86_400_000) return false;
  }

  // Context snapshot sanity check: /btw inherits parent's context right at the fork point.
  if (sqMeta.firstModelCtx != null && sqMeta.firstModelCtx > 0 && ctxBefore != null && ctxBefore > 0) {
    const ratio = sqMeta.firstModelCtx / ctxBefore;
    if (ratio < 0.72 || ratio > 1.65) return false;
  }

  return true;
}

function collectSideQuestions(appData, rootConvId, mainParsed) {
  const sideMap = getSideQuestionMetaMap(appData);
  const matched = [];
  const etagKeys = [];

  for (const sq of sideMap.values()) {
    if (sq.id === rootConvId) continue;
    if (!matchSideQuestionToParent(mainParsed, sq)) continue;
    matched.push(sq);
    etagKeys.push(`btw:${sq.id}:${sq.statKey}`);
  }

  matched.sort((a, b) => a.firstStep - b.firstStep || a.firstMs - b.firstMs || a.id.localeCompare(b.id));
  return { matched, etagKeys };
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

  const { parsed: mainParsed } = readParsedTranscript(loc.appData, loc.transcriptPath);
  if (!mainParsed) {
    return { conversationId: convId, exists: false, reason: 'read_error' };
  }

  const tree = collectSubagentTree(loc.appData, loc.convId);
  const sideScan = collectSideQuestions(loc.appData, loc.convId, mainParsed);
  const etagInputs = [`main:${mainStat}`, ...tree.etagKeys, ...sideScan.etagKeys];

  const ratesKey = getRatesStatKey();
  const etag = createHash('sha1').update(etagInputs.join('|')).digest('hex').slice(0, 16);
  if (clientEtag && clientEtag === etag) {
    return { conversationId: convId, exists: true, etag, ratesKey, unchanged: true };
  }

  // Preserve DFS pre-order so nested children stay directly beneath their parent.
  const subagents = tree.nodes.map((node) => {
    const subParsed = node.path ? readParsedTranscript(loc.appData, node.path).parsed : null;
    return summarizeSubagent(node.descriptor, subParsed, {
      depth: node.depth,
      parentConversationId: node.parentConversationId,
      parentLabel: node.parentLabel,
      childCount: node.childCount,
    });
  });

  const sideQuestions = sideScan.matched
    .map((sq) => {
      const { parsed: sqParsed } = readParsedTranscript(loc.appData, sq.path);
      return sqParsed ? summarizeSideQuestion(sq.id, sqParsed) : null;
    })
    .filter(Boolean);

  // Combined totals (main + recursive subagents + /btw side questions)
  const buildCombined = (mainSum, includeUndone = false) => {
    let combinedNew = mainSum.totalNewInput;
    let combinedCache = mainSum.totalCacheRead;
    let combinedOut = mainSum.totalOutput;
    let combinedSteps = mainSum.totalSteps;
    let combinedTools = mainSum.toolCallCount;
    let combinedErrors = mainSum.errorCount;
    let combinedCompactions = mainSum.compactionCount;

    for (const sub of subagents) {
      combinedNew += includeUndone ? sub.totalNewInputAll : sub.totalNewInput;
      combinedCache += includeUndone ? sub.totalCacheReadAll : sub.totalCacheRead;
      combinedOut += includeUndone ? sub.totalOutputAll : sub.totalOutput;
      combinedSteps += includeUndone ? sub.totalStepsAll : sub.totalSteps;
      combinedTools += includeUndone ? sub.toolCallCountAll : sub.toolCallCount;
      combinedErrors += includeUndone ? sub.errorCountAll : sub.errorCount;
      combinedCompactions += includeUndone ? sub.compactionCountAll : sub.compactionCount;
    }
    for (const btw of sideQuestions) {
      combinedNew += includeUndone ? btw.totalNewInputAll : btw.totalNewInput;
      combinedCache += includeUndone ? btw.totalCacheReadAll : btw.totalCacheRead;
      combinedOut += includeUndone ? btw.totalOutputAll : btw.totalOutput;
      combinedSteps += includeUndone ? btw.totalStepsAll : btw.totalSteps;
      combinedTools += includeUndone ? btw.toolCallCountAll : btw.toolCallCount;
      combinedErrors += includeUndone ? btw.errorCountAll : btw.errorCount;
      combinedCompactions += includeUndone ? btw.compactionCountAll : btw.compactionCount;
    }
    const directSubagentCount = subagents.filter((s) => (s.depth || 1) === 1).length;
    const nestedSubagentCount = subagents.length - directSubagentCount;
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
      directSubagentCount,
      nestedSubagentCount,
      sideQuestionCount: sideQuestions.length,
    };
  };

  return {
    conversationId: convId,
    exists: true,
    etag,
    ratesKey,
    unchanged: false,
    updatedAt: new Date().toISOString(),
    summary: mainParsed.summary,
    summaryAll: mainParsed.summaryAll,
    combinedTotals: buildCombined(mainParsed.summary, false),
    combinedTotalsAll: buildCombined(mainParsed.summaryAll, true),
    chart: mainParsed.chart,
    compactions: mainParsed.compactions,
    rewinds: mainParsed.rewinds,
    truncatedEvents: mainParsed.truncatedEvents,
    modelErrors: mainParsed.modelErrors,
    subagents,
    sideQuestions,
    tools: mainParsed.tools,
    toolsAll: mainParsed.toolsAll,
    failedTools: mainParsed.failedTools,
    steps: mainParsed.steps,
  };
}

// ---------------------------------------------------------------------------
// Global All-Chats Aggregator (strictly read-only across brain/)
// ---------------------------------------------------------------------------

const digestCache = new Map(); // path -> { key, digest }
const MAX_DIGEST_CACHE_ENTRIES = 2048;

const subagentLinksCache = new Map(); // dirPath -> { key, childIds: string[] }
const MAX_SUBAGENT_LINKS_ENTRIES = 2048;

function readTranscriptDigest(appData, filePath) {
  if (!withinBrain(appData, filePath, true)) {
    digestCache.delete(filePath);
    return { key: 'missing', digest: null };
  }
  const key = statKey(filePath);
  if (!key) {
    digestCache.delete(filePath);
    return { key: 'missing', digest: null };
  }
  const hit = digestCache.get(filePath);
  if (hit && hit.key === key) {
    digestCache.delete(filePath);
    digestCache.set(filePath, hit);
    return hit;
  }
  let raw;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return { key: 'error', digest: null };
  }
  const digest = extractTranscriptDigest(raw);
  const entry = { key, digest };
  digestCache.delete(filePath);
  digestCache.set(filePath, entry);
  if (digestCache.size > MAX_DIGEST_CACHE_ENTRIES) {
    digestCache.delete(digestCache.keys().next().value);
  }
  return entry;
}

function readSubagentChildIdsCached(appData, convId) {
  const dir = brainPath(appData, convId, '.system_generated', 'subagents');
  if (!dir || !withinBrain(appData, dir, false)) return { key: '', childIds: [] };
  let dirMtime = 0;
  try {
    dirMtime = statSync(dir).mtimeMs;
  } catch {
    return { key: '', childIds: [] };
  }
  const files = safeReaddir(dir).filter((f) => f.endsWith('.json')).sort();
  if (files.length === 0) return { key: '', childIds: [] };

  const keyParts = [String(dirMtime)];
  const validFiles = [];
  for (const name of files) {
    if (name.includes('/') || name.includes('\\') || name.includes('..')) continue;
    const full = join(dir, name);
    if (!withinBrain(appData, full, true)) continue;
    const k = statKey(full);
    if (!k) continue;
    keyParts.push(`${name}:${k}`);
    validFiles.push(full);
  }
  const combinedKey = keyParts.join('|');
  const hit = subagentLinksCache.get(dir);
  if (hit && hit.key === combinedKey) {
    subagentLinksCache.delete(dir);
    subagentLinksCache.set(dir, hit);
    return hit;
  }

  const childIds = [];
  for (const full of validFiles) {
    try {
      const obj = JSON.parse(readFileSync(full, 'utf-8'));
      if (obj && typeof obj === 'object' && isValidConversationId(obj.conversationId)) {
        childIds.push(obj.conversationId);
      }
    } catch {
      // Ignore malformed descriptor.
    }
  }

  const entry = { key: combinedKey, childIds };
  subagentLinksCache.delete(dir);
  subagentLinksCache.set(dir, entry);
  if (subagentLinksCache.size > MAX_SUBAGENT_LINKS_ENTRIES) {
    subagentLinksCache.delete(subagentLinksCache.keys().next().value);
  }
  return entry;
}

function scoreSideQuestionParentMatch(parentDigest, sqDigest) {
  if (!parentDigest || !sqDigest || parentDigest.isSideQuestion) return null;
  const events = parentDigest.events;
  if (!events || events.length === 0) return null;
  if (!sqDigest.firstMs || sqDigest.firstStepIndex <= 0) return null;
  if (!parentDigest.firstMs || parentDigest.firstMs > sqDigest.firstMs + 2000) return null;

  let parentLastStep = 0;
  let prevIdx = -1;
  let prevMs = -Infinity;
  let nextAtOrAfterMs = Infinity;
  let ctxBefore = null;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const si = ev.si;
    if (si > parentLastStep) parentLastStep = si;
    const ms = ev.ms;
    if (!ms) continue;

    if (si <= sqDigest.firstStepIndex - 1 && ms <= sqDigest.firstMs + 2000) {
      if (si > prevIdx || (si === prevIdx && ms > prevMs)) {
        prevIdx = si;
        prevMs = ms;
      }
    }
    if (si >= sqDigest.firstStepIndex && ms < nextAtOrAfterMs) {
      nextAtOrAfterMs = ms;
    }
    if ((ev.kind === 'model' || ev.kind === 'cp') && ev.ctx != null && si <= sqDigest.firstStepIndex && ms <= sqDigest.firstMs + 2000) {
      ctxBefore = ev.ctx;
    }
  }

  if (parentLastStep < sqDigest.firstStepIndex - 2) return null;
  if (prevIdx < sqDigest.firstStepIndex - 2) return null;

  const hasLaterStep = Number.isFinite(nextAtOrAfterMs);
  if (hasLaterStep) {
    if (nextAtOrAfterMs < sqDigest.firstMs - 10_000) return null;
  } else {
    if (parentLastStep > sqDigest.firstStepIndex + 1) return null;
    if (sqDigest.firstMs - prevMs > 86_400_000) return null;
  }

  let ctxPenalty = 0;
  if (sqDigest.firstModelCtx != null && sqDigest.firstModelCtx > 0 && ctxBefore != null && ctxBefore > 0) {
    const ratio = sqDigest.firstModelCtx / ctxBefore;
    if (ratio < 0.72 || ratio > 1.65) return null;
    ctxPenalty = Math.abs(1 - ratio) * 1000;
  }

  // Lower score = tighter match (prefer exact step match + closest prior timestamp + closest context).
  const stepGap = Math.abs((sqDigest.firstStepIndex - 1) - prevIdx) * 10_000;
  const timeGap = Math.max(0, sqDigest.firstMs - prevMs) / 1000;
  return stepGap + ctxPenalty + timeGap;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const MONDAY_EPOCH_OFFSET_MS = 4 * DAY_MS; // 1970-01-05 00:00:00 UTC was Monday

function chooseBucketSpec(spanMs) {
  if (spanMs <= 6 * HOUR_MS) return { granularity: '15m', stepMs: 15 * MINUTE_MS };
  if (spanMs <= 48 * HOUR_MS) return { granularity: '1h', stepMs: HOUR_MS };
  if (spanMs <= 60 * DAY_MS) return { granularity: 'day', stepMs: DAY_MS };
  return { granularity: 'week', stepMs: WEEK_MS };
}

function floorBucketStart(utcMs, granularity, tzOffsetMs) {
  const localMs = utcMs - tzOffsetMs;
  let flooredLocal;
  if (granularity === '15m') {
    flooredLocal = Math.floor(localMs / (15 * MINUTE_MS)) * (15 * MINUTE_MS);
  } else if (granularity === '1h') {
    flooredLocal = Math.floor(localMs / HOUR_MS) * HOUR_MS;
  } else if (granularity === 'day') {
    flooredLocal = Math.floor(localMs / DAY_MS) * DAY_MS;
  } else {
    flooredLocal = Math.floor((localMs - MONDAY_EPOCH_OFFSET_MS) / WEEK_MS) * WEEK_MS + MONDAY_EPOCH_OFFSET_MS;
  }
  return flooredLocal + tzOffsetMs;
}

function addModelUsage(map, model, newIn, cache, out, isCp) {
  if (!model) return;
  let entry = map.get(model);
  if (!entry) {
    entry = { model, steps: 0, compactions: 0, newInput: 0, cacheRead: 0, output: 0 };
    map.set(model, entry);
  }
  if (isCp) entry.compactions++;
  else entry.steps++;
  entry.newInput += newIn;
  entry.cacheRead += cache;
  entry.output += out;
}

function sortModelsByTokens(map) {
  return [...map.values()].sort((a, b) => {
    const ta = a.newInput + a.cacheRead + a.output;
    const tb = b.newInput + b.cacheRead + b.output;
    return tb - ta || b.steps - a.steps || a.model.localeCompare(b.model);
  });
}

export function buildAllChatsSnapshot(opts = {}) {
  let fromMs = Number.isFinite(opts.fromMs) ? opts.fromMs : null;
  let toMs = Number.isFinite(opts.toMs) ? opts.toMs : null;
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    const tmp = fromMs;
    fromMs = toMs;
    toMs = tmp;
  }
  const tzOffsetMin = Number.isFinite(opts.tzOffsetMin) && Math.abs(opts.tzOffsetMin) <= 840
    ? Math.trunc(opts.tzOffsetMin)
    : 0;
  const tzOffsetMs = tzOffsetMin * MINUTE_MS;
  const clientEtag = typeof opts.clientEtag === 'string' ? opts.clientEtag : '';
  const hasTimeFilter = fromMs !== null || toMs !== null;

  const dirs = resolveAppDataDirs();
  const transcripts = []; // { id, appData, path, statKey, digest }
  const seenIds = new Set();
  const directSubParent = new Map(); // childId -> parentId
  const etagInputs = [
    `from:${fromMs ?? 'all'}`,
    `to:${toMs ?? 'all'}`,
    `tz:${tzOffsetMin}`,
  ];

  for (const appData of dirs) {
    const brainDir = join(appData, 'brain');
    const entries = safeReaddir(brainDir).sort();
    for (const id of entries) {
      if (!isValidConversationId(id) || seenIds.has(id)) continue;
      const tPath = brainPath(appData, id, '.system_generated', 'logs', 'transcript.jsonl');
      if (!tPath || !withinBrain(appData, tPath, true)) continue;
      const sk = statKey(tPath);
      if (!sk) continue;

      seenIds.add(id);
      etagInputs.push(`t:${id}:${sk}`);

      const subLinks = readSubagentChildIdsCached(appData, id);
      if (subLinks.key) {
        etagInputs.push(`s:${id}:${subLinks.key}`);
        for (const childId of subLinks.childIds) {
          if (childId !== id && !directSubParent.has(childId)) {
            directSubParent.set(childId, id);
          }
        }
      }

      transcripts.push({ id, appData, path: tPath, statKey: sk, digest: null });
    }
  }

  const ratesKey = getRatesStatKey();
  const etag = createHash('sha1').update(etagInputs.join('|')).digest('hex').slice(0, 16);
  if (clientEtag && clientEtag === etag) {
    return { ok: true, etag, ratesKey, unchanged: true };
  }

  const byId = new Map();
  for (const item of transcripts) {
    const { digest } = readTranscriptDigest(item.appData, item.path);
    if (!digest) continue;
    item.digest = digest;
    byId.set(item.id, item);
  }

  // Resolve each subagent to its topmost existing parent chat (with cycle guard).
  const rootOf = new Map(); // id -> rootChatId
  const roleOf = new Map(); // id -> 'root' | 'subagent' | 'btw'

  const resolveSubRoot = (id) => {
    const visited = new Set([id]);
    let cur = id;
    while (directSubParent.has(cur)) {
      const parent = directSubParent.get(cur);
      if (!parent || visited.has(parent) || !byId.has(parent)) break;
      visited.add(parent);
      cur = parent;
    }
    return cur;
  };

  for (const item of byId.values()) {
    if (directSubParent.has(item.id)) {
      const rootId = resolveSubRoot(item.id);
      if (rootId !== item.id) {
        rootOf.set(item.id, rootId);
        roleOf.set(item.id, 'subagent');
        continue;
      }
    }
    if (!item.digest.isSideQuestion) {
      rootOf.set(item.id, item.id);
      roleOf.set(item.id, 'root');
    }
  }

  // Match /btw side-question trajectories to their best root chat.
  const rootItems = [...byId.values()].filter((it) => roleOf.get(it.id) === 'root');
  for (const item of byId.values()) {
    if (roleOf.has(item.id)) continue;
    let bestRootId = null;
    let bestScore = Infinity;
    for (const candidate of rootItems) {
      const score = scoreSideQuestionParentMatch(candidate.digest, item.digest);
      if (score !== null && score < bestScore) {
        bestScore = score;
        bestRootId = candidate.id;
      }
    }
    if (bestRootId) {
      rootOf.set(item.id, bestRootId);
      roleOf.set(item.id, 'btw');
    } else {
      // Orphan /btw whose parent is no longer in brain/: keep as standalone so zero tokens are lost.
      rootOf.set(item.id, item.id);
      roleOf.set(item.id, 'root');
    }
  }

  // Group transcripts under their root chat (every brain/<id> counted exactly once).
  const groups = new Map(); // rootId -> { rootItem, subIds: Set, btwIds: Set, members: item[] }
  for (const item of byId.values()) {
    const rid = rootOf.get(item.id) || item.id;
    let g = groups.get(rid);
    if (!g) {
      const rootItem = byId.get(rid) || item;
      g = { rootId: rid, rootItem, subIds: new Set(), btwIds: new Set(), members: [] };
      groups.set(rid, g);
    }
    g.members.push(item);
    const role = roleOf.get(item.id);
    if (role === 'subagent') g.subIds.add(item.id);
    else if (role === 'btw') g.btwIds.add(item.id);
  }

  // Pass A: Filter events per chat group by [fromMs, toMs] and compute per-chat & global aggregates.
  const globalModels = new Map();
  let totalNewInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalSteps = 0;
  let modelSteps = 0;
  let userTurns = 0;
  let toolCallCount = 0;
  let compactionCount = 0;
  let errorCount = 0;
  let undoneSteps = 0;
  let undoneTokens = 0;
  let activeSubagentCount = 0;
  let activeBtwCount = 0;
  let earliestMs = Infinity;
  let latestMs = -Infinity;

  const filteredEvents = []; // { ms, rootId, model, newIn, cache, out, kind } for bucketing
  const chatRows = [];

  for (const g of groups.values()) {
    const cModels = new Map();
    let cNew = 0;
    let cCache = 0;
    let cOut = 0;
    let cSteps = 0;
    let cModelSteps = 0;
    let cUserTurns = 0;
    let cTools = 0;
    let cCompactions = 0;
    let cErrors = 0;
    let cUndoneSteps = 0;
    let cUndoneTokens = 0;
    let cWinFirstMs = Infinity;
    let cWinLastMs = -Infinity;
    let cLatestModel = '';
    let cLatestModelMs = -Infinity;
    const cActiveSubs = new Set();
    const cActiveBtws = new Set();

    for (const member of g.members) {
      const memberRole = roleOf.get(member.id);
      const events = member.digest.events;
      let memberMatched = false;

      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        if (hasTimeFilter) {
          if (!ev.ms) continue;
          if (fromMs !== null && ev.ms < fromMs) continue;
          if (toMs !== null && ev.ms > toMs) continue;
        }
        memberMatched = true;
        cSteps++;
        if (ev.ms > 0) {
          if (ev.ms < cWinFirstMs) cWinFirstMs = ev.ms;
          if (ev.ms > cWinLastMs) cWinLastMs = ev.ms;
          if (ev.ms < earliestMs) earliestMs = ev.ms;
          if (ev.ms > latestMs) latestMs = ev.ms;
        }
        if (ev.kind === 'user') cUserTurns++;
        if (ev.err) cErrors++;
        if (ev.undone) cUndoneSteps++;

        if (ev.kind === 'model' || ev.kind === 'cp') {
          const isCp = ev.kind === 'cp';
          if (isCp) cCompactions++;
          else cModelSteps++;
          cTools += ev.tools;
          cNew += ev.newIn;
          cCache += ev.cache;
          cOut += ev.out;
          const evTok = ev.newIn + ev.cache + ev.out;
          if (ev.undone) cUndoneTokens += evTok;

          const mName = ev.model || (evTok > 0 ? 'unknown' : '');
          if (mName) {
            addModelUsage(cModels, mName, ev.newIn, ev.cache, ev.out, isCp);
            addModelUsage(globalModels, mName, ev.newIn, ev.cache, ev.out, isCp);
            if (!isCp && ev.ms >= cLatestModelMs) {
              cLatestModelMs = ev.ms;
              cLatestModel = mName;
            }
          }
          if (evTok > 0 || isCp) {
            filteredEvents.push({
              ms: ev.ms,
              rootId: g.rootId,
              model: mName,
              newIn: ev.newIn,
              cache: ev.cache,
              out: ev.out,
              isCp,
            });
          }
        }
      }

      if (memberMatched) {
        if (memberRole === 'subagent') cActiveSubs.add(member.id);
        else if (memberRole === 'btw') cActiveBtws.add(member.id);
      }
    }

    if (cSteps === 0) continue;

    totalNewInput += cNew;
    totalCacheRead += cCache;
    totalOutput += cOut;
    totalSteps += cSteps;
    modelSteps += cModelSteps;
    userTurns += cUserTurns;
    toolCallCount += cTools;
    compactionCount += cCompactions;
    errorCount += cErrors;
    undoneSteps += cUndoneSteps;
    undoneTokens += cUndoneTokens;
    activeSubagentCount += cActiveSubs.size;
    activeBtwCount += cActiveBtws.size;

    const cIn = cNew + cCache;
    const rootDigest = g.rootItem.digest;
    const fallbackTitle = rootDigest.isSideQuestion
      ? `Orphan /btw (${g.rootId.slice(0, 8)})`
      : `Chat ${g.rootId.slice(0, 8)}`;

    chatRows.push({
      conversationId: g.rootId,
      title: rootDigest.firstUserPrompt || fallbackTitle,
      promptFull: rootDigest.firstUserPromptFull || rootDigest.firstUserPrompt || '',
      isOrphanBtw: Boolean(rootDigest.isSideQuestion),
      firstTimestamp: rootDigest.firstTimestamp || '',
      lastTimestamp: rootDigest.lastTimestamp || '',
      windowFirstMs: Number.isFinite(cWinFirstMs) ? cWinFirstMs : (rootDigest.firstMs || 0),
      windowLastMs: Number.isFinite(cWinLastMs) ? cWinLastMs : (rootDigest.lastMs || 0),
      windowFirstTimestamp: Number.isFinite(cWinFirstMs) ? new Date(cWinFirstMs).toISOString() : (rootDigest.firstTimestamp || ''),
      windowLastTimestamp: Number.isFinite(cWinLastMs) ? new Date(cWinLastMs).toISOString() : (rootDigest.lastTimestamp || ''),
      totalNewInput: cNew,
      totalCacheRead: cCache,
      totalOutput: cOut,
      totalTokensProcessed: cNew + cCache + cOut,
      overallCacheHitRate: cIn > 0 ? cCache / cIn : null,
      totalSteps: cSteps,
      modelSteps: cModelSteps,
      userTurns: cUserTurns,
      toolCallCount: cTools,
      compactionCount: cCompactions,
      errorCount: cErrors,
      undoneSteps: cUndoneSteps,
      undoneTokens: cUndoneTokens,
      subagentCount: cActiveSubs.size,
      sideQuestionCount: cActiveBtws.size,
      latestModel: cLatestModel || sortModelsByTokens(cModels)[0]?.model || '',
      modelsUsed: sortModelsByTokens(cModels),
    });
  }

  chatRows.sort((a, b) => (b.windowLastMs - a.windowLastMs) || b.totalTokensProcessed - a.totalTokensProcessed);

  // Pass B: Build timezone-aligned time-series buckets.
  let effFromMs = fromMs !== null ? fromMs : (Number.isFinite(earliestMs) ? earliestMs : null);
  let effToMs = toMs !== null
    ? toMs
    : (fromMs !== null
      ? Math.max(Number.isFinite(latestMs) ? latestMs : 0, Date.now())
      : (Number.isFinite(latestMs) ? latestMs : null));
  if (effFromMs !== null && effToMs !== null && effToMs < effFromMs) {
    effToMs = effFromMs;
  }

  let granularity = 'day';
  const buckets = [];
  if (effFromMs !== null && effToMs !== null) {
    const spanMs = Math.max(0, effToMs - effFromMs);
    const spec = chooseBucketSpec(spanMs);
    granularity = spec.granularity;

    const firstStart = floorBucketStart(effFromMs, granularity, tzOffsetMs);
    const lastStart = floorBucketStart(effToMs, granularity, tzOffsetMs);
    const bucketMap = new Map();

    // Fill intermediate empty buckets when total count is reasonable (<= 120 buckets).
    const estimatedCount = Math.floor((lastStart - firstStart) / spec.stepMs) + 1;
    if (estimatedCount > 0 && estimatedCount <= 120) {
      for (let t = firstStart; t <= lastStart; t += spec.stepMs) {
        bucketMap.set(t, {
          startMs: t,
          endMs: t + spec.stepMs,
          cacheRead: 0,
          newInput: 0,
          output: 0,
          totalTokens: 0,
          modelSteps: 0,
          compactions: 0,
          chatsSet: new Set(),
          modelsMap: new Map(),
        });
      }
    }

    for (let i = 0; i < filteredEvents.length; i++) {
      const ev = filteredEvents[i];
      if (!ev.ms) continue;
      const bStart = floorBucketStart(ev.ms, granularity, tzOffsetMs);
      let b = bucketMap.get(bStart);
      if (!b) {
        b = {
          startMs: bStart,
          endMs: bStart + spec.stepMs,
          cacheRead: 0,
          newInput: 0,
          output: 0,
          totalTokens: 0,
          modelSteps: 0,
          compactions: 0,
          chatsSet: new Set(),
          modelsMap: new Map(),
        };
        bucketMap.set(bStart, b);
      }
      b.cacheRead += ev.cache;
      b.newInput += ev.newIn;
      b.output += ev.out;
      b.totalTokens += ev.cache + ev.newIn + ev.out;
      if (ev.isCp) b.compactions++;
      else b.modelSteps++;
      b.chatsSet.add(ev.rootId);
      if (ev.model) {
        addModelUsage(b.modelsMap, ev.model, ev.newIn, ev.cache, ev.out, ev.isCp);
      }
    }

    const sortedStarts = [...bucketMap.keys()].sort((a, b) => a - b);
    for (const st of sortedStarts) {
      const b = bucketMap.get(st);
      buckets.push({
        startMs: b.startMs,
        endMs: b.endMs,
        cacheRead: b.cacheRead,
        newInput: b.newInput,
        output: b.output,
        totalTokens: b.totalTokens,
        modelSteps: b.modelSteps,
        compactions: b.compactions,
        chatCount: b.chatsSet.size,
        byModel: sortModelsByTokens(b.modelsMap),
      });
    }
  }

  const totalInAll = totalNewInput + totalCacheRead;
  return {
    ok: true,
    etag,
    ratesKey,
    unchanged: false,
    updatedAt: new Date().toISOString(),
    range: {
      fromMs,
      toMs,
      effectiveFromMs: effFromMs,
      effectiveToMs: effToMs,
      granularity,
    },
    summary: {
      totalChats: groups.size,
      activeChats: chatRows.length,
      subagentCount: activeSubagentCount,
      sideQuestionCount: activeBtwCount,
      totalNewInput,
      totalCacheRead,
      totalOutput,
      totalTokensProcessed: totalNewInput + totalCacheRead + totalOutput,
      overallCacheHitRate: totalInAll > 0 ? totalCacheRead / totalInAll : null,
      totalSteps,
      modelSteps,
      userTurns,
      toolCallCount,
      compactionCount,
      errorCount,
      undoneSteps,
      undoneTokens,
      firstTimestamp: Number.isFinite(earliestMs) ? new Date(earliestMs).toISOString() : '',
      lastTimestamp: Number.isFinite(latestMs) ? new Date(latestMs).toISOString() : '',
      modelsUsed: sortModelsByTokens(globalModels),
    },
    buckets,
    chats: chatRows,
  };
}

// ---------------------------------------------------------------------------
// Start SidecarApp server when run as entrypoint
// ---------------------------------------------------------------------------

export const REFRESH_COOLDOWN_MS = 15_000;

export function buildRefreshRatesPrompt() {
  const skillPath = resolvePath(__dirname, '..', '..', 'skills', 'chat-inspector-rates', 'SKILL.md');
  return [
    `Read and follow the \`chat-inspector-rates\` skill at \`${skillPath}\` end-to-end.`,
    '',
    'You are already running inside a fresh isolated Flash conversation launched by Chat Inspector\'s "Refresh prices" button — execute Steps 1–4 directly inline without spawning another subagent.',
    '',
    'Task:',
    '- Discover all model families across active & recent Antigravity conversations plus any existing entries in `rates.json`.',
    '- Search official vendor pricing pages only for standard on-demand paid API rates (`<= 200k` context) in USD per 1M tokens (`cache`, `new`, `out`).',
    '- Apply verified rates atomically via `scripts/rates_cli.mjs apply` (never overwrite an existing valid rate on failure).',
    '- Finish with a concise 1–2 sentence status summary (listing details ONLY for models that were missing or unreliable).',
  ].join('\n');
}

function startServer() {
  const app = new SidecarApp();
  console.log(`[chat_inspector] app data dirs: ${resolveAppDataDirs().join(', ')}`);
  console.log(`[chat_inspector] rates path: ${resolveRatesPath()}`);

  let lastRefreshMs = 0;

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

  app.api('/api/all-chats', (data) => {
    const parseMs = (v) => {
      if (v === undefined || v === null || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const fromMs = parseMs(data?.from);
    const toMs = parseMs(data?.to);
    const rawTz = data?.tzOffset;
    const tzOffsetMin = rawTz !== undefined && rawTz !== '' && Number.isFinite(Number(rawTz))
      ? Number(rawTz)
      : 0;
    const clientEtag = typeof data?.etag === 'string' ? data.etag : '';
    return buildAllChatsSnapshot({ fromMs, toMs, tzOffsetMin, clientEtag });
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

  app.api('/api/rates', () => readRatesFile(), 'GET');

  app.api('/api/rates', (data) => {
    const payload = data && typeof data === 'object' && data.rates && typeof data.rates === 'object'
      ? data.rates
      : data;
    return writeRatesFile(payload);
  }, 'POST');

  app.api('/api/rates/refresh', () => {
    if (Date.now() - lastRefreshMs < REFRESH_COOLDOWN_MS) {
      return {
        ok: false,
        reason: 'cooldown',
        error: 'A price refresh was just started. Please wait a few seconds.',
      };
    }
    lastRefreshMs = Date.now();
    try {
      const result = app.startConversation(buildRefreshRatesPrompt(), { model: 'flash' });
      const convId =
        (typeof result?.conversationId === 'string' && result.conversationId) ||
        (typeof result?.conversation_id === 'string' && result.conversation_id) ||
        (typeof result?.response?.conversationId === 'string' && result.response.conversationId) ||
        (typeof result?.response?.conversation_id === 'string' && result.response.conversation_id) ||
        '';
      return { ok: true, conversationId: convId, startedAt: new Date().toISOString() };
    } catch (err) {
      lastRefreshMs = 0;
      return { ok: false, error: err?.message || 'Failed to start refresh conversation' };
    }
  }, 'POST');

  app.run();
}

const isMain = process.argv[1] && resolvePath(process.argv[1]) === resolvePath(fileURLToPath(import.meta.url));
if (isMain) {
  startServer();
}
