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

function createAccumulator() {
  return {
    toolsMap: new Map(),
    modelsMap: new Map(),
    totalNewInput: 0,
    totalCacheRead: 0,
    totalOutput: 0,
    currentContext: 0,
    peakContext: 0,
    latestCacheHitRate: null,
    latestModel: '',
    prevModel: '',
    modelSwitches: 0,
    userTurns: 0,
    modelSteps: 0,
    totalSteps: 0,
    totalToolCalls: 0,
    compactionCount: 0,
    errorCount: 0,
    truncatedCount: 0,
    firstTimestamp: '',
    lastTimestamp: '',
  };
}

function finalizeSummary(acc, undoMeta) {
  const totalInputAll = acc.totalNewInput + acc.totalCacheRead;
  const overallCacheHitRate = totalInputAll > 0 ? acc.totalCacheRead / totalInputAll : null;
  const tools = [...acc.toolsMap.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const modelsUsed = [...acc.modelsMap.values()].sort((a, b) => b.steps - a.steps);
  return {
    summary: {
      currentContext: acc.currentContext,
      peakContext: acc.peakContext,
      latestCacheHitRate: acc.latestCacheHitRate,
      overallCacheHitRate,
      totalNewInput: acc.totalNewInput,
      totalCacheRead: acc.totalCacheRead,
      totalOutput: acc.totalOutput,
      totalTokensProcessed: acc.totalNewInput + acc.totalCacheRead + acc.totalOutput,
      userTurns: acc.userTurns,
      modelSteps: acc.modelSteps,
      totalSteps: acc.totalSteps,
      toolCallCount: acc.totalToolCalls,
      compactionCount: acc.compactionCount,
      errorCount: acc.errorCount,
      truncatedCount: acc.truncatedCount,
      latestModel: acc.latestModel,
      modelSwitches: acc.modelSwitches,
      modelsUsed,
      firstTimestamp: acc.firstTimestamp,
      lastTimestamp: acc.lastTimestamp,
      ...undoMeta,
    },
    tools,
  };
}

/**
 * Parses a full `transcript.jsonl` string into KPIs, chart points, compactions,
 * rewind/undo events, tool aggregates, errors, and normalized step entries.
 */
export function parseTranscript(rawText) {
  const lines = typeof rawText === 'string' && rawText.length > 0
    ? rawText.split(/\r?\n/)
    : [];

  // Pass 1: Parse JSONL lines and detect undo/rewind branches via backward step_index jumps.
  const rawEntries = [];
  const activeStack = [];
  const rewinds = [];
  const rewindBeforeLine = new Set();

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
    const entry = {
      lineIndex: i,
      rawLine: line,
      step,
      stepIndex,
      undone: false,
      rewindId: null,
    };

    if (activeStack.length > 0 && activeStack[activeStack.length - 1].stepIndex >= stepIndex) {
      const popped = [];
      while (activeStack.length > 0 && activeStack[activeStack.length - 1].stepIndex >= stepIndex) {
        popped.push(activeStack.pop());
      }
      popped.reverse();
      const rewindId = rewinds.length + 1;
      let discardedModelSteps = 0;
      let discardedNewInput = 0;
      let discardedCacheRead = 0;
      let discardedOutput = 0;

      for (const p of popped) {
        p.undone = true;
        p.rewindId = rewindId;
        const isPlanner = p.step.type === 'PLANNER_RESPONSE';
        const isPricedCp =
          p.step.type === 'CHECKPOINT' &&
          (hasNum(p.step.input_tokens) || hasNum(p.step.cache_read_tokens) || hasNum(p.step.output_tokens));
        if (isPlanner || isPricedCp) {
          if (isPlanner) discardedModelSteps++;
          discardedNewInput += numOrZero(p.step.input_tokens);
          discardedCacheRead += numOrZero(p.step.cache_read_tokens);
          discardedOutput += numOrZero(p.step.output_tokens);
        }
      }

      rewinds.push({
        rewindId,
        lineIndex: i,
        createdAt: typeof step.created_at === 'string' ? step.created_at : '',
        rewoundToStep: stepIndex,
        discardedFromStep: popped[0].stepIndex,
        discardedToStep: popped[popped.length - 1].stepIndex,
        discardedSteps: popped.length,
        discardedModelSteps,
        discardedNewInput,
        discardedCacheRead,
        discardedOutput,
        discardedTotalTokens: discardedNewInput + discardedCacheRead + discardedOutput,
      });
      rewindBeforeLine.add(i);
    }

    activeStack.push(entry);
    rawEntries.push(entry);
  }

  // Pass 2: Build normalized step records, chart points, compactions, and active vs. all aggregates.
  const steps = [];
  const chart = [];
  const compactions = [];
  const truncatedEvents = [];
  const modelErrors = [];
  const failedTools = [];

  const accActive = createAccumulator();
  const accAll = createAccumulator();

  let activeCalls = [];
  let activePlannerIndex = NaN;
  let genericOffset = 0;
  let lastContextAny = 0;
  const pendingCompactions = [];

  for (const entry of rawEntries) {
    const { lineIndex, rawLine: line, step, stepIndex, undone, rewindId } = entry;

    // Reset branch-local pairing state at rewind boundaries so undone branches don't bleed into active steps.
    if (rewindBeforeLine.has(lineIndex)) {
      activeCalls = [];
      activePlannerIndex = NaN;
      genericOffset = 0;
      pendingCompactions.length = 0;
      lastContextAny = accActive.currentContext;
    }

    const targets = undone ? [accAll] : [accActive, accAll];
    const source = String(step.source || '');
    const type = String(step.type || '');
    const status = String(step.status || '');
    const createdAt = typeof step.created_at === 'string' ? step.created_at : '';
    let model = typeof step.model === 'string' ? step.model : '';
    let modelInferred = false;
    const exitCode = typeof step.exit_code === 'number' && Number.isFinite(step.exit_code)
      ? step.exit_code
      : null;
    const error = typeof step.error === 'string' ? step.error : '';
    const errorCode = step.error_code != null ? String(step.error_code) : '';
    const truncatedFields = Array.isArray(step.truncated_fields)
      ? step.truncated_fields.filter((f) => typeof f === 'string')
      : [];

    for (const acc of targets) {
      acc.totalSteps++;
      if (createdAt) {
        if (!acc.firstTimestamp) acc.firstTimestamp = createdAt;
        acc.lastTimestamp = createdAt;
      }
      if (type === 'USER_INPUT') acc.userTurns++;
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
      const hasTokenData = hasNum(step.input_tokens) || hasNum(step.cache_read_tokens) || hasNum(step.output_tokens);
      if (hasTokenData) {
        inputTokens = numOrZero(step.input_tokens);
        cacheReadTokens = numOrZero(step.cache_read_tokens);
        outputTokens = numOrZero(step.output_tokens);
        const totalIn = inputTokens + cacheReadTokens;
        totalContext = totalIn + outputTokens;
        cacheHitRate = totalIn > 0 ? cacheReadTokens / totalIn : null;
        lastContextAny = totalContext;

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

      const rawCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      activeCalls = rawCalls;
      activePlannerIndex = stepIndex;
      genericOffset = 0;

      for (const acc of targets) {
        acc.modelSteps++;
        if (hasTokenData) {
          acc.totalNewInput += inputTokens;
          acc.totalCacheRead += cacheReadTokens;
          acc.totalOutput += outputTokens;
          acc.currentContext = totalContext;
          if (totalContext > acc.peakContext) acc.peakContext = totalContext;
          if (cacheHitRate !== null) acc.latestCacheHitRate = cacheHitRate;
        }
        if (model) {
          if (acc.prevModel && acc.prevModel !== model) {
            acc.modelSwitches++;
            if (acc === (undone ? accAll : accActive)) modelChanged = true;
          }
          acc.prevModel = model;
          acc.latestModel = model;

          let mEntry = acc.modelsMap.get(model);
          if (!mEntry) {
            mEntry = { model, steps: 0, compactions: 0, newInput: 0, cacheRead: 0, output: 0 };
            acc.modelsMap.set(model, mEntry);
          }
          mEntry.steps++;
          mEntry.newInput += inputTokens || 0;
          mEntry.cacheRead += cacheReadTokens || 0;
          mEntry.output += outputTokens || 0;
        }
      }

      toolCallsSummary = rawCalls.map((tc) => {
        const name = typeof tc?.name === 'string' ? tc.name : 'unknown';
        for (const acc of targets) {
          acc.totalToolCalls++;
          let tEntry = acc.toolsMap.get(name);
          if (!tEntry) {
            tEntry = { name, count: 0, errors: 0, nonZeroExits: 0, lastStepIndex: stepIndex };
            acc.toolsMap.set(name, tEntry);
          }
          tEntry.count++;
          tEntry.lastStepIndex = stepIndex;
        }
        return {
          name,
          summary: describeToolCall(tc),
          args: compactArgs(tc?.args),
        };
      });

      if (hasTokenData) {
        chart.push({
          lineIndex,
          stepIndex,
          undone,
          rewindId,
          createdAt,
          model,
          modelInferred: false,
          isCompaction: false,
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
        for (const acc of targets) {
          let tEntry = acc.toolsMap.get(tName);
          if (!tEntry) {
            tEntry = { name: tName, count: 0, errors: 0, nonZeroExits: 0, lastStepIndex: stepIndex };
            acc.toolsMap.set(tName, tEntry);
          }
          tEntry.errors++;
          if (exitCode !== null && exitCode !== 0) tEntry.nonZeroExits++;
        }
        failedTools.push({
          lineIndex,
          stepIndex,
          undone,
          rewindId,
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
      const hasTokenData = hasNum(step.input_tokens) || hasNum(step.cache_read_tokens) || hasNum(step.output_tokens);
      const refAcc = undone ? accAll : accActive;
      if (!model) {
        const inferred = refAcc.prevModel || refAcc.latestModel || '';
        if (inferred) {
          model = inferred;
          modelInferred = true;
        }
      }

      if (hasTokenData) {
        inputTokens = numOrZero(step.input_tokens);
        cacheReadTokens = numOrZero(step.cache_read_tokens);
        outputTokens = numOrZero(step.output_tokens);
        const totalIn = inputTokens + cacheReadTokens;
        totalContext = totalIn + outputTokens;
        cacheHitRate = totalIn > 0 ? cacheReadTokens / totalIn : null;

        for (const acc of targets) {
          acc.totalNewInput += inputTokens;
          acc.totalCacheRead += cacheReadTokens;
          acc.totalOutput += outputTokens;
          acc.currentContext = totalContext;
          if (totalContext > acc.peakContext) acc.peakContext = totalContext;
          if (cacheHitRate !== null) acc.latestCacheHitRate = cacheHitRate;

          if (model) {
            let mEntry = acc.modelsMap.get(model);
            if (!mEntry) {
              mEntry = { model, steps: 0, compactions: 0, newInput: 0, cacheRead: 0, output: 0 };
              acc.modelsMap.set(model, mEntry);
            }
            mEntry.steps++;
            mEntry.compactions = (mEntry.compactions || 0) + 1;
            mEntry.newInput += inputTokens;
            mEntry.cacheRead += cacheReadTokens;
            mEntry.output += outputTokens;
          }
        }

        chart.push({
          lineIndex,
          stepIndex,
          undone,
          rewindId,
          createdAt,
          model,
          modelInferred,
          isCompaction: true,
          inputTokens,
          cacheReadTokens,
          outputTokens,
          totalContext,
          cacheHitRate,
          toolCount: 0,
          modelChanged: false,
        });
      }

      const { text: summaryText, truncated: summaryTruncated } = clipText(step.content || '', MAX_CONTENT_CHARS);
      const cp = {
        lineIndex,
        stepIndex,
        undone,
        rewindId,
        createdAt,
        model,
        modelInferred,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        totalContext,
        cacheHitRate,
        beforeContext: lastContextAny || (hasTokenData ? inputTokens + cacheReadTokens : 0),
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
      for (const acc of targets) acc.compactionCount++;
    } else if (type === 'ERROR_MESSAGE') {
      modelErrors.push({
        lineIndex,
        stepIndex,
        undone,
        rewindId,
        createdAt,
        errorCode,
        error: error || oneLine(step.content || 'Model error', 240),
      });
    }

    if (hasError) {
      for (const acc of targets) acc.errorCount++;
    }

    if (truncatedFields.length > 0) {
      truncatedEvents.push({
        lineIndex,
        stepIndex,
        undone,
        rewindId,
        createdAt,
        type,
        toolName: pairedToolName,
        fields: truncatedFields,
      });
      for (const acc of targets) acc.truncatedCount++;
    }

    const { text: contentText, truncated: contentTruncated } = clipText(step.content || '', MAX_CONTENT_CHARS);
    const { text: thinkingText, truncated: thinkingTruncated } = clipText(step.thinking || '', MAX_THINKING_CHARS);
    const { text: rawJsonText, truncated: rawTruncated } = clipText(line, MAX_RAW_CHARS);

    steps.push({
      lineIndex,
      stepIndex,
      undone,
      rewindId,
      source,
      type,
      status,
      createdAt,
      model,
      modelInferred,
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

  let undoneSteps = 0;
  let undoneNewInput = 0;
  let undoneCacheRead = 0;
  let undoneOutput = 0;
  for (const rw of rewinds) {
    undoneSteps += rw.discardedSteps;
    undoneNewInput += rw.discardedNewInput;
    undoneCacheRead += rw.discardedCacheRead;
    undoneOutput += rw.discardedOutput;
  }
  const undoMeta = {
    rewindCount: rewinds.length,
    undoneSteps,
    undoneNewInput,
    undoneCacheRead,
    undoneOutput,
    undoneTotalTokens: undoneNewInput + undoneCacheRead + undoneOutput,
  };

  const activeFinal = finalizeSummary(accActive, undoMeta);
  const allFinal = finalizeSummary(accAll, undoMeta);

  return {
    summary: activeFinal.summary,
    summaryAll: allFinal.summary,
    chart,
    compactions,
    rewinds,
    truncatedEvents,
    modelErrors,
    tools: activeFinal.tools,
    toolsAll: allFinal.tools,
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
export function summarizeSubagent(descriptor, parsed, meta = {}) {
  const convId = typeof descriptor?.conversationId === 'string' ? descriptor.conversationId : '';
  const desc = descriptor?.subagentDescriptor && typeof descriptor.subagentDescriptor === 'object'
    ? descriptor.subagentDescriptor
    : {};
  const rawState = typeof descriptor?.state === 'string' ? descriptor.state : '';
  const state = rawState.replace(/^SUBAGENT_STATE_/i, '').toLowerCase() || 'unknown';
  const s = parsed?.summary || null;
  const sAll = parsed?.summaryAll || s;

  return {
    conversationId: convId,
    typeName: typeof desc.typeName === 'string' ? desc.typeName : 'subagent',
    role: typeof desc.role === 'string' ? desc.role : '',
    state,
    spawnStepIndex: Number.isInteger(descriptor?.spawnStepIndex) ? descriptor.spawnStepIndex : null,
    depth: Number.isInteger(meta.depth) && meta.depth >= 1 ? meta.depth : 1,
    parentConversationId: typeof meta.parentConversationId === 'string' ? meta.parentConversationId : null,
    parentLabel: typeof meta.parentLabel === 'string' ? meta.parentLabel : '',
    childCount: Number.isInteger(meta.childCount) && meta.childCount >= 0 ? meta.childCount : 0,
    hasTranscript: Boolean(s),
    model: s?.latestModel || '',
    modelsUsed: s?.modelsUsed || [],
    modelsUsedAll: sAll?.modelsUsed || [],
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
    totalNewInputAll: sAll?.totalNewInput || 0,
    totalCacheReadAll: sAll?.totalCacheRead || 0,
    totalOutputAll: sAll?.totalOutput || 0,
    totalStepsAll: sAll?.totalSteps || 0,
    toolCallCountAll: sAll?.toolCallCount || 0,
    compactionCountAll: sAll?.compactionCount || 0,
    errorCountAll: sAll?.errorCount || 0,
    undoneSteps: s?.undoneSteps || 0,
    lastTimestamp: s?.lastTimestamp || '',
  };
}

function cleanUserRequestText(raw) {
  let s = String(raw || '').trim();
  const reqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) {
    s = reqMatch[1].trim();
  } else {
    s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
  }
  return s;
}

/**
 * Summarizes a `/btw` side-question trajectory (`CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION`)
 * parsed from its standalone `brain/<id>/.system_generated/logs/transcript.jsonl`.
 */
export function summarizeSideQuestion(convId, parsed) {
  const s = parsed?.summary || null;
  const sAll = parsed?.summaryAll || s;
  const activeSteps = (parsed?.steps || []).filter((st) => !st.undone);
  const firstStep = activeSteps[0] || parsed?.steps?.[0] || null;
  const firstUser = activeSteps.find((st) => st.type === 'USER_INPUT') || firstStep;

  // Find the latest substantive model reply (falling back to the last planner step).
  let finalReplyStep = null;
  for (let i = activeSteps.length - 1; i >= 0; i--) {
    const st = activeSteps[i];
    if (st.type === 'PLANNER_RESPONSE' && (st.content || '').trim()) {
      finalReplyStep = st;
      break;
    }
  }
  if (!finalReplyStep) {
    for (let i = activeSteps.length - 1; i >= 0; i--) {
      if (activeSteps[i].type === 'PLANNER_RESPONSE') {
        finalReplyStep = activeSteps[i];
        break;
      }
    }
  }

  const question = cleanUserRequestText(firstUser?.content || '');
  const answer = finalReplyStep?.content || '';
  const isRunning = activeSteps.some((st) => st.status === 'RUNNING');
  const forkStepIndex = Number.isInteger(firstStep?.stepIndex) ? firstStep.stepIndex : 0;

  return {
    conversationId: convId,
    forkStepIndex,
    createdAt: firstStep?.createdAt || s?.firstTimestamp || '',
    lastTimestamp: s?.lastTimestamp || firstStep?.createdAt || '',
    status: isRunning ? 'running' : 'done',
    question,
    questionPreview: oneLine(question || 'Side question (/btw)', 140),
    answer,
    answerPreview: oneLine(answer || (isRunning ? 'Answering…' : finalReplyStep?.preview || ''), 180),
    answerTruncated: Boolean(finalReplyStep?.contentTruncated || (finalReplyStep?.truncatedFields || []).length > 0),
    answerStepIndex: finalReplyStep?.stepIndex ?? null,
    answerLineIndex: finalReplyStep?.lineIndex ?? null,
    model: s?.latestModel || '',
    modelsUsed: s?.modelsUsed || [],
    modelsUsedAll: sAll?.modelsUsed || [],
    totalNewInput: s?.totalNewInput || 0,
    totalCacheRead: s?.totalCacheRead || 0,
    totalOutput: s?.totalOutput || 0,
    totalTokensProcessed: s?.totalTokensProcessed || 0,
    overallCacheHitRate: s ? s.overallCacheHitRate : null,
    userTurns: s?.userTurns || 0,
    modelSteps: s?.modelSteps || 0,
    totalSteps: s?.totalSteps || 0,
    toolCallCount: s?.toolCallCount || 0,
    compactionCount: s?.compactionCount || 0,
    errorCount: s?.errorCount || 0,
    totalNewInputAll: sAll?.totalNewInput || 0,
    totalCacheReadAll: sAll?.totalCacheRead || 0,
    totalOutputAll: sAll?.totalOutput || 0,
    totalStepsAll: sAll?.totalSteps || 0,
    toolCallCountAll: sAll?.toolCallCount || 0,
    compactionCountAll: sAll?.compactionCount || 0,
    errorCountAll: sAll?.errorCount || 0,
    steps: activeSteps,
  };
}

/**
 * Extracts a compact, low-memory digest of a `transcript.jsonl` file for
 * cross-chat global aggregation, exact step-level time filtering, and `/btw`
 * parent matching. Keeps rewind/undone detection and CHECKPOINT model
 * attribution identical to `parseTranscript`.
 */
export function extractTranscriptDigest(rawText) {
  const lines = typeof rawText === 'string' && rawText.length > 0
    ? rawText.split(/\r?\n/)
    : [];

  // Pass 1: Parse JSONL lines and detect undo/rewind branches via backward step_index jumps.
  const rawEntries = [];
  const activeStack = [];
  const rewindBeforeLine = new Set();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;

    const stepIndex = Number.isInteger(step.step_index) ? step.step_index : i;
    const entry = { lineIndex: i, step, stepIndex, undone: false };

    if (activeStack.length > 0 && activeStack[activeStack.length - 1].stepIndex >= stepIndex) {
      while (activeStack.length > 0 && activeStack[activeStack.length - 1].stepIndex >= stepIndex) {
        activeStack.pop().undone = true;
      }
      rewindBeforeLine.add(i);
    }

    activeStack.push(entry);
    rawEntries.push(entry);
  }

  // Pass 2: Build compact per-step events and chat header metadata.
  const events = [];
  let firstStepIndex = 0;
  let firstType = '';
  let firstUserPrompt = '';
  let firstUserPromptFull = '';
  let firstTimestamp = '';
  let lastTimestamp = '';
  let firstMs = 0;
  let lastMs = 0;
  let firstModelCtx = null;
  let prevModelActive = '';
  let prevModelAll = '';

  for (let idx = 0; idx < rawEntries.length; idx++) {
    const { step, stepIndex, undone } = rawEntries[idx];
    const type = String(step.type || '');
    const status = String(step.status || '');
    const createdAt = typeof step.created_at === 'string' ? step.created_at : '';
    const parsedMs = createdAt ? Date.parse(createdAt) : NaN;
    const ms = Number.isFinite(parsedMs) ? parsedMs : 0;

    if (idx === 0) {
      firstStepIndex = stepIndex;
      firstType = type;
    }
    if (createdAt) {
      if (!firstTimestamp) firstTimestamp = createdAt;
      lastTimestamp = createdAt;
    }
    if (ms > 0) {
      if (!firstMs || ms < firstMs) firstMs = ms;
      if (ms > lastMs) lastMs = ms;
    }

    if (type === 'USER_INPUT' && !firstUserPrompt && typeof step.content === 'string') {
      const cleaned = cleanUserRequestText(step.content);
      if (cleaned) {
        firstUserPrompt = oneLine(cleaned, 110);
        firstUserPromptFull = cleaned.length > 600 ? `${cleaned.slice(0, 600).trimEnd()}…` : cleaned;
      }
    }

    const exitCode = typeof step.exit_code === 'number' && Number.isFinite(step.exit_code)
      ? step.exit_code
      : null;
    const hasError = Boolean(typeof step.error === 'string' && step.error)
      || status === 'ERROR'
      || type === 'ERROR_MESSAGE'
      || (exitCode !== null && exitCode !== 0);

    let model = typeof step.model === 'string' ? step.model : '';
    let inferred = false;
    let cache = 0;
    let newIn = 0;
    let out = 0;
    let ctx = null;
    let tools = 0;
    let kind = 'other';

    if (type === 'PLANNER_RESPONSE') {
      kind = 'model';
      const hasTokenData = hasNum(step.input_tokens) || hasNum(step.cache_read_tokens) || hasNum(step.output_tokens);
      if (hasTokenData) {
        newIn = numOrZero(step.input_tokens);
        cache = numOrZero(step.cache_read_tokens);
        out = numOrZero(step.output_tokens);
        ctx = newIn + cache + out;
        if (firstModelCtx === null) firstModelCtx = newIn + cache;
      }
      if (model) {
        prevModelAll = model;
        if (!undone) prevModelActive = model;
      }
      if (Array.isArray(step.tool_calls)) {
        tools = step.tool_calls.length;
      }
    } else if (type === 'CHECKPOINT') {
      kind = 'cp';
      const hasTokenData = hasNum(step.input_tokens) || hasNum(step.cache_read_tokens) || hasNum(step.output_tokens);
      if (!model) {
        const refModel = undone ? prevModelAll : prevModelActive;
        if (refModel) {
          model = refModel;
          inferred = true;
        }
      } else {
        prevModelAll = model;
        if (!undone) prevModelActive = model;
      }
      if (hasTokenData) {
        newIn = numOrZero(step.input_tokens);
        cache = numOrZero(step.cache_read_tokens);
        out = numOrZero(step.output_tokens);
        ctx = newIn + cache + out;
      }
    } else if (type === 'USER_INPUT') {
      kind = 'user';
    } else if (type === 'GENERIC') {
      kind = 'tool';
    }

    events.push({
      si: stepIndex,
      ms,
      kind,
      model,
      inferred,
      cache,
      newIn,
      out,
      ctx,
      tools,
      err: hasError,
      undone,
    });
  }

  return {
    firstStepIndex,
    firstType,
    isSideQuestion: firstStepIndex > 0 && firstType === 'USER_INPUT',
    firstUserPrompt,
    firstUserPromptFull,
    firstTimestamp,
    lastTimestamp,
    firstMs,
    lastMs,
    firstModelCtx,
    events,
  };
}
