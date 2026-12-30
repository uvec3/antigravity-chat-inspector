/**
 * Pure transcript and subagent parser for Chat Inspector.
 *
 * Parses Antigravity's `.system_generated/logs/transcript.jsonl` and
 * `.system_generated/subagents/*.json` into structured telemetry for the UI.
 */

const MAX_CONTENT_CHARS = 8000;
const MAX_THINKING_CHARS = 4000;
const MAX_RAW_CHARS = 12000;

function clipText(str, maxChars) {
  if (typeof str !== 'string') return { text: '', truncated: false };
  if (str.length <= maxChars) return { text: str, truncated: false };
  return { text: str.slice(0, maxChars), truncated: true };
}

function unquoteArg(val) {
  if (typeof val !== 'string') return val == null ? '' : String(val);
  const s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function oneLine(str, maxLen = 120) {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
}

function baseName(p) {
  const parts = String(p || '').split(/[/\\]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(p || '');
}

export function describeToolCall(tc) {
  const name = typeof tc?.name === 'string' ? tc.name : '';
  if (!name) return '';
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  const summary = unquoteArg(args.toolSummary) || unquoteArg(args.toolAction);
  if (summary) return oneLine(summary, 96);
  const filePath = unquoteArg(args.Path || args.AbsolutePath || args.TargetFile);
  if (filePath) return `${name} ${baseName(filePath)}`;
  if (args.Query) return oneLine(`${name}: ${unquoteArg(args.Query)}`, 96);
  if (args.query) return oneLine(`${name}: ${unquoteArg(args.query)}`, 96);
  if (args.CommandLine) return oneLine(unquoteArg(args.CommandLine), 96);
  if (args.Role || args.TypeName) {
    return oneLine(`${unquoteArg(args.TypeName)} (${unquoteArg(args.Role)})`, 96);
  }
  return name;
}

function compactArgs(args) {
  if (!args || typeof args !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    const u = unquoteArg(v);
    out[k] = u.length > 260 ? `${u.slice(0, 260)}…` : u;
  }
  return out;
}

function numOrZero(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function hasNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * Parses a full `transcript.jsonl` string into KPIs, chart points, compactions,
 * tool aggregates, errors, and normalized step entries.
 */
export function parseTranscript(rawText) {
  const lines = typeof rawText === 'string' && rawText.length > 0
    ? rawText.split(/\r?\n/)
    : [];

  const steps = [];
  const chart = [];
  const compactions = [];
  const truncatedEvents = [];
  const modelErrors = [];
  const failedTools = [];
  const toolsMap = new Map(); // name -> { name, count, errors, nonZeroExits, lastStepIndex }
  const modelsMap = new Map(); // model -> { model, steps, newInput, cacheRead, output }

  let totalNewInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let currentContext = 0;
  let peakContext = 0;
  let latestCacheHitRate = null;
  let latestModel = '';
  let prevModel = '';
  let modelSwitches = 0;
  let userTurns = 0;
  let modelSteps = 0;
  let totalToolCalls = 0;
  let errorCount = 0;
  let firstTimestamp = '';
  let lastTimestamp = '';

  // For pairing PLANNER_RESPONSE.tool_calls with subsequent GENERIC results.
  let activeCalls = [];
  let activePlannerIndex = NaN;
  let genericOffset = 0;

  // Pending checkpoints awaiting the next PLANNER_RESPONSE to measure afterContext.
  const pendingCompactions = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    let step;
    try {
      step = JSON.parse(line);
    } catch {
      // Tolerate a partially written final line during active logging.
      continue;
    }
    if (!step || typeof step !== 'object') continue;

    const stepIndex = Number.isInteger(step.step_index) ? step.step_index : i;
    const source = String(step.source || '');
    const type = String(step.type || '');
    const status = String(step.status || '');
    const createdAt = typeof step.created_at === 'string' ? step.created_at : '';
    const model = typeof step.model === 'string' ? step.model : '';
    const exitCode = typeof step.exit_code === 'number' && Number.isFinite(step.exit_code)
      ? step.exit_code
      : null;
    const error = typeof step.error === 'string' ? step.error : '';
    const errorCode = step.error_code != null ? String(step.error_code) : '';
    const truncatedFields = Array.isArray(step.truncated_fields)
      ? step.truncated_fields.filter((f) => typeof f === 'string')
      : [];

    if (createdAt) {
      if (!firstTimestamp) firstTimestamp = createdAt;
      lastTimestamp = createdAt;
    }

    if (type === 'USER_INPUT') {
      userTurns++;
    }

    let inputTokens = null;
    let cacheReadTokens = null;
    let outputTokens = null;
    let totalContext = null;
    let cacheHitRate = null;
    let modelChanged = false;
    let toolCallsSummary = [];
    let pairedToolName = '';
    let pairedToolSummary = '';
    let hasError = Boolean(error) || status === 'ERROR' || type === 'ERROR_MESSAGE' || (exitCode !== null && exitCode !== 0);

    if (type === 'PLANNER_RESPONSE') {
      modelSteps++;
      const hasTokenData = hasNum(step.input_tokens) || hasNum(step.cache_read_tokens) || hasNum(step.output_tokens);
      if (hasTokenData) {
        inputTokens = numOrZero(step.input_tokens);
        cacheReadTokens = numOrZero(step.cache_read_tokens);
        outputTokens = numOrZero(step.output_tokens);
        const totalIn = inputTokens + cacheReadTokens;
        totalContext = totalIn + outputTokens;
        cacheHitRate = totalIn > 0 ? cacheReadTokens / totalIn : null;

        totalNewInput += inputTokens;
        totalCacheRead += cacheReadTokens;
        totalOutput += outputTokens;
        currentContext = totalContext;
        if (totalContext > peakContext) peakContext = totalContext;
        if (cacheHitRate !== null) latestCacheHitRate = cacheHitRate;

        // Resolve any checkpoints waiting to measure post-compaction context.
        while (pendingCompactions.length > 0) {
          const cp = pendingCompactions.shift();
          cp.afterContext = totalIn;
          cp.afterStepIndex = stepIndex;
          if (cp.beforeContext > 0) {
            cp.savedTokens = cp.beforeContext - totalIn;
            cp.savedPct = cp.savedTokens / cp.beforeContext;
          }
        }
      }

      if (model) {
        if (prevModel && prevModel !== model) {
          modelSwitches++;
          modelChanged = true;
        }
        prevModel = model;
        latestModel = model;

        let mEntry = modelsMap.get(model);
        if (!mEntry) {
          mEntry = { model, steps: 0, newInput: 0, cacheRead: 0, output: 0 };
          modelsMap.set(model, mEntry);
        }
        mEntry.steps++;
        mEntry.newInput += inputTokens || 0;
        mEntry.cacheRead += cacheReadTokens || 0;
        mEntry.output += outputTokens || 0;
      }

      const rawCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      activeCalls = rawCalls;
      activePlannerIndex = stepIndex;
      genericOffset = 0;

      toolCallsSummary = rawCalls.map((tc) => {
        const name = typeof tc?.name === 'string' ? tc.name : 'unknown';
        totalToolCalls++;
        let tEntry = toolsMap.get(name);
        if (!tEntry) {
          tEntry = { name, count: 0, errors: 0, nonZeroExits: 0, lastStepIndex: stepIndex };
          toolsMap.set(name, tEntry);
        }
        tEntry.count++;
        tEntry.lastStepIndex = stepIndex;
        return {
          name,
          summary: describeToolCall(tc),
          args: compactArgs(tc?.args),
        };
      });

      if (hasTokenData) {
        chart.push({
          stepIndex,
          createdAt,
          model,
          inputTokens,
          cacheReadTokens,
          outputTokens,
          totalContext,
          cacheHitRate,
          toolCount: rawCalls.length,
          modelChanged,
        });
      }
    } else if (type === 'GENERIC') {
      const byIndex = Number.isInteger(stepIndex) && Number.isInteger(activePlannerIndex);
      const offset = byIndex ? stepIndex - activePlannerIndex - 1 : genericOffset;
      const paired = (offset >= 0 && offset < activeCalls.length) ? activeCalls[offset] : activeCalls[genericOffset];
      genericOffset++;

      if (paired && typeof paired.name === 'string') {
        pairedToolName = paired.name;
        pairedToolSummary = describeToolCall(paired);
      }

      if (hasError) {
        const tName = pairedToolName || 'tool';
        let tEntry = toolsMap.get(tName);
        if (!tEntry) {
          tEntry = { name: tName, count: 0, errors: 0, nonZeroExits: 0, lastStepIndex: stepIndex };
          toolsMap.set(tName, tEntry);
        }
        tEntry.errors++;
        if (exitCode !== null && exitCode !== 0) tEntry.nonZeroExits++;
        failedTools.push({
          stepIndex,
          createdAt,
          name: tName,
          summary: pairedToolSummary || tName,
          status,
          exitCode,
          error: error || (exitCode !== null ? `Exited with code ${exitCode}` : 'Tool error'),
          preview: oneLine(typeof step.content === 'string' ? step.content : '', 220),
        });
      }
    } else if (type === 'CHECKPOINT') {
      const { text: summaryText, truncated: summaryTruncated } = clipText(step.content || '', MAX_CONTENT_CHARS);
      const cp = {
        stepIndex,
        createdAt,
        beforeContext: currentContext,
        afterContext: null,
        afterStepIndex: null,
        savedTokens: null,
        savedPct: null,
        summary: summaryText,
        summaryTruncated,
        preview: oneLine(step.content || 'Compaction checkpoint', 160),
      };
      compactions.push(cp);
      pendingCompactions.push(cp);
    } else if (type === 'ERROR_MESSAGE') {
      modelErrors.push({
        stepIndex,
        createdAt,
        errorCode,
        error: error || oneLine(step.content || 'Model error', 240),
      });
    }

    if (hasError) {
      errorCount++;
    }

    if (truncatedFields.length > 0) {
      truncatedEvents.push({
        stepIndex,
        createdAt,
        type,
        toolName: pairedToolName,
        fields: truncatedFields,
      });
    }

    const { text: contentText, truncated: contentTruncated } = clipText(step.content || '', MAX_CONTENT_CHARS);
    const { text: thinkingText, truncated: thinkingTruncated } = clipText(step.thinking || '', MAX_THINKING_CHARS);
    const { text: rawJsonText, truncated: rawTruncated } = clipText(line, MAX_RAW_CHARS);

    steps.push({
      stepIndex,
      source,
      type,
      status,
      createdAt,
      model,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      totalContext,
      cacheHitRate,
      modelChanged,
      exitCode,
      error,
      errorCode,
      truncatedFields,
      toolCalls: toolCallsSummary,
      pairedToolName,
      pairedToolSummary,
      thinking: thinkingText,
      thinkingTruncated,
      content: contentText,
      contentTruncated,
      preview: buildStepPreview(type, step, toolCallsSummary, pairedToolName, pairedToolSummary),
      hasError,
      rawJson: rawJsonText,
      rawTruncated,
    });
  }

  const totalInputAll = totalNewInput + totalCacheRead;
  const overallCacheHitRate = totalInputAll > 0 ? totalCacheRead / totalInputAll : null;

  const tools = [...toolsMap.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const modelsUsed = [...modelsMap.values()].sort((a, b) => b.steps - a.steps);

  return {
    summary: {
      currentContext,
      peakContext,
      latestCacheHitRate,
      overallCacheHitRate,
      totalNewInput,
      totalCacheRead,
      totalOutput,
      totalTokensProcessed: totalNewInput + totalCacheRead + totalOutput,
      userTurns,
      modelSteps,
      totalSteps: steps.length,
      toolCallCount: totalToolCalls,
      compactionCount: compactions.length,
      errorCount,
      truncatedCount: truncatedEvents.length,
      latestModel,
      modelSwitches,
      modelsUsed,
      firstTimestamp,
      lastTimestamp,
    },
    chart,
    compactions,
    truncatedEvents,
    modelErrors,
    tools,
    failedTools,
    steps,
  };
}

function buildStepPreview(type, step, toolCallsSummary, pairedToolName, pairedToolSummary) {
  if (type === 'PLANNER_RESPONSE') {
    if (toolCallsSummary.length > 0) {
      const labels = toolCallsSummary.slice(0, 3).map((tc) => tc.summary || tc.name);
      const more = toolCallsSummary.length > 3 ? ` +${toolCallsSummary.length - 3} more` : '';
      return `Calls: ${labels.join(' · ')}${more}`;
    }
    return oneLine(step.content || step.thinking || 'Model response', 140);
  }
  if (type === 'GENERIC') {
    const label = pairedToolSummary || pairedToolName || 'Tool result';
    if (typeof step.exit_code === 'number' && step.exit_code !== 0) {
      return `${label} (exit ${step.exit_code})`;
    }
    if (step.error) return `${label}: ${oneLine(step.error, 100)}`;
    return label;
  }
  if (type === 'CHECKPOINT') {
    return oneLine(step.content || 'Compaction checkpoint', 140);
  }
  if (type === 'SYSTEM_MESSAGE') {
    const cleaned = String(step.content || '')
      .replace(/^The following is a <SYSTEM_MESSAGE>[\s\S]*?<SYSTEM_MESSAGE>\s*/i, '')
      .replace(/<\/?SYSTEM_MESSAGE>/gi, '');
    return oneLine(cleaned || 'System message', 140);
  }
  if (type === 'ERROR_MESSAGE') {
    return oneLine(step.error || step.content || 'Model error', 140);
  }
  return oneLine(step.content || type, 140);
}

/**
 * Summarizes a subagent descriptor combined with its parsed transcript (if present).
 */
export function summarizeSubagent(descriptor, parsed) {
  const convId = typeof descriptor?.conversationId === 'string' ? descriptor.conversationId : '';
  const desc = descriptor?.subagentDescriptor && typeof descriptor.subagentDescriptor === 'object'
    ? descriptor.subagentDescriptor
    : {};
  const rawState = typeof descriptor?.state === 'string' ? descriptor.state : '';
  const state = rawState.replace(/^SUBAGENT_STATE_/i, '').toLowerCase() || 'unknown';
  const s = parsed?.summary || null;

  return {
    conversationId: convId,
    typeName: typeof desc.typeName === 'string' ? desc.typeName : 'subagent',
    role: typeof desc.role === 'string' ? desc.role : '',
    state,
    spawnStepIndex: Number.isInteger(descriptor?.spawnStepIndex) ? descriptor.spawnStepIndex : null,
    hasTranscript: Boolean(s),
    model: s?.latestModel || '',
    modelsUsed: s?.modelsUsed || [],
    currentContext: s?.currentContext || 0,
    peakContext: s?.peakContext || 0,
    totalNewInput: s?.totalNewInput || 0,
    totalCacheRead: s?.totalCacheRead || 0,
    totalOutput: s?.totalOutput || 0,
    overallCacheHitRate: s ? s.overallCacheHitRate : null,
    modelSteps: s?.modelSteps || 0,
    totalSteps: s?.totalSteps || 0,
    toolCallCount: s?.toolCallCount || 0,
    compactionCount: s?.compactionCount || 0,
    errorCount: s?.errorCount || 0,
    lastTimestamp: s?.lastTimestamp || '',
  };
}
