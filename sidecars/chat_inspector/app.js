(() => {
  const POLL_MS = 1500;
  const HIDDEN_POLL_MS = 15000;
  const ALL_CHATS_POLL_MS = 10000;
  const STEP_PAGE_SIZE = 150;
  const ALL_CHATS_PAGE_SIZE = 50;

  const $ = (id) => document.getElementById(id);

  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    location.search;
  const params = new URLSearchParams(rawSearch);

  const ALL_PREFS_STORAGE_KEY = 'chatInspector.allChatsPrefs.v1';
  function loadAllChatsPrefs() {
    try {
      const raw = localStorage.getItem(ALL_PREFS_STORAGE_KEY);
      if (!raw) return {};
      const p = JSON.parse(raw);
      return p && typeof p === 'object' ? p : {};
    } catch {
      return {};
    }
  }
  const savedAllPrefs = loadAllChatsPrefs();

  const state = {
    convId: '',
    lastHostConvId: '',
    overrideConvId: '',
    overrideConvTitle: '',
    etag: '',
    data: null,
    inspectReqSeq: 0,
    activeTab: 'overview',
    filter: 'all',
    search: '',
    newestFirst: true,
    stepLimit: STEP_PAGE_SIZE,
    expandedSteps: new Set(),
    rawOpenSteps: new Set(),
    fullSteps: new Map(), // key (number uid or 'btw:<id>') -> { status: 'loading'|'loaded'|'error', data, error }
    openCompactions: new Set(),
    openThinking: new Set(),
    openBtwThreads: new Set(),
    viewModes: new Map(), // key -> 'md' | 'plain'
    expandedHeights: new Set(), // key
    breakdownScope: 'main', // 'main' | 'combined'
    modelsOpen: null, // null = auto (open if >= 1 model), or boolean
    selectedModels: new Set(), // empty = all models
    showUndone: false,
    ratesOpen: false,
    allRatesOpen: false,
    usdRates: null, // persisted in sidecar data dir (rates.json) with localStorage fallback
    ratesStatKey: '',
    ratesVersion: 0,
    ratesPath: '',
    ratesSyncStatus: 'loading', // 'loading' | 'saved' | 'saving' | 'synced' | 'empty' | 'error'
    ratesSaveTimer: null,
    ratesSaveSeq: 0,
    ratesLoadedFromDisk: false,
    ratesRefreshStatus: 'idle', // 'idle' | 'starting' | 'running' | 'updated' | 'error'
    ratesRefreshConvId: '',
    ratesRefreshError: '',
    ratesRefreshBaselineKey: '',
    chartAxis: 'steps', // 'steps' | 'time'
    chartPreset: 'all', // 'all' | 'last100' | 'last50' | 'sinceCompact' | 'custom'
    chartView: { start: 0, end: 1 },
    chartSeries: { cache: true, new: true, out: true, cp: true },
    chartDirty: false,
    // All Chats global stats state
    allChatsData: null,
    allChatsEtag: '',
    allChatsInFlight: false,
    allChatsReqSeq: 0,
    allChatsLastFetchMs: 0,
    allChatsError: '',
    allChartDirty: false,
    allRangePreset: ['5h', '24h', '7d', '30d', 'all', 'custom'].includes(savedAllPrefs.rangePreset)
      ? savedAllPrefs.rangePreset
      : 'all',
    allCustomFrom: typeof savedAllPrefs.customFrom === 'string' ? savedAllPrefs.customFrom : '',
    allCustomTo: typeof savedAllPrefs.customTo === 'string' ? savedAllPrefs.customTo : '',
    allSelectedModels: new Set(),
    allModelsOpen: null,
    allChartMetric: savedAllPrefs.chartMetric === 'usd' ? 'usd' : 'tokens',
    allSort: ['recent', 'tokens', 'usd', 'steps'].includes(savedAllPrefs.sort) ? savedAllPrefs.sort : 'recent',
    allSearch: '',
    allChatLimit: ALL_CHATS_PAGE_SIZE,
    allExpandedChats: new Set(),
    pollTimer: null,
    inFlight: false,
  };

  let chartCtx = null;

  const activeHostConvId = () => window.sidecar?.conversationId || params.get('conversationId') || '';
  const currentConvId = () => state.overrideConvId || activeHostConvId();

  function saveAllChatsPrefs() {
    try {
      localStorage.setItem(ALL_PREFS_STORAGE_KEY, JSON.stringify({
        rangePreset: state.allRangePreset,
        customFrom: state.allCustomFrom,
        customTo: state.allCustomTo,
        chartMetric: state.allChartMetric,
        sort: state.allSort,
      }));
    } catch {
      // Ignore storage errors in sandboxed contexts.
    }
  }

  // ---------- Host theme synchronization ----------
  function syncScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f8f9fb)';
    document.documentElement.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    const nums = (color.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = color.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const scheme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== scheme) {
      document.documentElement.dataset.theme = scheme;
    }
  }
  syncScheme();
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // ---------- Formatters ----------
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));

  function fmtTok(n) {
    if (n == null || !Number.isFinite(n)) return '—';
    const abs = Math.abs(n);
    const sign = n < 0 ? '-' : '';
    if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
    if (abs >= 100_000) return `${sign}${(abs / 1_000).toFixed(0)}k`;
    if (abs >= 10_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
    if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(2)}k`;
    return `${sign}${Math.round(abs)}`;
  }

  function fmtExact(n) {
    if (n == null || !Number.isFinite(n)) return '—';
    return Math.round(n).toLocaleString();
  }

  function fmtPct(ratio) {
    if (ratio == null || !Number.isFinite(ratio)) return '—';
    return `${Math.round(ratio * 100)}%`;
  }

  function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function fmtDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  function fmtTickTime(ms, multiDay, showSeconds) {
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    if (multiDay) {
      return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    }
    return d.toLocaleTimeString([], showSeconds
      ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
      : { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function fmtElapsed(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `+${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `+${min}m ${sec % 60}s`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `+${hr}h ${min % 60}m`;
    const days = Math.floor(hr / 24);
    return `+${days}d ${hr % 24}h`;
  }

  function fmtShare(part, total) {
    if (!total || total <= 0) return '0.0%';
    const pct = (part / total) * 100;
    return pct >= 99.95 ? '100%' : `${pct.toFixed(1)}%`;
  }

  // ---------- Model-Agnostic USD Rate Card (sidecar rates.json + localStorage mirror) ----------
  const USD_RATES_STORAGE_KEY = 'chatInspector.usdRates.v1';

  function parseRateNum(v) {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function isValidRateEntry(r) {
    if (!r || typeof r !== 'object') return false;
    return parseRateNum(r.cache) !== null || parseRateNum(r.new) !== null || parseRateNum(r.out) !== null;
  }

  function emptyUsdRates() {
    return { version: 1, updatedAt: null, useFallback: false, fallback: { cache: null, new: null, out: null }, models: {} };
  }

  function sanitizeRateSource(v) {
    if (typeof v !== 'string') return null;
    const s = v.trim();
    if (!s) return null;
    if (s.toLowerCase() === 'manual') return 'manual';
    try {
      const u = new URL(s);
      return u.protocol === 'https:' && u.hostname ? u.toString() : null;
    } catch {
      return null;
    }
  }

  function normalizeUsdRates(parsed) {
    const out = emptyUsdRates();
    if (!parsed || typeof parsed !== 'object') return out;
    out.useFallback = Boolean(parsed.useFallback);
    if (typeof parsed.updatedAt === 'string' && !Number.isNaN(Date.parse(parsed.updatedAt))) {
      out.updatedAt = parsed.updatedAt;
    }
    out.fallback = {
      cache: parseRateNum(parsed.fallback?.cache),
      new: parseRateNum(parsed.fallback?.new),
      out: parseRateNum(parsed.fallback?.out),
    };
    if (parsed.models && typeof parsed.models === 'object') {
      for (const [k, v] of Object.entries(parsed.models)) {
        if (typeof k === 'string' && k.trim() && isValidRateEntry(v)) {
          const entry = {
            cache: parseRateNum(v.cache),
            new: parseRateNum(v.new),
            out: parseRateNum(v.out),
          };
          if (typeof v.updatedAt === 'string' && !Number.isNaN(Date.parse(v.updatedAt))) {
            entry.updatedAt = v.updatedAt;
          }
          const src = sanitizeRateSource(v.source);
          if (src) entry.source = src;
          out.models[k.trim()] = entry;
        }
      }
    }
    return out;
  }

  function hasAnyConfiguredRates(r) {
    if (!r || typeof r !== 'object') return false;
    if (Object.keys(r.models || {}).length > 0) return true;
    return Boolean(r.useFallback && isValidRateEntry(r.fallback));
  }

  function loadUsdRatesFromLocalStorage() {
    try {
      const raw = localStorage.getItem(USD_RATES_STORAGE_KEY);
      if (!raw) return emptyUsdRates();
      return normalizeUsdRates(JSON.parse(raw));
    } catch {
      return emptyUsdRates();
    }
  }

  function mirrorUsdRatesToLocalStorage() {
    try {
      localStorage.setItem(USD_RATES_STORAGE_KEY, JSON.stringify(state.usdRates));
    } catch {
      // Ignore storage restrictions in sandboxed environments; disk/memory state still works.
    }
  }

  function formatRateFreshness(entry) {
    if (!entry || (!entry.updatedAt && !entry.source)) return { short: '', title: '' };
    const parts = [];
    const titleParts = [];
    if (entry.updatedAt) {
      const d = new Date(entry.updatedAt);
      if (!Number.isNaN(d.getTime())) {
        parts.push(d.toLocaleDateString([], { month: 'short', day: 'numeric' }));
        titleParts.push(`Updated ${fmtDateTime(entry.updatedAt)}`);
      }
    }
    if (entry.source === 'manual') {
      parts.push('manual');
      titleParts.push('Entered manually');
    } else if (entry.source) {
      try {
        const host = new URL(entry.source).hostname.replace(/^www\./, '');
        parts.push(host);
        titleParts.push(`Source: ${entry.source}`);
      } catch {}
    }
    return { short: parts.join(' · '), title: titleParts.join('\n') };
  }

  function syncBadgeMeta() {
    const pathTip = state.ratesPath ? `\nFile: ${state.ratesPath}` : '';
    switch (state.ratesSyncStatus) {
      case 'saving':
        return { cls: 'saving', label: 'Saving…', title: `Saving rates to disk…${pathTip}` };
      case 'saved':
        return { cls: 'saved', label: 'Saved to disk', title: `Persisted across Antigravity restarts.${pathTip}` };
      case 'synced':
        return { cls: 'saved', label: 'Synced from disk', title: `Reloaded automatically from disk.${pathTip}` };
      case 'empty':
        return { cls: 'muted', label: 'Disk ready', title: `Rates will be saved automatically to disk.${pathTip}` };
      case 'error':
        return { cls: 'error', label: 'Browser only', title: `Could not reach /api/rates — kept in browser memory for this session.${pathTip}` };
      default:
        return { cls: 'muted', label: 'Loading…', title: 'Loading saved rates from disk…' };
    }
  }

  function updateRatesSyncBadgeDom() {
    const meta = syncBadgeMeta();
    document.querySelectorAll('.rates-sync-badge').forEach((badge) => {
      badge.className = `rates-sync-badge ${meta.cls}`;
      badge.textContent = meta.label;
      badge.title = meta.title;
    });
  }

  state.usdRates = loadUsdRatesFromLocalStorage();

  // Purely structural family normalization (zero hardcoded model names):
  // strips trailing effort/tier tags like -high, -xhigh, -medium, -low, -thinking, -tiered.
  function modelRateKey(model) {
    let k = String(model || '').trim();
    const suffixRe = /[-_](?:xhigh|extra|high|medium|med|low|minimal|thinking|tiered)$/i;
    let guard = 0;
    while (suffixRe.test(k) && guard++ < 4) {
      k = k.replace(suffixRe, '');
    }
    return k || String(model || '').trim();
  }

  function resolveModelRate(model) {
    if (!state.usdRates) return null;
    if (model) {
      const exact = state.usdRates.models[model];
      if (isValidRateEntry(exact)) return exact;
      const family = modelRateKey(model);
      const byFam = state.usdRates.models[family];
      if (isValidRateEntry(byFam)) return byFam;
    }
    if (state.usdRates.useFallback && isValidRateEntry(state.usdRates.fallback)) {
      return state.usdRates.fallback;
    }
    return null;
  }

  function estimateTokensUsd(model, cacheRead, newInput, output) {
    const rate = resolveModelRate(model);
    if (!rate) return null;
    const rCache = rate.cache ?? 0;
    const rNew = rate.new ?? 0;
    const rOut = rate.out ?? 0;
    const cacheUsd = ((cacheRead || 0) / 1_000_000) * rCache;
    const newUsd = ((newInput || 0) / 1_000_000) * rNew;
    const outUsd = ((output || 0) / 1_000_000) * rOut;
    const totalUsd = cacheUsd + newUsd + outUsd;
    const savedUsd = rNew > rCache ? ((cacheRead || 0) / 1_000_000) * (rNew - rCache) : 0;
    return { cacheUsd, newUsd, outUsd, totalUsd, savedUsd };
  }

  function fmtUsd(val) {
    if (val == null || !Number.isFinite(val)) return '—';
    if (val === 0) return '$0.00';
    if (val < 0.0001) return '<$0.0001';
    if (val < 0.01) return `$${val.toFixed(4)}`;
    if (val < 1) return `$${val.toFixed(3)}`;
    return `$${val.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function computeModelsUsdSummary(models, filterSet = null) {
    let cacheUsd = 0;
    let newUsd = 0;
    let outUsd = 0;
    let totalUsd = 0;
    let savedUsd = 0;
    let pricedModels = 0;
    let consideredModels = 0;
    let pricedTokens = 0;
    let consideredTokens = 0;
    const unpricedFamilies = new Set();
    const perModel = new Map();

    for (const m of models || []) {
      const est = estimateTokensUsd(m.model, m.cacheRead, m.newInput, m.output);
      perModel.set(m.model, est);
      if (filterSet && filterSet.size > 0 && !filterSet.has(m.model)) continue;
      const mTok = (m.cacheRead || 0) + (m.newInput || 0) + (m.output || 0);
      consideredModels++;
      consideredTokens += mTok;
      if (est) {
        pricedModels++;
        pricedTokens += mTok;
        cacheUsd += est.cacheUsd;
        newUsd += est.newUsd;
        outUsd += est.outUsd;
        totalUsd += est.totalUsd;
        savedUsd += est.savedUsd;
      } else if (m.model) {
        unpricedFamilies.add(modelRateKey(m.model));
      }
    }

    return {
      hasAnyPriced: pricedModels > 0,
      isPartial: pricedModels > 0 && pricedModels < consideredModels,
      pricedModels,
      consideredModels,
      pricedTokens,
      consideredTokens,
      unpricedFamilies: [...unpricedFamilies],
      cacheUsd,
      newUsd,
      outUsd,
      totalUsd,
      savedUsd,
      perModel,
    };
  }

  function shortId(id) {
    if (!id) return '';
    const leaf = id.split('/').pop() || id;
    return leaf.length > 10 ? leaf.slice(0, 8) : leaf;
  }

  function shortModel(m) {
    if (!m) return '';
    return m.replace(/^gemini-/, 'g-');
  }

  function fmtChars(n) {
    if (n == null || !Number.isFinite(n)) return '';
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k chars`;
    return `${n} chars`;
  }

  // ---------- Zero-dependency XSS-safe Markdown Renderer ----------
  function renderInlineMd(raw) {
    const codeTokens = [];
    // Protect inline code spans first so markdown syntax inside backticks is preserved.
    let s = String(raw || '').replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code class="md-code">${esc(code)}</code>`);
      return `\u0000MD_CODE_${idx}\u0000`;
    });

    s = esc(s);

    // Markdown links: [label](url)
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
      if (/^(?:https?:\/\/|mailto:)/i.test(url)) {
        return `<a class="md-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      }
      if (/^(?:file:\/\/|customization:\/\/|sidecar:\/\/|conversation:\/\/)/i.test(url)) {
        return `<code class="md-file-ref" title="${url}">${label}</code>`;
      }
      return `${label} (${url})`;
    });

    // Bare http(s) URLs not already inside an href attribute
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (m, lead, url) => {
      const trimmed = url.replace(/[.,;:!?]+$/, '');
      const trail = url.slice(trimmed.length);
      return `${lead}<a class="md-link" href="${trimmed}" target="_blank" rel="noopener noreferrer">${trimmed}</a>${trail}`;
    });

    // Bold + italic, bold, italic, strikethrough
    s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^\w])__([^_\n]+)__(?=[^\w]|$)/g, '$1<strong>$2</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

    // Restore inline code spans
    s = s.replace(/\u0000MD_CODE_(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || '');
    return s;
  }

  function isTableSep(line) {
    return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  }

  function splitTableRow(line) {
    let trimmed = line.trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
    return trimmed.split('|').map((c) => c.trim());
  }

  function isBlockStart(lines, idx) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (!trimmed) return true;
    if (/^(`{3,}|~{3,})/.test(trimmed)) return true;
    if (/^#{1,6}\s+/.test(trimmed)) return true;
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) return true;
    if (/^>\s?/.test(trimmed)) return true;
    if (/^\s*[-*+]\s+/.test(line)) return true;
    if (/^\s*\d+[.)]\s+/.test(line)) return true;
    if (/^<\/?(?:summary|CONTEXT_SUMMARY|SYSTEM_MESSAGE|USER_REQUEST|ADDITIONAL_METADATA)>$/i.test(trimmed)) return true;
    if (line.includes('|') && idx + 1 < lines.length && isTableSep(lines[idx + 1])) return true;
    return false;
  }

  function renderMarkdown(rawText) {
    const src = String(rawText || '').replace(/\r\n?/g, '\n');
    if (!src.trim()) return '';
    const lines = src.split('\n');
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i++;
        continue;
      }

      // Fenced code block
      const fenceMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
      if (fenceMatch) {
        const fenceChar = fenceMatch[1][0];
        const fenceLen = fenceMatch[1].length;
        const lang = fenceMatch[2].trim();
        const codeLines = [];
        i++;
        while (i < lines.length) {
          const closeLine = lines[i].trim();
          if (
            closeLine.length >= fenceLen &&
            closeLine[0] === fenceChar &&
            new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`).test(closeLine)
          ) {
            i++;
            break;
          }
          codeLines.push(lines[i]);
          i++;
        }
        out.push(
          `<div class="md-pre-wrap">${lang ? `<div class="md-code-lang">${esc(lang)}</div>` : ''}<pre class="md-pre"><code>${esc(codeLines.join('\n'))}</code></pre></div>`
        );
        continue;
      }

      // Standalone Antigravity XML wrapper tags (e.g., <summary>, </summary>)
      if (/^<\/?(?:summary|CONTEXT_SUMMARY|SYSTEM_MESSAGE|USER_REQUEST|ADDITIONAL_METADATA)>$/i.test(trimmed)) {
        out.push(`<div class="md-xml-tag">${esc(trimmed)}</div>`);
        i++;
        continue;
      }

      // Headings
      const hMatch = trimmed.match(/^(#{1,6})\s+(.+?)(?:\s+#+)?$/);
      if (hMatch) {
        const level = hMatch[1].length;
        out.push(`<h${level} class="md-h md-h${level}">${renderInlineMd(hMatch[2])}</h${level}>`);
        i++;
        continue;
      }

      // Horizontal rule
      if (/^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) {
        out.push('<hr class="md-hr" />');
        i++;
        continue;
      }

      // Blockquote / GitHub Alert
      if (/^>\s?/.test(trimmed)) {
        const qLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        const alertMatch = qLines[0]?.trim().match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i);
        if (alertMatch) {
          const kind = alertMatch[1].toLowerCase();
          const bodyMd = qLines.slice(1).join('\n');
          out.push(
            `<div class="md-alert md-alert-${kind}"><div class="md-alert-title">${esc(alertMatch[1].toUpperCase())}</div>${renderMarkdown(bodyMd)}</div>`
          );
        } else {
          out.push(`<blockquote class="md-quote">${renderMarkdown(qLines.join('\n'))}</blockquote>`);
        }
        continue;
      }

      // GFM Pipe Table
      if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const headers = splitTableRow(line);
        const aligns = splitTableRow(lines[i + 1]).map((cell) => {
          const left = cell.startsWith(':');
          const right = cell.endsWith(':');
          if (left && right) return 'center';
          if (right) return 'right';
          return 'left';
        });
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        const ths = headers
          .map((h, idx) => `<th style="text-align:${aligns[idx] || 'left'}">${renderInlineMd(h)}</th>`)
          .join('');
        const trs = rows
          .map((r) => `<tr>${headers.map((_, idx) => `<td style="text-align:${aligns[idx] || 'left'}">${renderInlineMd(r[idx] || '')}</td>`).join('')}</tr>`)
          .join('');
        out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`);
        continue;
      }

      // Unordered / Ordered lists (with nested indentation support)
      const listStart = line.match(/^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/);
      if (listStart) {
        const items = [];
        while (i < lines.length) {
          const cur = lines[i];
          const m = cur.match(/^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/);
          if (m) {
            items.push({
              indent: m[1].replace(/\t/g, '  ').length,
              tag: m[2] ? 'ul' : 'ol',
              text: m[4],
            });
            i++;
          } else if (cur.trim() && /^\s{2,}/.test(cur) && items.length > 0 && !isBlockStart(lines, i)) {
            items[items.length - 1].text += `\n${cur.trim()}`;
            i++;
          } else {
            break;
          }
        }
        const stack = [];
        const html = [];
        const closeTo = (targetLen) => {
          while (stack.length > targetLen) {
            const top = stack.pop();
            html.push(`</li></${top.tag}>`);
          }
        };
        for (const item of items) {
          if (stack.length === 0) {
            stack.push({ tag: item.tag, indent: item.indent });
            html.push(`<${item.tag} class="md-list"><li>`);
          } else if (item.indent > stack[stack.length - 1].indent) {
            stack.push({ tag: item.tag, indent: item.indent });
            html.push(`<${item.tag} class="md-list"><li>`);
          } else {
            while (stack.length > 1 && item.indent < stack[stack.length - 1].indent) {
              const top = stack.pop();
              html.push(`</li></${top.tag}>`);
            }
            if (stack[stack.length - 1].tag !== item.tag) {
              const top = stack.pop();
              html.push(`</li></${top.tag}>`);
              stack.push({ tag: item.tag, indent: item.indent });
              html.push(`<${item.tag} class="md-list"><li>`);
            } else {
              html.push('</li><li>');
            }
          }
          let body = item.text;
          const taskMatch = body.match(/^\[( |x|X)\]\s+(.*)$/s);
          if (taskMatch) {
            const checked = taskMatch[1].toLowerCase() === 'x';
            body = taskMatch[2];
            html.push(`<span class="md-task ${checked ? 'checked' : ''}">${checked ? '☑' : '☐'}</span> `);
          }
          html.push(body.split('\n').map((part) => renderInlineMd(part)).join('<br />'));
        }
        closeTo(0);
        out.push(html.join(''));
        continue;
      }

      // Paragraph (preserve single line breaks cleanly)
      const pLines = [];
      while (i < lines.length && lines[i].trim() && (pLines.length === 0 || !isBlockStart(lines, i))) {
        pLines.push(lines[i]);
        i++;
      }
      out.push(`<p class="md-p">${pLines.map((l) => renderInlineMd(l)).join('<br />')}</p>`);
    }

    return out.join('');
  }

  function defaultViewMode(stepType) {
    return stepType === 'GENERIC' ? 'plain' : 'md';
  }

  function getViewMode(key, stepType) {
    return state.viewModes.get(key) || defaultViewMode(stepType);
  }

  function needsFullLoad(st) {
    if (!st) return false;
    return Boolean(
      st.type === 'CHECKPOINT' ||
      (st.truncatedFields && st.truncatedFields.length > 0) ||
      st.contentTruncated ||
      st.thinkingTruncated ||
      st.rawTruncated
    );
  }

  function updateTabTitle(summary) {
    const setTitle = window.sidecar?.ui?.setTabTitle;
    if (typeof setTitle !== 'function') return;
    if (!summary || !summary.currentContext) {
      setTitle('Chat Inspector');
      return;
    }
    const ctx = fmtTok(summary.currentContext);
    const cache = summary.latestCacheHitRate != null
      ? ` · ${fmtPct(summary.latestCacheHitRate)}`
      : '';
    setTitle(`Inspector · ${ctx}${cache}`);
  }

  // ---------- Polling & Rate Persistence ----------
  async function getJson(path, background = true) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const headers = background ? { 'X-Sidecar-Background-Poll': '1' } : {};
    const res = await f(path, { method: 'GET', headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function postJson(path, payload) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function isEditingRateInput() {
    const active = document.activeElement;
    if (!active || active.tagName !== 'INPUT') return false;
    const p1 = $('rates-editor-panel');
    const p2 = $('all-rates-editor-panel');
    return Boolean((p1 && p1.contains(active)) || (p2 && p2.contains(active)));
  }

  async function loadRatesFromDisk(isInitial = false) {
    try {
      const res = await getJson('/api/rates', !isInitial);
      state.ratesLoadedFromDisk = true;
      state.ratesPath = res.path || state.ratesPath;
      state.ratesStatKey = res.statKey || 'missing';

      if (res.exists && res.rates) {
        state.usdRates = normalizeUsdRates(res.rates);
        mirrorUsdRatesToLocalStorage();
        state.ratesSyncStatus = isInitial ? 'saved' : 'synced';
        if (!isInitial && state.ratesRefreshStatus === 'running' && res.statKey !== state.ratesRefreshBaselineKey) {
          state.ratesRefreshStatus = 'updated';
        }
      } else if (isInitial && hasAnyConfiguredRates(state.usdRates)) {
        // One-time automatic migration of existing localStorage rates to disk.
        await persistRatesToDisk(true);
        return;
      } else {
        state.usdRates = emptyUsdRates();
        mirrorUsdRatesToLocalStorage();
        state.ratesSyncStatus = 'empty';
      }

      updateRatesSyncBadgeDom();
      state.ratesVersion++;
      if (state.data) {
        renderKpis(state.data);
        renderTokenBreakdown(state.data);
        renderCompactions(state.data);
        renderSubagents(state.data);
        renderSteps(state.data);
        if (state.ratesOpen && !isEditingRateInput()) {
          renderRatesEditor(state.data);
        }
      }
      if (state.allChatsData) {
        renderAllChats();
        if (state.allRatesOpen && !isEditingRateInput()) {
          renderRatesEditor(state.data, '', 'all-rates-editor-panel');
        }
      }
    } catch (err) {
      state.ratesLoadedFromDisk = true;
      state.ratesSyncStatus = 'error';
      updateRatesSyncBadgeDom();
      console.warn('[chat-inspector] could not load persisted rates:', err);
    }
  }

  function persistRatesToDisk(immediate = false) {
    mirrorUsdRatesToLocalStorage();
    clearTimeout(state.ratesSaveTimer);
    state.ratesSaveTimer = null;
    state.ratesSyncStatus = 'saving';
    updateRatesSyncBadgeDom();

    const seq = ++state.ratesSaveSeq;
    const runSave = async () => {
      state.ratesSaveTimer = null;
      try {
        const res = await postJson('/api/rates', state.usdRates);
        if (seq !== state.ratesSaveSeq) return;
        state.ratesLoadedFromDisk = true;
        state.ratesPath = res.path || state.ratesPath;
        state.ratesStatKey = res.statKey || state.ratesStatKey;
        if (res.rates) {
          state.usdRates = normalizeUsdRates(res.rates);
          mirrorUsdRatesToLocalStorage();
        }
        state.ratesSyncStatus = 'saved';
        updateRatesSyncBadgeDom();
      } catch (err) {
        if (seq !== state.ratesSaveSeq) return;
        state.ratesSyncStatus = 'error';
        updateRatesSyncBadgeDom();
        console.warn('[chat-inspector] could not save rates to disk:', err);
      }
    };

    if (immediate) {
      return runSave();
    }
    state.ratesSaveTimer = setTimeout(runSave, 350);
    return Promise.resolve();
  }

  function resetForConversation(nextConv) {
    state.convId = nextConv;
    state.etag = '';
    state.data = null;
    state.expandedSteps.clear();
    state.rawOpenSteps.clear();
    state.fullSteps.clear();
    state.openCompactions.clear();
    state.openThinking.clear();
    state.openBtwThreads.clear();
    state.viewModes.clear();
    state.expandedHeights.clear();
    state.breakdownScope = 'main';
    state.modelsOpen = null;
    state.selectedModels.clear();
    state.showUndone = false;
    state.chartPreset = 'all';
    state.chartView = { start: 0, end: 1 };
    state.chartDirty = false;
    state.stepLimit = STEP_PAGE_SIZE;
    for (const id of ['header-meta', 'model-filter-bar', 'token-breakdown-body', 'body-compactions', 'body-subagents', 'body-tools', 'step-filters', 'steps-list']) {
      const el = $(id);
      if (el) {
        delete el.dataset.renderSig;
        if (id === 'steps-list') el.innerHTML = '';
      }
    }
  }

  function saveInnerScrollPositions(container) {
    const saved = [];
    if (!container) return saved;
    container.querySelectorAll('.md-body, .code-block, .chat-prompt-box').forEach((el, idx) => {
      if (el.scrollTop > 0) {
        saved.push({ idx, top: el.scrollTop });
      }
    });
    return saved;
  }

  function restoreInnerScrollPositions(container, saved) {
    if (!container || !saved || saved.length === 0) return;
    const nodes = container.querySelectorAll('.md-body, .code-block, .chat-prompt-box');
    for (const { idx, top } of saved) {
      if (nodes[idx]) nodes[idx].scrollTop = top;
    }
  }

  function patchHtmlIfChanged(el, html, onBind = null) {
    if (!el) return false;
    if (el.dataset.renderSig === html) return false;
    const innerScrolls = saveInnerScrollPositions(el);
    el.innerHTML = html;
    el.dataset.renderSig = html;
    if (typeof onBind === 'function') onBind(el);
    restoreInnerScrollPositions(el, innerScrolls);
    return true;
  }

  function stepUid(item) {
    if (!item) return -1;
    return Number.isInteger(item.lineIndex) ? item.lineIndex : item.stepIndex;
  }

  function itemCardKey(item) {
    if (!item) return '';
    if (item.type === 'SIDE_QUESTION' && item.btw) return `btw:${item.btw.conversationId}`;
    return String(stepUid(item));
  }

  function findStepByUid(steps, uid) {
    return (steps || []).find((x) => x.type !== 'SIDE_QUESTION' && stepUid(x) === uid)
      || (steps || []).find((x) => x.type !== 'SIDE_QUESTION' && x.stepIndex === uid)
      || null;
  }

  async function ensureFullBtwAnswer(btw, force = false) {
    const convId = state.convId;
    if (!convId || !btw?.conversationId || btw.answerStepIndex == null) return;
    const key = `btw:${btw.conversationId}`;
    const existing = state.fullSteps.get(key);
    if (!force && existing && (existing.status === 'loading' || existing.status === 'loaded')) {
      return;
    }

    state.fullSteps.set(key, { status: 'loading', data: null, error: '' });
    if (state.data) renderSteps(state.data);

    try {
      const qs = new URLSearchParams({
        conversationId: btw.conversationId,
        step: String(btw.answerStepIndex),
      });
      if (Number.isInteger(btw.answerLineIndex)) {
        qs.set('line', String(btw.answerLineIndex));
      }
      const res = await getJson(`/api/step?${qs.toString()}`, false);
      if (state.convId !== convId) return;
      if (!res || !res.exists) {
        state.fullSteps.set(key, {
          status: 'error',
          data: null,
          error: res?.reason || 'Not found in full transcript',
        });
      } else {
        state.fullSteps.set(key, { status: 'loaded', data: res, error: '' });
      }
    } catch (err) {
      if (state.convId !== convId) return;
      state.fullSteps.set(key, {
        status: 'error',
        data: null,
        error: err?.message || 'Failed to load full /btw answer',
      });
    }

    if (state.data) renderSteps(state.data);
  }

  async function ensureFullStep(uid, stepIndex = null, force = false) {
    const convId = state.convId;
    if (!convId || !Number.isInteger(uid) || uid < 0) return;
    const existing = state.fullSteps.get(uid);
    if (!force && existing && (existing.status === 'loading' || existing.status === 'loaded')) {
      return;
    }

    state.fullSteps.set(uid, { status: 'loading', data: null, error: '' });
    if (state.data) {
      renderCompactions(state.data);
      renderSteps(state.data);
    }

    try {
      const st = findStepByUid(state.data?.steps, uid);
      const resolvedStep = Number.isInteger(stepIndex) ? stepIndex : (st ? st.stepIndex : uid);
      const qs = new URLSearchParams({ conversationId: convId, step: String(resolvedStep) });
      if (st && Number.isInteger(st.lineIndex)) {
        qs.set('line', String(st.lineIndex));
      } else if (Number.isInteger(uid)) {
        qs.set('line', String(uid));
      }
      const res = await getJson(`/api/step?${qs.toString()}`, false);
      if (state.convId !== convId) return;
      if (!res || !res.exists) {
        state.fullSteps.set(uid, {
          status: 'error',
          data: null,
          error: res?.reason || 'Not found in full transcript',
        });
      } else {
        state.fullSteps.set(uid, { status: 'loaded', data: res, error: '' });
      }
    } catch (err) {
      if (state.convId !== convId) return;
      state.fullSteps.set(uid, {
        status: 'error',
        data: null,
        error: err?.message || 'Failed to load full step',
      });
    }

    if (state.data) {
      renderCompactions(state.data);
      renderSteps(state.data);
    }
  }

  async function poll(force = false) {
    // Track host conversation switches: if the user selects a different chat in Antigravity,
    // automatically exit cross-chat inspection mode and follow the newly opened conversation.
    const hostId = activeHostConvId();
    if (hostId && state.lastHostConvId && hostId !== state.lastHostConvId && state.overrideConvId) {
      state.overrideConvId = '';
      state.overrideConvTitle = '';
      renderInspectBanner();
    }
    if (hostId) state.lastHostConvId = hostId;
    if (state.overrideConvId && hostId && hostId === state.overrideConvId) {
      state.overrideConvId = '';
      state.overrideConvTitle = '';
      renderInspectBanner();
    }

    if (state.activeTab === 'all-chats') {
      const stale = force || !state.allChatsData || (Date.now() - state.allChatsLastFetchMs) >= ALL_CHATS_POLL_MS;
      if (stale) {
        await fetchAllChats(force);
      }
    }

    if (state.inFlight && !force) return;
    const convId = currentConvId();
    if (convId !== state.convId) {
      resetForConversation(convId);
    }

    renderInspectBanner();
    const dot = $('live-dot');
    if (!convId) {
      dot.className = 'live-dot idle';
      if (state.activeTab !== 'all-chats') {
        showEmpty('No active conversation', 'Open a conversation to inspect its live tokens, compactions, tools, and steps — or switch to All Chats.');
      }
      updateTabTitle(null);
      return;
    }

    const reqSeq = ++state.inspectReqSeq;
    state.inFlight = true;
    try {
      const qs = new URLSearchParams({ conversationId: convId });
      if (state.etag && !force) qs.set('etag', state.etag);
      const res = await getJson(`/api/inspect?${qs.toString()}`);

      // Ignore stale responses from an earlier conversation or superseded forced poll.
      if (reqSeq !== state.inspectReqSeq || convId !== currentConvId()) return;

      if (!res.exists) {
        dot.className = 'live-dot idle';
        $('conv-badge').textContent = shortId(convId);
        $('conv-badge').title = convId;
        if (state.activeTab !== 'all-chats') {
          showEmpty(
            'No transcript yet',
            'Waiting for .system_generated/logs/transcript.jsonl to appear for this conversation.'
          );
        }
        updateTabTitle(null);
        return;
      }

      dot.className = 'live-dot';

      // Auto-reload rates.json live when edited externally (e.g., by chat-inspector-rates skill).
      if (
        typeof res.ratesKey === 'string' &&
        state.ratesLoadedFromDisk &&
        !state.ratesSaveTimer &&
        state.ratesSyncStatus !== 'saving' &&
        res.ratesKey !== state.ratesStatKey
      ) {
        loadRatesFromDisk(false);
      }

      if (res.unchanged) return;

      state.etag = res.etag || '';
      state.data = res;
      renderAll();
    } catch (err) {
      if (reqSeq !== state.inspectReqSeq) return;
      dot.className = 'live-dot error';
      console.error('[chat-inspector] poll error:', err);
    } finally {
      if (reqSeq === state.inspectReqSeq) {
        state.inFlight = false;
      }
    }
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    const delay = document.hidden ? HIDDEN_POLL_MS : POLL_MS;
    state.pollTimer = setTimeout(async () => {
      await poll(false);
      schedulePoll();
    }, delay);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      poll(false).then(schedulePoll);
    }
  });

  $('btn-refresh').addEventListener('click', () => poll(true));
  $('btn-toggle-undone').addEventListener('click', () => setShowUndone(!state.showUndone));

  function setShowUndone(nextVal) {
    state.showUndone = Boolean(nextVal);
    if (!state.showUndone && state.filter === 'undone') {
      state.filter = 'all';
    }
    state.stepLimit = STEP_PAGE_SIZE;
    if (state.chartPreset === 'custom') {
      state.chartPreset = 'all';
      state.chartView = { start: 0, end: 1 };
    }
    if (state.data) renderAll();
  }

  function activeSummary(d) {
    return state.showUndone && d?.summaryAll ? d.summaryAll : d?.summary;
  }

  function activeCombinedTotals(d) {
    return state.showUndone && d?.combinedTotalsAll ? d.combinedTotalsAll : d?.combinedTotals;
  }

  function activeTools(d) {
    return state.showUndone && Array.isArray(d?.toolsAll) ? d.toolsAll : (d?.tools || []);
  }

  // ---------- Tabs & Rendering ----------
  const TAB_IDS = ['overview', 'steps', 'tools', 'subagents', 'all-chats'];

  function renderInspectBanner() {
    const banner = $('inspect-banner');
    const label = $('inspect-banner-label');
    const backBtn = $('btn-back-active');
    if (!banner || !label) return;
    if (state.overrideConvId) {
      banner.classList.remove('hidden');
      const short = shortId(state.overrideConvId);
      label.textContent = state.overrideConvTitle
        ? `${short} · ${state.overrideConvTitle}`
        : short;
      label.title = `${state.overrideConvId}${state.overrideConvTitle ? `\n${state.overrideConvTitle}` : ''}`;
      if (backBtn) backBtn.textContent = activeHostConvId() ? '← Active chat' : '← Back';
    } else {
      banner.classList.add('hidden');
    }
  }

  function inspectChatById(convId, title = '') {
    if (!convId) return;
    const hostId = activeHostConvId();
    if (hostId && hostId === convId) {
      state.overrideConvId = '';
      state.overrideConvTitle = '';
    } else {
      state.overrideConvId = convId;
      state.overrideConvTitle = title || '';
    }
    if (convId !== state.convId) {
      resetForConversation(convId);
      $('empty-title').textContent = 'Loading conversation…';
      $('empty-body').textContent = `Fetching transcript for ${shortId(convId)}…`;
    }
    renderInspectBanner();
    setActiveTab('overview', true);
    poll(true);
  }

  function clearInspectOverride() {
    if (!state.overrideConvId) return;
    state.overrideConvId = '';
    state.overrideConvTitle = '';
    const hostId = activeHostConvId();
    if (hostId !== state.convId) {
      resetForConversation(hostId);
    }
    renderInspectBanner();
    if (state.allChatsData) renderAllChats();
    poll(true);
  }

  $('btn-back-active')?.addEventListener('click', () => clearInspectOverride());

  function setActiveTab(tabId, scrollTop = false) {
    if (!TAB_IDS.includes(tabId)) return;
    const changed = state.activeTab !== tabId;
    state.activeTab = tabId;
    document.querySelectorAll('#tab-bar [data-tab]').forEach((btn) => {
      const active = btn.dataset.tab === tabId;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    const isAllChats = tabId === 'all-chats';
    $('panel-all-chats')?.classList.toggle('hidden', !isAllChats);

    if (isAllChats) {
      $('dashboard')?.classList.add('hidden');
      $('empty-state')?.classList.add('hidden');
      $('btn-toggle-undone')?.classList.add('hidden');
      $('chart-tooltip')?.classList.add('hidden');
      if (scrollTop) window.scrollTo({ top: 0 });
      if (state.allChatsData) {
        renderAllChats();
        requestAnimationFrame(() => {
          if (state.activeTab === 'all-chats' && state.allChatsData) {
            renderAllUsageChart(computeAllChatsView(state.allChatsData));
          }
        });
      }
      if (!state.allChatsData || (Date.now() - state.allChatsLastFetchMs) >= ALL_CHATS_POLL_MS) {
        fetchAllChats(!state.allChatsData);
      }
      return;
    }

    if (state.data && state.data.summary) {
      $('empty-state')?.classList.add('hidden');
      $('dashboard')?.classList.remove('hidden');
      renderHeader(state.data);
    } else {
      $('dashboard')?.classList.add('hidden');
      $('empty-state')?.classList.remove('hidden');
    }

    document.querySelectorAll('#dashboard [data-panel]').forEach((panel) => {
      panel.classList.toggle('hidden', panel.dataset.panel !== tabId);
    });
    if (scrollTop) window.scrollTo({ top: 0 });
    if (state.data) renderModelFilterBar(state.data);
    if (tabId === 'overview' && state.data && (scrollTop || changed || state.chartDirty)) {
      requestAnimationFrame(() => {
        state.chartDirty = false;
        if (state.data) renderChart(state.data);
      });
    }
  }

  document.querySelectorAll('#tab-bar [data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab, true));
    btn.addEventListener('keydown', (ev) => {
      if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
      ev.preventDefault();
      const idx = TAB_IDS.indexOf(btn.dataset.tab);
      const nextIdx = (idx + (ev.key === 'ArrowRight' ? 1 : -1) + TAB_IDS.length) % TAB_IDS.length;
      const nextTab = TAB_IDS[nextIdx];
      setActiveTab(nextTab, true);
      const nextEl = $(`tab-${nextTab}`);
      if (nextEl) nextEl.focus();
    });
  });

  function showEmpty(title, body) {
    $('empty-title').textContent = title;
    $('empty-body').textContent = body;
    if (state.activeTab !== 'all-chats') {
      $('empty-state').classList.remove('hidden');
      $('dashboard').classList.add('hidden');
    }
  }

  function renderAll() {
    const d = state.data;
    if (!d || !d.summary) return;

    const isAllChats = state.activeTab === 'all-chats';
    const wasHidden = $('dashboard').classList.contains('hidden');
    if (!isAllChats) {
      $('empty-state').classList.add('hidden');
      $('dashboard').classList.remove('hidden');
      if (wasHidden) setActiveTab(state.activeTab);
    }

    const s = d.summary;
    updateTabTitle(s);

    renderHeader(d);
    if (isAllChats) $('btn-toggle-undone')?.classList.add('hidden');
    renderModelFilterBar(d);
    renderKpis(d);
    renderTokenBreakdown(d);
    if (state.activeTab === 'overview') {
      state.chartDirty = false;
      renderChart(d);
    } else {
      state.chartDirty = true;
    }
    renderCompactions(d);
    renderSubagents(d);
    renderTools(d);
    renderSteps(d);
  }

  function getSideQuestions(d) {
    return Array.isArray(d?.sideQuestions) ? d.sideQuestions : [];
  }

  function hasChildSessions(d) {
    return (d?.subagents || []).length > 0 || getSideQuestions(d).length > 0;
  }

  function formatChildCounts(subCount, btwCount) {
    const parts = [];
    if (subCount > 0) parts.push(`${subCount} sub`);
    if (btwCount > 0) parts.push(`${btwCount} /btw`);
    return parts.join(', ');
  }

  function renderHeader(d) {
    const s = activeSummary(d);
    const btws = getSideQuestions(d);
    const badge = $('conv-badge');
    badge.textContent = shortId(d.conversationId);
    badge.title = d.conversationId;

    const undoneBtn = $('btn-toggle-undone');
    const undoneSteps = d.summary?.undoneSteps || 0;
    if (undoneBtn) {
      if (undoneSteps > 0) {
        undoneBtn.classList.remove('hidden');
        undoneBtn.classList.toggle('active', state.showUndone);
        undoneBtn.setAttribute('aria-pressed', String(state.showUndone));
        undoneBtn.textContent = state.showUndone
          ? `Showing undone (${undoneSteps})`
          : `Show undone (${undoneSteps})`;
      } else {
        undoneBtn.classList.add('hidden');
      }
    }

    const pills = [];
    if (s.latestModel) {
      pills.push(`<span class="pill" title="${esc(s.latestModel)}">${esc(s.latestModel)}</span>`);
    }
    if (s.modelSwitches > 0) {
      pills.push(`<span class="pill pill-out" title="Model changed during this chat">switched ×${s.modelSwitches}</span>`);
    }
    if (s.compactionCount > 0) {
      pills.push(`<span class="pill pill-cp">${s.compactionCount} compaction${s.compactionCount === 1 ? '' : 's'}</span>`);
    }
    if (btws.length > 0) {
      pills.push(`<span class="pill pill-btw" title="${btws.length} /btw side question${btws.length === 1 ? '' : 's'}">${btws.length} /btw</span>`);
    }
    if ((d.rewinds || []).length > 0) {
      const rwCount = d.rewinds.length;
      pills.push(`<span class="pill pill-sys" title="${undoneSteps} undone step(s) across ${rwCount} rewind(s)">${rwCount} undo${rwCount === 1 ? '' : 's'} · ${undoneSteps} undone</span>`);
    }
    if (s.lastTimestamp) {
      pills.push(`<span>Last step ${esc(fmtTime(s.lastTimestamp))}</span>`);
    }
    patchHtmlIfChanged($('header-meta'), pills.join(''));
  }

  function isModelFiltered() {
    return state.selectedModels.size > 0;
  }

  function getScopeModels(d) {
    const s = activeSummary(d);
    const hasChildren = hasChildSessions(d) && activeCombinedTotals(d);
    const useCombined = hasChildren && state.breakdownScope === 'combined';
    const raw = useCombined ? mergeModelsUsed(d) : (s?.modelsUsed || []);
    return [...raw].sort((a, b) => {
      const ta = (a.cacheRead || 0) + (a.newInput || 0) + (a.output || 0);
      const tb = (b.cacheRead || 0) + (b.newInput || 0) + (b.output || 0);
      return tb - ta || (b.steps || 0) - (a.steps || 0);
    });
  }

  function getFilteredChartPoints(d) {
    let all = d?.chart || [];
    if (!state.showUndone) {
      all = all.filter((p) => !p.undone);
    }
    if (!isModelFiltered()) return all;
    return all.filter((p) => state.selectedModels.has(p.model));
  }

  function btwMatchesModelFilter(btw) {
    if (!isModelFiltered()) return true;
    const models = subagentModels(btw);
    if (models.some((m) => state.selectedModels.has(m.model))) return true;
    return Boolean(btw.model && state.selectedModels.has(btw.model));
  }

  function buildUnifiedStepItems(d) {
    const rawSteps = (d?.steps || []).filter((st) => state.showUndone || !st.undone);
    const btws = getSideQuestions(d);
    if (btws.length === 0) return rawSteps;

    // Interleave each /btw thread right at its forkStepIndex & timestamp.
    const btwEntries = btws.map((btw) => ({
      type: 'SIDE_QUESTION',
      source: 'USER_EXPLICIT',
      stepIndex: btw.forkStepIndex,
      createdAt: btw.createdAt,
      createdMs: Date.parse(btw.createdAt || '') || 0,
      model: btw.model || '',
      hasError: (btw.errorCount || 0) > 0,
      undone: false,
      btw,
    }));

    const merged = [];
    let bi = 0;
    for (const st of rawSteps) {
      const stMs = Date.parse(st.createdAt || '') || 0;
      while (
        bi < btwEntries.length &&
        (btwEntries[bi].stepIndex < st.stepIndex ||
          (btwEntries[bi].stepIndex === st.stepIndex && btwEntries[bi].createdMs <= stMs))
      ) {
        merged.push(btwEntries[bi++]);
      }
      merged.push(st);
    }
    while (bi < btwEntries.length) {
      merged.push(btwEntries[bi++]);
    }
    return merged;
  }

  function getModelFilteredSteps(d) {
    const all = buildUnifiedStepItems(d);
    if (!isModelFiltered()) return all;
    const out = [];
    let ownerModel = '';
    for (const st of all) {
      if (st.type === 'SIDE_QUESTION') {
        if (btwMatchesModelFilter(st.btw)) out.push(st);
      } else if (st.type === 'PLANNER_RESPONSE') {
        ownerModel = st.model || '';
        if (state.selectedModels.has(ownerModel)) out.push(st);
      } else if (st.type === 'GENERIC') {
        if (state.selectedModels.has(ownerModel)) out.push(st);
      } else if (st.type === 'CHECKPOINT') {
        if (st.model && state.selectedModels.has(st.model)) out.push(st);
      }
    }
    return out;
  }

  function applyModelFilterChange() {
    state.stepLimit = STEP_PAGE_SIZE;
    if (state.chartPreset === 'custom') {
      state.chartPreset = 'all';
      state.chartView = { start: 0, end: 1 };
    }
    if (!state.data) return;
    renderModelFilterBar(state.data);
    renderKpis(state.data);
    renderTokenBreakdown(state.data);
    renderChart(state.data);
    renderSteps(state.data);
  }

  function toggleModelFilter(model) {
    if (!state.data || !model) return;
    const avail = getScopeModels(state.data).map((m) => m.model);
    if (state.selectedModels.size === 0) {
      state.selectedModels.add(model);
    } else if (state.selectedModels.has(model)) {
      state.selectedModels.delete(model);
    } else {
      state.selectedModels.add(model);
      if (avail.length > 0 && avail.every((m) => state.selectedModels.has(m))) {
        state.selectedModels.clear();
      }
    }
    applyModelFilterChange();
  }

  function clearModelFilter() {
    if (state.selectedModels.size === 0) return;
    state.selectedModels.clear();
    applyModelFilterChange();
  }

  function renderModelFilterBar(d) {
    const bar = $('model-filter-bar');
    if (!bar) return;
    const models = getScopeModels(d);
    const onRelevantTab = state.activeTab === 'overview' || state.activeTab === 'steps';
    const shouldShow = onRelevantTab && (models.length > 1 || isModelFiltered());

    if (!shouldShow) {
      bar.classList.add('hidden');
      patchHtmlIfChanged(bar, '');
      return;
    }

    bar.classList.remove('hidden');
    let grandTotal = 0;
    for (const m of models) {
      grandTotal += (m.cacheRead || 0) + (m.newInput || 0) + (m.output || 0);
    }

    const filtered = isModelFiltered();
    const chips = [
      `<span class="model-filter-label">Models</span>`,
      `<button class="model-chip${!filtered ? ' active' : ''}" type="button" data-model-all>All <span>(${models.length})</span></button>`,
    ];

    for (const m of models) {
      const mTot = (m.cacheRead || 0) + (m.newInput || 0) + (m.output || 0);
      const isSelected = filtered && state.selectedModels.has(m.model);
      chips.push(
        `<button class="model-chip${isSelected ? ' active' : ''}" type="button" data-model-toggle="${esc(m.model)}" title="${esc(m.model)} — ${fmtExact(mTot)} tokens (${fmtShare(mTot, grandTotal)})">` +
        `<span>${esc(shortModel(m.model))}</span>` +
        `<span class="model-chip-pct">${fmtShare(mTot, grandTotal)}</span>` +
        `</button>`
      );
    }

    patchHtmlIfChanged(bar, chips.join(''), (el) => {
      const allBtn = el.querySelector('[data-model-all]');
      if (allBtn) allBtn.addEventListener('click', clearModelFilter);
      el.querySelectorAll('[data-model-toggle]').forEach((btn) => {
        btn.addEventListener('click', () => toggleModelFilter(btn.dataset.modelToggle));
      });
    });
  }

  function renderKpis(d) {
    const s = activeSummary(d);
    const comb = activeCombinedTotals(d);
    const info = getActiveBreakdown(d);
    const usd = computeModelsUsdSummary(info.models, info.filtered ? state.selectedModels : null);
    const hasFullUsd = usd.hasAnyPriced && !usd.isPartial;
    const subCount = (d.subagents || []).length;
    const btwCount = getSideQuestions(d).length;
    const childSummary = formatChildCounts(subCount, btwCount);
    const pts = getFilteredChartPoints(d);
    const lastPoint = pts.length ? pts[pts.length - 1] : null;

    const usdEl = $('kpi-total-usd');
    if (usdEl) {
      if (hasFullUsd) {
        usdEl.textContent = fmtUsd(usd.totalUsd);
        usdEl.title = usd.savedUsd > 0.0001
          ? `Full estimated USD across all models in scope (cache saved ~${fmtUsd(usd.savedUsd)})`
          : 'Full estimated USD across all models in scope';
        usdEl.classList.remove('hidden');
      } else {
        usdEl.textContent = '';
        usdEl.title = '';
        usdEl.classList.add('hidden');
      }
    }

    if (!info.filtered) {
      // 1. Current Context
      $('kpi-context').textContent = fmtTok(s.currentContext);
      $('kpi-context').title = `Exact: ${fmtExact(s.currentContext)} tokens`;
      const ctxSub = lastPoint
        ? `Peak ${fmtTok(s.peakContext)} · last +${fmtTok(lastPoint.inputTokens)} new / ${fmtTok(lastPoint.outputTokens)} out`
        : `Peak ${fmtTok(s.peakContext)}`;
      $('kpi-context-sub').textContent = ctxSub;

      // 2. Cache Hit Rate
      const cacheEl = $('kpi-cache');
      const rate = s.latestCacheHitRate;
      cacheEl.textContent = fmtPct(rate);
      cacheEl.className = 'kpi-value' + (rate == null ? '' : rate >= 0.8 ? ' good' : rate >= 0.4 ? ' warn' : '');
      $('kpi-cache-sub').textContent = `Overall ${fmtPct(s.overallCacheHitRate)} · ${fmtTok(s.totalCacheRead)} cached`;

      // 3. Cumulative Tokens (respects Main | Combined scope; USD pill shown only when 100% priced)
      const scopeLabel = info.useCombined ? `Combined (+${childSummary})` : 'Main';
      $('kpi-total').textContent = fmtTok(info.total);
      $('kpi-total').title =
        `${scopeLabel} — New: ${fmtExact(info.fresh)} | Cached: ${fmtExact(info.cached)} | Output: ${fmtExact(info.out)}` +
        (hasFullUsd ? ` | Est. ${fmtUsd(usd.totalUsd)}` : '');
      const denom = Math.max(1, info.total);
      const pCache = (info.cached / denom) * 100;
      const pNew = (info.fresh / denom) * 100;
      const pOut = (info.out / denom) * 100;
      $('kpi-token-bar').innerHTML =
        `<span class="seg-cache" style="width:${pCache.toFixed(1)}%"></span>` +
        `<span class="seg-new" style="width:${pNew.toFixed(1)}%"></span>` +
        `<span class="seg-out" style="width:${pOut.toFixed(1)}%"></span>`;
      const scopeNote = info.useCombined
        ? ` · +${childSummary}`
        : (subCount > 0 || btwCount > 0) ? ' · main only' : '';
      $('kpi-total-sub').textContent = `${fmtTok(info.fresh)} new · ${fmtTok(info.out)} out${scopeNote}`;

      // 4. Steps & Health
      if (info.useCombined && comb) {
        $('kpi-steps').textContent = `${comb.totalSteps} steps`;
        const healthParts = [`${comb.toolCallCount} tools`];
        if (subCount > 0) healthParts.push(`${subCount} sub`);
        if (btwCount > 0) healthParts.push(`${btwCount} /btw`);
        if (comb.compactionCount > 0) healthParts.push(`${comb.compactionCount} compact`);
        if (comb.errorCount > 0) healthParts.push(`${comb.errorCount} err`);
        $('kpi-steps-sub').textContent = healthParts.join(' · ');
      } else {
        $('kpi-steps').textContent = `${s.totalSteps} steps`;
        const healthParts = [`${s.userTurns} turns`, `${s.toolCallCount} tools`];
        if (subCount > 0) healthParts.push(`${subCount} sub`);
        if (btwCount > 0) healthParts.push(`${btwCount} /btw`);
        if (s.compactionCount > 0) healthParts.push(`${s.compactionCount} compact`);
        if (s.errorCount > 0) healthParts.push(`${s.errorCount} err`);
        $('kpi-steps-sub').textContent = healthParts.join(' · ');
      }
      return;
    }

    // Filtered KPIs for selected model(s) — includes subagent-only models when in Combined scope.
    const fSteps = getModelFilteredSteps(d);
    let peakCtx = 0;
    for (const p of pts) {
      if ((p.totalContext || 0) > peakCtx) peakCtx = p.totalContext || 0;
    }
    const curCtx = lastPoint ? lastPoint.totalContext : 0;
    const totalIn = info.cached + info.fresh;
    const latestRate = lastPoint ? lastPoint.cacheHitRate : null;
    const overallRate = totalIn > 0 ? info.cached / totalIn : null;

    $('kpi-context').textContent = pts.length ? fmtTok(curCtx) : '—';
    $('kpi-context').title = pts.length ? `Exact: ${fmtExact(curCtx)} tokens (filtered)` : 'No matching steps in main chat';
    $('kpi-context-sub').textContent = lastPoint
      ? `Peak ${fmtTok(peakCtx)} · last +${fmtTok(lastPoint.inputTokens)} new / ${fmtTok(lastPoint.outputTokens)} out`
      : (info.total > 0 ? 'Subagent-only model' : 'Filtered model not in main chat');

    const cacheEl = $('kpi-cache');
    cacheEl.textContent = fmtPct(latestRate ?? overallRate);
    const cacheTone = latestRate ?? overallRate;
    cacheEl.className = 'kpi-value' + (cacheTone == null ? '' : cacheTone >= 0.8 ? ' good' : cacheTone >= 0.4 ? ' warn' : '');
    $('kpi-cache-sub').textContent = `Overall ${fmtPct(overallRate)} · ${fmtTok(info.cached)} cached`;

    $('kpi-total').textContent = fmtTok(info.total);
    $('kpi-total').title =
      `Filtered — New: ${fmtExact(info.fresh)} | Cached: ${fmtExact(info.cached)} | Output: ${fmtExact(info.out)}` +
      (hasFullUsd ? ` | Est. ${fmtUsd(usd.totalUsd)}` : '');
    const denom = Math.max(1, info.total);
    $('kpi-token-bar').innerHTML =
      `<span class="seg-cache" style="width:${((info.cached / denom) * 100).toFixed(1)}%"></span>` +
      `<span class="seg-new" style="width:${((info.fresh / denom) * 100).toFixed(1)}%"></span>` +
      `<span class="seg-out" style="width:${((info.out / denom) * 100).toFixed(1)}%"></span>`;
    $('kpi-total-sub').textContent = `${fmtTok(info.fresh)} new · ${fmtTok(info.out)} out (${fmtShare(info.total, info.scopeTotal)})`;

    if (pts.length === 0 && info.total > 0) {
      let subModelSteps = 0;
      for (const m of info.models) {
        if (state.selectedModels.has(m.model)) subModelSteps += m.steps || 0;
      }
      $('kpi-steps').textContent = `${subModelSteps} model`;
      $('kpi-steps-sub').textContent = `from subagents · ${state.selectedModels.size} model${state.selectedModels.size === 1 ? '' : 's'}`;
      return;
    }

    const modelStepCount = fSteps.filter((st) => st.type === 'PLANNER_RESPONSE').length;
    const cpStepCount = fSteps.filter((st) => st.type === 'CHECKPOINT').length;
    const toolResCount = fSteps.filter((st) => st.type === 'GENERIC').length;
    const errCount = fSteps.filter((st) => st.hasError).length;
    $('kpi-steps').textContent = `${modelStepCount} model`;
    const parts = [`${toolResCount} tools`];
    if (cpStepCount > 0) parts.push(`${cpStepCount} compact`);
    parts.push(`${state.selectedModels.size} model${state.selectedModels.size === 1 ? '' : 's'}`);
    if (errCount > 0) parts.push(`${errCount} err`);
    $('kpi-steps-sub').textContent = parts.join(' · ');
  }

  function subagentModels(sub) {
    if (state.showUndone && Array.isArray(sub?.modelsUsedAll) && sub.modelsUsedAll.length > 0) {
      return sub.modelsUsedAll;
    }
    return sub?.modelsUsed || [];
  }

  function mergeModelsUsed(d) {
    const map = new Map();
    const add = (arr) => {
      for (const m of arr || []) {
        if (!m || !m.model) continue;
        let entry = map.get(m.model);
        if (!entry) {
          entry = { model: m.model, steps: 0, compactions: 0, newInput: 0, cacheRead: 0, output: 0 };
          map.set(m.model, entry);
        }
        entry.steps += m.steps || 0;
        entry.compactions += m.compactions || 0;
        entry.newInput += m.newInput || 0;
        entry.cacheRead += m.cacheRead || 0;
        entry.output += m.output || 0;
      }
    };
    add(activeSummary(d)?.modelsUsed);
    for (const sub of d.subagents || []) {
      add(subagentModels(sub));
    }
    for (const btw of getSideQuestions(d)) {
      add(subagentModels(btw));
    }
    return [...map.values()].sort((a, b) => b.steps - a.steps);
  }

  function getActiveBreakdown(d) {
    const s = activeSummary(d);
    const comb = activeCombinedTotals(d);
    const hasSubs = hasChildSessions(d) && comb;
    const useCombined = hasSubs && state.breakdownScope === 'combined';
    const models = getScopeModels(d);
    const filtered = isModelFiltered();

    let scopeCached = 0;
    let scopeFresh = 0;
    let scopeOut = 0;
    if (useCombined) {
      scopeCached = comb.totalCacheRead || 0;
      scopeFresh = comb.totalNewInput || 0;
      scopeOut = comb.totalOutput || 0;
    } else {
      scopeCached = s.totalCacheRead || 0;
      scopeFresh = s.totalNewInput || 0;
      scopeOut = s.totalOutput || 0;
    }
    const scopeTotal = scopeCached + scopeFresh + scopeOut;

    let cached = scopeCached;
    let fresh = scopeFresh;
    let out = scopeOut;
    if (filtered) {
      cached = 0;
      fresh = 0;
      out = 0;
      for (const m of models) {
        if (!state.selectedModels.has(m.model)) continue;
        cached += m.cacheRead || 0;
        fresh += m.newInput || 0;
        out += m.output || 0;
      }
    }
    const total = cached + fresh + out;
    const pts = getFilteredChartPoints(d);
    const lastPoint = !useCombined && pts.length ? pts[pts.length - 1] : null;
    return {
      hasSubs, useCombined, filtered,
      cached, fresh, out, total,
      scopeCached, scopeFresh, scopeOut, scopeTotal,
      lastPoint, models,
    };
  }

  function renderTokenBreakdown(d) {
    const scopeToggle = $('breakdown-scope-toggle');
    const body = $('token-breakdown-body');
    const info = getActiveBreakdown(d);

    if (info.hasSubs) {
      scopeToggle.classList.remove('hidden');
      const childSummary = formatChildCounts((d.subagents || []).length, getSideQuestions(d).length);
      scopeToggle.querySelectorAll('[data-breakdown-scope]').forEach((btn) => {
        const isComb = btn.dataset.breakdownScope === 'combined';
        if (isComb) btn.textContent = `Combined (+${childSummary})`;
        btn.classList.toggle('active', (isComb && info.useCombined) || (!isComb && !info.useCombined));
      });
    } else {
      scopeToggle.classList.add('hidden');
    }

    const showLast = Boolean(info.lastPoint);
    const lp = info.lastPoint;
    const lastTotal = lp ? (lp.cacheReadTokens + lp.inputTokens + lp.outputTokens) : 0;
    const activeFilter = info.filtered ? state.selectedModels : null;
    const usd = computeModelsUsdSummary(info.models, activeFilter);
    const showUsdCol = usd.hasAnyPriced;
    const lastUsd = lp ? estimateTokensUsd(lp.model, lp.cacheReadTokens, lp.inputTokens, lp.outputTokens) : null;

    const ratesBtn = $('btn-usd-rates');
    if (ratesBtn) {
      ratesBtn.classList.toggle('active', state.ratesOpen);
      ratesBtn.setAttribute('aria-expanded', String(state.ratesOpen));
      ratesBtn.textContent = showUsdCol
        ? `$ Rates (${usd.pricedModels}/${usd.consideredModels})`
        : '$ Rates';
    }

    const filterNote = info.filtered
      ? `<div style="margin-bottom:6px"><span class="filter-indicator-pill">Filtered: ${esc([...state.selectedModels].map(shortModel).join(', '))} (${fmtShare(info.total, info.scopeTotal)} of total)<button class="filter-clear-btn" type="button" data-clear-model-filter title="Clear model filter">×</button></span></div>`
      : '';

    const usdHdr = showUsdCol
      ? `<th class="num">${usd.isPartial ? `Est. USD*<span class="cell-sub-pct">${usd.pricedModels}/${usd.consideredModels} models</span>` : 'Est. USD'}</th>`
      : '';
    const tilde = usd.isPartial ? '~' : '';

    const rowsHtml = `
      ${filterNote}
      <table class="token-table">
        <thead>
          <tr>
            <th>Token Type</th>
            <th class="num">Exact Total</th>
            <th class="num">Share</th>
            ${usdHdr}
            ${showLast ? '<th class="num">Last Step</th>' : ''}
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><span class="token-type-cell"><i class="swatch swatch-cache"></i>Cached Read</span></td>
            <td class="num" style="color:var(--ci-cache)">${fmtExact(info.cached)}</td>
            <td class="num token-share-muted">${fmtShare(info.cached, info.total)}</td>
            ${showUsdCol ? `<td class="num usd-val">${tilde}${fmtUsd(usd.cacheUsd)}</td>` : ''}
            ${showLast ? `<td class="num">${fmtExact(lp.cacheReadTokens)}</td>` : ''}
          </tr>
          <tr>
            <td><span class="token-type-cell"><i class="swatch swatch-new"></i>New Input</span></td>
            <td class="num" style="color:var(--ci-new)">${fmtExact(info.fresh)}</td>
            <td class="num token-share-muted">${fmtShare(info.fresh, info.total)}</td>
            ${showUsdCol ? `<td class="num usd-val">${tilde}${fmtUsd(usd.newUsd)}</td>` : ''}
            ${showLast ? `<td class="num">${fmtExact(lp.inputTokens)}</td>` : ''}
          </tr>
          <tr>
            <td><span class="token-type-cell"><i class="swatch swatch-out"></i>Output</span></td>
            <td class="num" style="color:var(--ci-out)">${fmtExact(info.out)}</td>
            <td class="num token-share-muted">${fmtShare(info.out, info.total)}</td>
            ${showUsdCol ? `<td class="num usd-val">${tilde}${fmtUsd(usd.outUsd)}</td>` : ''}
            ${showLast ? `<td class="num">${fmtExact(lp.outputTokens)}</td>` : ''}
          </tr>
          <tr class="total-row">
            <td><span class="token-type-cell"><i class="swatch swatch-total"></i>Total</span></td>
            <td class="num">${fmtExact(info.total)}</td>
            <td class="num token-share-muted">${info.filtered ? fmtShare(info.total, info.scopeTotal) : '100%'}</td>
            ${showUsdCol ? `<td class="num usd-val" title="${usd.isPartial ? `Partial estimate covering ${fmtShare(usd.pricedTokens, usd.consideredTokens)} of tokens (${usd.pricedModels}/${usd.consideredModels} models)` : 'Estimated total USD based on your configured rates'}">${tilde}${fmtUsd(usd.totalUsd)}</td>` : ''}
            ${showLast ? `<td class="num">${fmtExact(lastTotal)}${lastUsd ? `<span class="cell-sub-pct">${fmtUsd(lastUsd.totalUsd)}</span>` : ''}</td>` : ''}
          </tr>
        </tbody>
      </table>
    `;

    const stripParts = [];
    if (showUsdCol && usd.savedUsd > 0.0001) {
      stripParts.push(`
        <div class="usd-savings-strip">
          <span>Context caching saved est. <strong>${tilde}${fmtUsd(usd.savedUsd)}</strong> vs. uncached input</span>
          <span>${usd.isPartial ? `Across ${usd.pricedModels}/${usd.consideredModels} priced models` : 'Est. from your $/1M rates'}</span>
        </div>
      `);
    }
    if (showUsdCol && usd.isPartial) {
      const missingList = usd.unpricedFamilies.slice(0, 3).join(', ') + (usd.unpricedFamilies.length > 3 ? ` +${usd.unpricedFamilies.length - 3}` : '');
      stripParts.push(`
        <div class="usd-unconfigured-strip">
          <span>*Partial est. covers <strong>${fmtShare(usd.pricedTokens, usd.consideredTokens)}</strong> of tokens — missing rate for ${esc(missingList || 'unconfigured model')}.</span>
          <button class="mini-btn" type="button" data-open-rates="${esc(usd.unpricedFamilies[0] || '')}">Set rate</button>
        </div>
      `);
    } else if (!showUsdCol && info.models.length > 0 && !state.ratesOpen) {
      const missingHint = info.filtered && usd.unpricedFamilies.length > 0
        ? `No $/1M rate set for ${esc(usd.unpricedFamilies.join(', '))}.`
        : 'Set $/1M token rates per model to see estimated USD cost & cache savings.';
      stripParts.push(`
        <div class="usd-unconfigured-strip">
          <span>${missingHint}</span>
          <button class="mini-btn" type="button" data-open-rates="${esc(usd.unpricedFamilies[0] || '')}">Configure $ rates</button>
        </div>
      `);
    }
    const usdStripHtml = stripParts.join('');

    let modelsHtml = '';
    if (info.models.length >= 1) {
      const openModels = state.modelsOpen !== null ? state.modelsOpen : info.models.length > 1;
      let sumCache = 0;
      let sumNew = 0;
      let sumOut = 0;
      let sumAllUsd = 0;
      let anyModelUsd = false;
      for (const m of info.models) {
        sumCache += m.cacheRead || 0;
        sumNew += m.newInput || 0;
        sumOut += m.output || 0;
        const mEst = usd.perModel.get(m.model);
        if (mEst) {
          anyModelUsd = true;
          sumAllUsd += mEst.totalUsd;
        }
      }
      const sumTotal = sumCache + sumNew + sumOut;

      const mRows = info.models.map((m) => {
        const mCache = m.cacheRead || 0;
        const mNew = m.newInput || 0;
        const mOut = m.output || 0;
        const mTot = mCache + mNew + mOut;
        const pctTotal = sumTotal > 0 ? (mTot / sumTotal) * 100 : 0;
        const mEst = usd.perModel.get(m.model);
        const rowCls = info.models.length > 1
          ? ('model-row' + (info.filtered ? (state.selectedModels.has(m.model) ? ' selected' : ' dimmed') : ''))
          : '';
        const clickAttr = info.models.length > 1 ? ` data-model-row="${esc(m.model)}"` : '';
        const famKey = modelRateKey(m.model);
        const usdCell = anyModelUsd
          ? `<td class="num usd-val${mEst ? '' : ' muted'}">${mEst ? `${fmtUsd(mEst.totalUsd)}<span class="cell-sub-pct">${fmtShare(mEst.totalUsd, sumAllUsd)}</span>` : `<button class="mini-btn" type="button" data-open-rates="${esc(famKey)}" title="Set $/1M rate for ${esc(famKey)}">Set</button>`}</td>`
          : '';
        return `
          <tr class="${rowCls}"${clickAttr} title="${info.models.length > 1 ? `Click to filter by ${esc(m.model)}` : esc(m.model)}">
            <td class="model-name-cell">${esc(shortModel(m.model))}</td>
            <td class="num token-share-muted">
              ${fmtExact(m.steps)}
              ${m.compactions > 0 ? `<span class="cell-sub-pct">${m.compactions} compact</span>` : ''}
            </td>
            <td class="num" style="color:var(--ci-cache)">
              ${fmtExact(mCache)}
              <span class="cell-sub-pct">${fmtShare(mCache, sumCache)}</span>
            </td>
            <td class="num" style="color:var(--ci-new)">
              ${fmtExact(mNew)}
              <span class="cell-sub-pct">${fmtShare(mNew, sumNew)}</span>
            </td>
            <td class="num" style="color:var(--ci-out)">
              ${fmtExact(mOut)}
              <span class="cell-sub-pct">${fmtShare(mOut, sumOut)}</span>
            </td>
            <td class="num">
              <strong>${fmtExact(mTot)}</strong>
              <span class="cell-sub-pct">${fmtShare(mTot, sumTotal)}</span>
              <span class="share-bar-track"><span class="share-bar-fill" style="width:${pctTotal.toFixed(1)}%"></span></span>
            </td>
            ${usdCell}
          </tr>
        `;
      }).join('');
      const hint = info.models.length > 1 ? ' · click a row to filter' : '';
      modelsHtml = `
        <details class="model-breakdown-details" data-models-details ${openModels ? 'open' : ''}>
          <summary>By Model (${info.models.length} model${info.models.length === 1 ? '' : 's'}${hint})</summary>
          <div class="model-table-wrap">
            <table class="token-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th class="num">Steps</th>
                  <th class="num">Cached<span class="cell-sub-pct">% of cached</span></th>
                  <th class="num">New<span class="cell-sub-pct">% of new</span></th>
                  <th class="num">Out<span class="cell-sub-pct">% of out</span></th>
                  <th class="num">Total<span class="cell-sub-pct">% of all</span></th>
                  ${anyModelUsd ? '<th class="num">Est. USD<span class="cell-sub-pct">% of cost</span></th>' : ''}
                </tr>
              </thead>
              <tbody>${mRows}</tbody>
            </table>
          </div>
        </details>
      `;
    }

    patchHtmlIfChanged(body, rowsHtml + usdStripHtml + modelsHtml, (el) => {
      const det = el.querySelector('[data-models-details]');
      if (det) {
        det.addEventListener('toggle', () => {
          state.modelsOpen = det.open;
        });
      }
      el.querySelectorAll('[data-model-row]').forEach((row) => {
        row.addEventListener('click', () => toggleModelFilter(row.dataset.modelRow));
      });
      el.querySelectorAll('[data-clear-model-filter]').forEach((btn) => {
        btn.addEventListener('click', clearModelFilter);
      });
      el.querySelectorAll('[data-open-rates]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          toggleRatesEditor(true, btn.dataset.openRates || '');
        });
      });
    });
  }

  function collectRateKeys(d) {
    const activeKeys = new Set();
    const addModels = (arr) => {
      for (const m of arr || []) {
        if (m && m.model && m.model !== 'unknown') activeKeys.add(modelRateKey(m.model));
      }
    };
    addModels(d?.summaryAll?.modelsUsed || d?.summary?.modelsUsed);
    for (const sub of d?.subagents || []) addModels(sub.modelsUsedAll || sub.modelsUsed);
    for (const btw of getSideQuestions(d)) addModels(btw.modelsUsedAll || btw.modelsUsed);
    addModels(state.allChatsData?.summary?.modelsUsed);
    const savedKeys = Object.keys(state.usdRates?.models || {});
    const allKeys = [...new Set([...activeKeys, ...savedKeys])];
    return { activeKeys, allKeys };
  }

  function toggleRatesEditor(forceState = null, focusKey = '') {
    state.ratesOpen = forceState === null ? !state.ratesOpen : Boolean(forceState);
    renderRatesEditor(state.data, focusKey, 'rates-editor-panel');
    if (state.data) renderTokenBreakdown(state.data);
  }

  function toggleAllRatesEditor(forceState = null, focusKey = '') {
    state.allRatesOpen = forceState === null ? !state.allRatesOpen : Boolean(forceState);
    renderRatesEditor(state.data, focusKey, 'all-rates-editor-panel');
    if (state.allChatsData) renderAllChats();
  }

  async function triggerRatesRefresh() {
    if (state.ratesRefreshStatus === 'starting' || state.ratesRefreshStatus === 'running') return;
    state.ratesRefreshStatus = 'starting';
    state.ratesRefreshError = '';
    state.ratesRefreshBaselineKey = state.ratesStatKey;
    if (state.ratesOpen) renderRatesEditor(state.data, '', 'rates-editor-panel');
    if (state.allRatesOpen) renderRatesEditor(state.data, '', 'all-rates-editor-panel');

    try {
      const res = await postJson('/api/rates/refresh', {});
      if (res && res.ok) {
        state.ratesRefreshStatus = 'running';
        state.ratesRefreshConvId = res.conversationId || '';
      } else {
        state.ratesRefreshStatus = 'error';
        state.ratesRefreshError = res?.error || 'Could not launch refresh chat';
      }
    } catch (err) {
      state.ratesRefreshStatus = 'error';
      state.ratesRefreshError = err?.message || 'Could not reach /api/rates/refresh';
    }

    if (state.ratesOpen && !isEditingRateInput()) {
      renderRatesEditor(state.data, '', 'rates-editor-panel');
    }
    if (state.allRatesOpen && !isEditingRateInput()) {
      renderRatesEditor(state.data, '', 'all-rates-editor-panel');
    }
  }

  function notifyRatesChanged() {
    state.ratesVersion++;
    if (state.data) {
      renderKpis(state.data);
      renderTokenBreakdown(state.data);
      renderCompactions(state.data);
      renderSubagents(state.data);
      renderSteps(state.data);
    }
    if (state.allChatsData) {
      renderAllChats();
    }
  }

  function renderRatesEditor(d, focusKey = '', panelId = 'rates-editor-panel') {
    const panel = $(panelId);
    if (!panel) return;
    const isAllPanel = panelId === 'all-rates-editor-panel';
    const isOpen = isAllPanel ? state.allRatesOpen : state.ratesOpen;
    if (!isOpen) {
      panel.classList.add('hidden');
      panel.innerHTML = '';
      return;
    }

    panel.classList.remove('hidden');
    const { activeKeys, allKeys } = collectRateKeys(d);
    const fb = state.usdRates.fallback || {};

    const rows = allKeys.map((key) => {
      const r = state.usdRates.models[key] || {};
      const inChat = activeKeys.has(key);
      const hasSaved = isValidRateEntry(state.usdRates.models[key]);
      const fresh = formatRateFreshness(r);
      return `
        <div class="rate-model-cell">
          <span class="rate-model-label" title="${esc(key)}${inChat ? ' (discovered)' : ' (saved)'}">${esc(key)}${inChat ? '' : ' ·'}</span>
          <span class="rate-freshness" data-rate-freshness="${esc(key)}" title="${esc(fresh.title)}">${esc(fresh.short)}</span>
        </div>
        <input class="rate-input" type="number" step="any" min="0" placeholder="—" value="${r.cache != null ? r.cache : ''}" data-rate-key="${esc(key)}" data-rate-field="cache" aria-label="${esc(key)} cached USD per 1M" />
        <input class="rate-input" type="number" step="any" min="0" placeholder="—" value="${r.new != null ? r.new : ''}" data-rate-key="${esc(key)}" data-rate-field="new" aria-label="${esc(key)} new input USD per 1M" />
        <input class="rate-input" type="number" step="any" min="0" placeholder="—" value="${r.out != null ? r.out : ''}" data-rate-key="${esc(key)}" data-rate-field="out" aria-label="${esc(key)} output USD per 1M" />
        <button class="mini-btn" type="button" data-clear-rate="${esc(key)}" title="Clear rate" ${hasSaved ? '' : 'style="visibility:hidden"'}>×</button>
      `;
    }).join('');

    const badge = syncBadgeMeta();
    const isBusy = state.ratesRefreshStatus === 'starting' || state.ratesRefreshStatus === 'running';
    const refreshBtnLabel = state.ratesRefreshStatus === 'starting'
      ? 'Starting…'
      : state.ratesRefreshStatus === 'running'
        ? 'Refreshing…'
        : '↻ Refresh prices';
    const viewChatBtn = state.ratesRefreshConvId
      ? `<button class="mini-btn" type="button" data-open-refresh-conv>View chat</button>`
      : '';
    let refreshFooterHtml = '';
    if (state.ratesRefreshStatus === 'starting') {
      refreshFooterHtml = `<div class="rates-skill-tip"><span>Launching a fresh isolated Flash chat…</span></div>`;
    } else if (state.ratesRefreshStatus === 'running') {
      refreshFooterHtml = `<div class="rates-skill-tip"><span>Refreshing official prices in a fresh Flash chat — UI updates automatically when done.</span>${viewChatBtn}</div>`;
    } else if (state.ratesRefreshStatus === 'updated') {
      refreshFooterHtml = `<div class="rates-skill-tip success"><span>Official prices refreshed and synced from disk.</span>${viewChatBtn}</div>`;
    } else if (state.ratesRefreshStatus === 'error') {
      refreshFooterHtml = `<div class="rates-skill-tip error"><span>${esc(state.ratesRefreshError)} — you can also run <code>/chat-inspector-rates</code> in a fresh chat.</span></div>`;
    } else {
      refreshFooterHtml = `<div class="rates-skill-tip"><span>Click <strong>↻ Refresh prices</strong> to update official rates in a fresh Flash chat (zero context overhead here), or run <code>/chat-inspector-rates</code>.</span></div>`;
    }

    panel.innerHTML = `
      <div class="rates-panel-head">
        <div>
          <div class="rates-panel-title-row">
            <span class="rates-panel-title">Model USD Rates ($ per 1M tokens)</span>
            <span class="rates-sync-badge ${badge.cls}" title="${esc(badge.title)}">${esc(badge.label)}</span>
          </div>
          <div class="rates-hint">Grouped by model family (low/med/high/xhigh). Cached in sidecar data across restarts.</div>
        </div>
        <div class="rates-panel-actions">
          <button class="mini-btn" type="button" data-refresh-rates ${isBusy ? 'disabled' : ''} title="Launch a fresh isolated Flash conversation to update official vendor prices (zero context overhead on this chat)">${refreshBtnLabel}</button>
          <button class="mini-btn" type="button" data-close-rates>Done</button>
        </div>
      </div>
      ${allKeys.length > 0 ? `
        <div class="rates-grid">
          <span class="rates-grid-hdr">Model Family</span>
          <span class="rates-grid-hdr num" style="color:var(--ci-cache)">Cached</span>
          <span class="rates-grid-hdr num" style="color:var(--ci-new)">New</span>
          <span class="rates-grid-hdr num" style="color:var(--ci-out)">Out</span>
          <span></span>
          ${rows}
        </div>
      ` : '<div class="muted-note">Models will appear here automatically once a model step is logged.</div>'}
      <div class="rates-fallback-row">
        <label class="rates-check">
          <input type="checkbox" data-chk-fallback ${state.usdRates.useFallback ? 'checked' : ''} />
          <span>Fallback rate for unconfigured models ($/1M)</span>
        </label>
        <div class="rates-grid" style="grid-template-columns:repeat(3, minmax(54px, 70px));margin-left:auto">
          <input class="rate-input" type="number" step="any" min="0" placeholder="Cache" value="${fb.cache != null ? fb.cache : ''}" data-fb-field="cache" ${state.usdRates.useFallback ? '' : 'disabled'} />
          <input class="rate-input" type="number" step="any" min="0" placeholder="New" value="${fb.new != null ? fb.new : ''}" data-fb-field="new" ${state.usdRates.useFallback ? '' : 'disabled'} />
          <input class="rate-input" type="number" step="any" min="0" placeholder="Out" value="${fb.out != null ? fb.out : ''}" data-fb-field="out" ${state.usdRates.useFallback ? '' : 'disabled'} />
        </div>
      </div>
      ${refreshFooterHtml}
    `;

    panel.querySelector('[data-refresh-rates]')?.addEventListener('click', () => {
      triggerRatesRefresh();
    });

    panel.querySelector('[data-open-refresh-conv]')?.addEventListener('click', () => {
      if (state.ratesRefreshConvId && window.sidecar?.ui?.toggleConversation) {
        window.sidecar.ui.toggleConversation(state.ratesRefreshConvId);
      }
    });

    panel.querySelector('[data-close-rates]')?.addEventListener('click', () => {
      if (state.ratesSaveTimer) persistRatesToDisk(true);
      if (isAllPanel) toggleAllRatesEditor(false);
      else toggleRatesEditor(false);
    });

    panel.querySelectorAll('[data-rate-key]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const key = inp.dataset.rateKey;
        const field = inp.dataset.rateField;
        const val = parseRateNum(inp.value);
        const entry = state.usdRates.models[key] || { cache: null, new: null, out: null };
        entry[field] = val;
        if (isValidRateEntry(entry)) {
          entry.updatedAt = new Date().toISOString();
          entry.source = 'manual';
          state.usdRates.models[key] = entry;
        } else {
          delete state.usdRates.models[key];
        }
        persistRatesToDisk(false);
        const clrBtn = panel.querySelector(`[data-clear-rate="${CSS.escape(key)}"]`);
        if (clrBtn) clrBtn.style.visibility = isValidRateEntry(state.usdRates.models[key]) ? 'visible' : 'hidden';
        const freshEl = panel.querySelector(`[data-rate-freshness="${CSS.escape(key)}"]`);
        if (freshEl) {
          const fresh = formatRateFreshness(state.usdRates.models[key]);
          freshEl.textContent = fresh.short;
          freshEl.title = fresh.title;
        }
        notifyRatesChanged();
      });
    });

    panel.querySelectorAll('[data-clear-rate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        delete state.usdRates.models[btn.dataset.clearRate];
        persistRatesToDisk(true);
        renderRatesEditor(state.data, '', panelId);
        notifyRatesChanged();
      });
    });

    const fbChk = panel.querySelector('[data-chk-fallback]');
    if (fbChk) {
      fbChk.addEventListener('change', () => {
        state.usdRates.useFallback = fbChk.checked;
        panel.querySelectorAll('[data-fb-field]').forEach((el) => { el.disabled = !fbChk.checked; });
        persistRatesToDisk(true);
        notifyRatesChanged();
      });
    }

    panel.querySelectorAll('[data-fb-field]').forEach((inp) => {
      inp.addEventListener('input', () => {
        state.usdRates.fallback[inp.dataset.fbField] = parseRateNum(inp.value);
        persistRatesToDisk(false);
        notifyRatesChanged();
      });
    });

    if (focusKey) {
      const target = panel.querySelector(`[data-rate-key="${CSS.escape(focusKey)}"][data-rate-field="new"]`);
      if (target) {
        target.focus();
        target.select();
      }
    }
  }

  // ---------- Interactive Zoomable Timeline Chart ----------
  function parsePointTimestamps(points) {
    const n = points.length;
    const ts = new Array(n);
    let firstValid = -1;
    let lastValid = -1;
    for (let i = 0; i < n; i++) {
      const t = points[i].createdAt ? Date.parse(points[i].createdAt) : NaN;
      if (Number.isFinite(t)) {
        ts[i] = t;
        if (firstValid === -1) firstValid = i;
        lastValid = i;
      } else {
        ts[i] = NaN;
      }
    }
    if (firstValid === -1) {
      for (let i = 0; i < n; i++) ts[i] = i * 1000;
      return { ts, hasRealTime: false };
    }
    // Fill any missing timestamps by linear interpolation or clamping.
    for (let i = 0; i < firstValid; i++) ts[i] = ts[firstValid];
    for (let i = lastValid + 1; i < n; i++) ts[i] = ts[lastValid];
    let prev = firstValid;
    for (let i = firstValid + 1; i <= lastValid; i++) {
      if (Number.isFinite(ts[i])) {
        if (i - prev > 1) {
          const step = (ts[i] - ts[prev]) / (i - prev);
          for (let j = prev + 1; j < i; j++) ts[j] = ts[prev] + step * (j - prev);
        }
        prev = i;
      }
    }
    return { ts, hasRealTime: ts[n - 1] > ts[0] };
  }

  function pointNormX(i, n, axis, ts, tMin, tSpan) {
    if (axis === 'time' && tSpan > 0) {
      return (ts[i] - tMin) / tSpan;
    }
    return (i + 0.5) / Math.max(1, n);
  }

  function compactionNormX(cp, points, n, axis, ts, tMin, tSpan) {
    if (axis === 'time' && tSpan > 0) {
      const ct = cp.createdAt ? Date.parse(cp.createdAt) : NaN;
      if (Number.isFinite(ct)) {
        return Math.max(0, Math.min(1, (ct - tMin) / tSpan));
      }
    }
    if (Number.isInteger(cp.lineIndex)) {
      const exactIdx = points.findIndex((p) => p.lineIndex === cp.lineIndex);
      if (exactIdx !== -1) {
        if (axis === 'time' && tSpan > 0) {
          return (ts[exactIdx] - tMin) / tSpan;
        }
        return (exactIdx + 1) / Math.max(1, n);
      }
    }
    let posIdx = points.findIndex((p) => p.stepIndex > cp.stepIndex);
    if (posIdx === -1) posIdx = n;
    if (axis === 'time' && tSpan > 0) {
      const refIdx = Math.min(n - 1, Math.max(0, posIdx));
      return (ts[refIdx] - tMin) / tSpan;
    }
    return posIdx / Math.max(1, n);
  }

  function getFilteredCompactions(d) {
    return (d?.compactions || []).filter(
      (cp) => (state.showUndone || !cp.undone) && (!isModelFiltered() || (cp.model && state.selectedModels.has(cp.model)))
    );
  }

  function computePresetView(d, preset) {
    const points = getFilteredChartPoints(d);
    const n = points.length;
    if (n <= 1 || preset === 'all') return { start: 0, end: 1 };

    const { ts, hasRealTime } = parsePointTimestamps(points);
    const axis = state.chartAxis === 'time' && hasRealTime ? 'time' : 'steps';
    const tMin = ts[0];
    const tSpan = Math.max(1, ts[n - 1] - tMin);

    let startIdx = 0;
    if (preset === 'last100') {
      startIdx = Math.max(0, n - 100);
    } else if (preset === 'last50') {
      startIdx = Math.max(0, n - 50);
    } else if (preset === 'sinceCompact') {
      const cps = getFilteredCompactions(d);
      if (cps.length > 0) {
        const lastCp = cps[cps.length - 1];
        const exactIdx = Number.isInteger(lastCp.lineIndex)
          ? points.findIndex((p) => p.lineIndex === lastCp.lineIndex)
          : -1;
        const idx = exactIdx !== -1 ? exactIdx : points.findIndex((p) => p.stepIndex > lastCp.stepIndex);
        startIdx = idx > 0 ? Math.max(0, idx - 1) : Math.max(0, n - 25);
      }
    }
    if (startIdx <= 0) return { start: 0, end: 1 };

    const start = axis === 'time'
      ? Math.max(0, (ts[startIdx] - tMin) / tSpan - 0.01)
      : startIdx / n;
    return { start: Math.min(0.98, start), end: 1 };
  }

  function applyChartView(start, end, preset = 'custom') {
    const n = getFilteredChartPoints(state.data).length || 1;
    const minSpan = Math.min(1, Math.max(0.004, 6 / Math.max(6, n)));
    let s = Number.isFinite(start) ? start : 0;
    let e = Number.isFinite(end) ? end : 1;
    if (e - s < minSpan) {
      const mid = (s + e) / 2;
      s = mid - minSpan / 2;
      e = mid + minSpan / 2;
    }
    if (s < 0) { e = Math.min(1, e - s); s = 0; }
    if (e > 1) { s = Math.max(0, s - (e - 1)); e = 1; }
    if (s <= 0.002 && e >= 0.998) {
      s = 0;
      e = 1;
      if (preset === 'custom') preset = 'all';
    }
    state.chartView = { start: s, end: e };
    state.chartPreset = preset;
    if (state.data) renderChart(state.data);
  }

  function zoomChart(factor, anchorFrac = 0.5) {
    const { start, end } = state.chartView;
    const span = end - start;
    const nextSpan = Math.min(1, span * factor);
    const anchor = start + span * anchorFrac;
    const nextStart = anchor - nextSpan * anchorFrac;
    const nextEnd = nextStart + nextSpan;
    applyChartView(nextStart, nextEnd, nextSpan >= 0.998 ? 'all' : 'custom');
  }

  function visibleValue(p) {
    let v = 0;
    if (state.chartSeries.cache) v += p.cacheReadTokens || 0;
    if (state.chartSeries.new) v += p.inputTokens || 0;
    if (state.chartSeries.out) v += p.outputTokens || 0;
    return v;
  }

  function renderChart(d) {
    const svg = $('context-chart');
    const emptyEl = $('chart-empty');
    const toolbar = $('chart-toolbar');
    const metaStrip = $('chart-meta-strip');
    const minimapWrap = $('minimap-wrap');
    const tooltip = $('chart-tooltip');
    const points = getFilteredChartPoints(d);
    const compactions = getFilteredCompactions(d);

    // Update legend & preset button UI state
    $('chart-legend').querySelectorAll('[data-series]').forEach((btn) => {
      const on = Boolean(state.chartSeries[btn.dataset.series]);
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    });
    const compactBtn = $('btn-preset-compact');
    if (compactBtn) compactBtn.classList.toggle('hidden', compactions.length === 0);

    if (points.length === 0) {
      chartCtx = null;
      svg.innerHTML = '';
      svg.classList.add('hidden');
      toolbar.classList.add('hidden');
      metaStrip.classList.add('hidden');
      minimapWrap.classList.add('hidden');
      tooltip.classList.add('hidden');
      emptyEl.textContent = isModelFiltered()
        ? 'No model steps in this conversation match the active model filter.'
        : 'No model steps recorded yet.';
      emptyEl.classList.remove('hidden');
      return;
    }

    svg.classList.remove('hidden');
    toolbar.classList.remove('hidden');
    emptyEl.classList.add('hidden');

    // Sync preset window if tracking live preset
    if (state.chartPreset !== 'custom') {
      state.chartView = computePresetView(d, state.chartPreset);
    }

    const n = points.length;
    const { ts, hasRealTime } = parsePointTimestamps(points);
    const axis = state.chartAxis === 'time' && hasRealTime ? 'time' : 'steps';
    const tMin = ts[0];
    const tMax = ts[n - 1];
    const tSpan = Math.max(1, tMax - tMin);

    const viewStart = Math.max(0, Math.min(0.996, state.chartView.start));
    const viewEnd = Math.max(viewStart + 0.004, Math.min(1, state.chartView.end));
    const viewSpan = viewEnd - viewStart;
    const isZoomed = viewSpan < 0.996;

    // Update toolbar active states
    toolbar.querySelectorAll('[data-chart-preset]').forEach((btn) => {
      btn.classList.toggle('active', state.chartPreset === btn.dataset.chartPreset);
    });
    toolbar.querySelectorAll('[data-chart-axis]').forEach((btn) => {
      btn.classList.toggle('active', state.chartAxis === btn.dataset.chartAxis);
    });
    $('btn-zoom-reset').classList.toggle('hidden', !isZoomed);
    svg.classList.toggle('can-pan', isZoomed);

    // Measure actual pixel width for crisp 1:1 rendering
    const wrapW = $('chart-wrap').clientWidth || 520;
    const W = Math.max(300, Math.round(wrapW));
    const H = 174;
    const padL = 44;
    const padR = 12;
    const padT = 24;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    // Collect visible point indices
    const visibleIndices = [];
    for (let i = 0; i < n; i++) {
      const u = pointNormX(i, n, axis, ts, tMin, tSpan);
      if (u >= viewStart - 0.002 && u <= viewEnd + 0.002) {
        visibleIndices.push(i);
      }
    }
    if (visibleIndices.length === 0) {
      // Ensure at least nearest point is included
      const mid = (viewStart + viewEnd) / 2;
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < n; i++) {
        const dist = Math.abs(pointNormX(i, n, axis, ts, tMin, tSpan) - mid);
        if (dist < bestDist) { bestDist = dist; best = i; }
      }
      visibleIndices.push(best);
    }

    // Dynamic Y-axis scaling based on enabled series in the visible window
    let maxVal = 0;
    let visibleSwitches = 0;
    for (const idx of visibleIndices) {
      const v = visibleValue(points[idx]);
      if (v > maxVal) maxVal = v;
      if (points[idx].modelChanged) visibleSwitches++;
    }
    maxVal = Math.max(100, maxVal);
    const yOf = (v) => padT + plotH - (v / maxVal) * plotH;
    const xOfNorm = (u) => padL + ((u - viewStart) / viewSpan) * plotW;

    const parts = [];

    // Clip path for bars inside plot region
    parts.push(
      `<defs><clipPath id="ci-plot-clip"><rect x="${padL}" y="${padT - 2}" width="${plotW}" height="${plotH + 4}" /></clipPath></defs>`
    );

    // Horizontal gridlines (0%, 50%, 100%)
    for (const frac of [0, 0.5, 1]) {
      const val = maxVal * frac;
      const y = yOf(val);
      parts.push(
        `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--ci-line)" stroke-width="1" />`
      );
      parts.push(
        `<text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="var(--ci-fg-muted)" font-size="9.5" font-family="var(--ci-font-mono)">${esc(fmtTok(val))}</text>`
      );
    }

    // X-axis timeline ticks (4 to 6 clean ticks based on width)
    const tickCount = Math.max(3, Math.min(6, Math.floor(plotW / 82) + 1));
    const visStartMs = axis === 'time' ? (tMin + viewStart * tSpan) : ts[visibleIndices[0]];
    const visEndMs = axis === 'time' ? (tMin + viewEnd * tSpan) : ts[visibleIndices[visibleIndices.length - 1]];
    const visTimeSpan = Math.max(0, visEndMs - visStartMs);
    const multiDay = new Date(visStartMs).toDateString() !== new Date(visEndMs).toDateString();
    const showSeconds = visTimeSpan < 10 * 60 * 1000;

    for (let t = 0; t < tickCount; t++) {
      const frac = tickCount === 1 ? 0 : t / (tickCount - 1);
      const u = viewStart + frac * viewSpan;
      const x = padL + frac * plotW;
      const anchor = t === 0 ? 'start' : t === tickCount - 1 ? 'end' : 'middle';

      let tickMs;
      let stepLabel = '';
      if (axis === 'time') {
        tickMs = tMin + u * tSpan;
      } else {
        const approxIdx = Math.min(n - 1, Math.max(0, Math.round(u * n - 0.5)));
        tickMs = ts[approxIdx];
        stepLabel = `#${points[approxIdx].stepIndex}`;
      }

      if (t > 0 && t < tickCount - 1) {
        parts.push(
          `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="var(--ci-line)" stroke-width="1" stroke-dasharray="2 3" opacity="0.55" />`
        );
      }
      parts.push(
        `<line x1="${x.toFixed(1)}" y1="${padT + plotH}" x2="${x.toFixed(1)}" y2="${padT + plotH + 4}" stroke="var(--ci-line)" stroke-width="1" />`
      );
      const timeStr = hasRealTime ? fmtTickTime(tickMs, multiDay, showSeconds) : stepLabel;
      parts.push(
        `<text x="${x.toFixed(1)}" y="${(padT + plotH + 14).toFixed(1)}" text-anchor="${anchor}" fill="var(--ci-fg-2)" font-size="9.5" font-family="var(--ci-font-mono)">${esc(timeStr)}</text>`
      );
      if (hasRealTime && stepLabel) {
        parts.push(
          `<text x="${x.toFixed(1)}" y="${(padT + plotH + 25).toFixed(1)}" text-anchor="${anchor}" fill="var(--ci-fg-muted)" font-size="8.5" font-family="var(--ci-font-mono)">${esc(stepLabel)}</text>`
        );
      }
    }

    // Stacked bars (adaptive visual bucketing for mega-chats so bars never smear/overlap)
    const barParts = [];
    const maxCols = Math.max(40, Math.floor(plotW / 2.4));
    const useBucketing = visibleIndices.length > maxCols;
    const renderItems = [];

    if (!useBucketing) {
      const visCount = Math.max(1, visibleIndices.length);
      const rawSlot = axis === 'steps'
        ? plotW / Math.max(1, n * viewSpan)
        : plotW / Math.max(1, visCount);
      const barW = Math.max(1.5, Math.min(24, rawSlot * 0.78));
      for (const idx of visibleIndices) {
        const p = points[idx];
        const cx = xOfNorm(pointNormX(idx, n, axis, ts, tMin, tSpan));
        renderItems.push({ cx, barW, p });
      }
    } else {
      const bucketCount = maxCols;
      const buckets = new Array(bucketCount).fill(null);
      for (const idx of visibleIndices) {
        const u = pointNormX(idx, n, axis, ts, tMin, tSpan);
        const rel = (u - viewStart) / viewSpan;
        const b = Math.min(bucketCount - 1, Math.max(0, Math.floor(rel * bucketCount)));
        const p = points[idx];
        const val = visibleValue(p);
        const cur = buckets[b];
        const preferNew = !cur
          || (p.isCompaction && !cur.p.isCompaction)
          || ((Boolean(p.isCompaction) === Boolean(cur.p.isCompaction)) && val >= cur.val);
        if (preferNew) {
          buckets[b] = { p, val };
        }
      }
      const colW = plotW / bucketCount;
      const barW = Math.max(1.4, colW * 0.86);
      for (let b = 0; b < bucketCount; b++) {
        if (!buckets[b]) continue;
        const cx = padL + (b + 0.5) * colW;
        renderItems.push({ cx, barW, p: buckets[b].p });
      }
    }

    const showCache = state.chartSeries.cache;
    const showNew = state.chartSeries.new;
    const showOut = state.chartSeries.out;

    for (const { cx, barW, p } of renderItems) {
      const x = cx - barW / 2;
      const hCache = showCache ? ((p.cacheReadTokens || 0) / maxVal) * plotH : 0;
      const hNew = showNew ? ((p.inputTokens || 0) / maxVal) * plotH : 0;
      const hOut = showOut ? ((p.outputTokens || 0) / maxVal) * plotH : 0;

      const yCache = padT + plotH - hCache;
      const yNew = yCache - hNew;
      const yOut = yNew - hOut;
      const opAttr = p.undone ? ' opacity="0.34"' : '';

      if (hCache > 0.35) {
        barParts.push(`<rect x="${x.toFixed(1)}" y="${yCache.toFixed(1)}" width="${barW.toFixed(1)}" height="${hCache.toFixed(1)}" fill="var(--ci-cache)" rx="${barW >= 4 ? 1 : 0}"${opAttr} />`);
      }
      if (hNew > 0.35) {
        barParts.push(`<rect x="${x.toFixed(1)}" y="${yNew.toFixed(1)}" width="${barW.toFixed(1)}" height="${hNew.toFixed(1)}" fill="var(--ci-new)" rx="${barW >= 4 ? 1 : 0}"${opAttr} />`);
      }
      if (hOut > 0.35) {
        barParts.push(`<rect x="${x.toFixed(1)}" y="${yOut.toFixed(1)}" width="${barW.toFixed(1)}" height="${hOut.toFixed(1)}" fill="var(--ci-out)" rx="${barW >= 4 ? 1 : 0}"${opAttr} />`);
      }
      const totalH = hCache + hNew + hOut;
      if (p.isCompaction && totalH > 0.35) {
        const yTop = padT + plotH - totalH;
        const rx = barW >= 4 ? 1 : 0;
        barParts.push(
          `<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${totalH.toFixed(1)}" fill="none" stroke="var(--ci-cp)" stroke-width="1.25" rx="${rx}"${opAttr} />`
        );
        const capH = 2.5;
        const capY = Math.max(padT - 1, yTop - capH);
        barParts.push(
          `<rect x="${(x - 0.5).toFixed(1)}" y="${capY.toFixed(1)}" width="${(barW + 1).toFixed(1)}" height="${capH}" fill="var(--ci-cp)" rx="0.8"${opAttr} />`
        );
      }
    }
    parts.push(`<g clip-path="url(#ci-plot-clip)">${barParts.join('')}</g>`);

    // Model-switch markers: only render along baseline when sparse (<= 16 visible) so they never clutter mega-chats
    if (visibleSwitches > 0 && visibleSwitches <= 16) {
      const baseY = padT + plotH - 3;
      for (const idx of visibleIndices) {
        if (!points[idx].modelChanged) continue;
        const cx = xOfNorm(pointNormX(idx, n, axis, ts, tMin, tSpan));
        if (cx < padL || cx > W - padR) continue;
        parts.push(
          `<polygon points="${cx.toFixed(1)},${(baseY - 4).toFixed(1)} ${(cx + 3.2).toFixed(1)},${baseY.toFixed(1)} ${cx.toFixed(1)},${(baseY + 4).toFixed(1)} ${(cx - 3.2).toFixed(1)},${baseY.toFixed(1)}" fill="var(--ci-out)" stroke="var(--ci-surface)" stroke-width="0.8" />`
        );
      }
    }

    // Compaction markers with smart collision avoidance on top labels
    if (state.chartSeries.cp) {
      let lastLabelX = [-999, -999];
      compactions.forEach((cp) => {
        const u = compactionNormX(cp, points, n, axis, ts, tMin, tSpan);
        if (u < viewStart || u > viewEnd) return;
        const x = xOfNorm(u);
        const label = cp.savedTokens != null && cp.savedTokens > 0 ? `-${fmtTok(cp.savedTokens)}` : 'compact';
        parts.push(
          `<line x1="${x.toFixed(1)}" y1="${padT - 3}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="var(--ci-cp)" stroke-width="1.5" stroke-dasharray="3 2" />`
        );
        const lx = Math.min(W - padR - 18, Math.max(padL + 18, x));
        let row = -1;
        if (lx - lastLabelX[0] >= 44) row = 0;
        else if (lx - lastLabelX[1] >= 44) row = 1;
        if (row !== -1) {
          lastLabelX[row] = lx;
          const ly = row === 0 ? padT - 13 : padT - 4;
          parts.push(
            `<text x="${lx.toFixed(1)}" y="${ly}" text-anchor="middle" fill="var(--ci-cp)" font-size="9" font-weight="600" font-family="var(--ci-font-mono)">${esc(label)}</text>`
          );
        }
      });
    }

    // Undo / Rewind boundary markers when Show Undone is active
    if (state.showUndone && (d.rewinds || []).length > 0) {
      for (const rw of d.rewinds) {
        let u;
        if (axis === 'time' && tSpan > 0 && rw.createdAt) {
          const rt = Date.parse(rw.createdAt);
          u = Number.isFinite(rt) ? Math.max(0, Math.min(1, (rt - tMin) / tSpan)) : NaN;
        } else {
          let posIdx = points.findIndex((p) => Number.isInteger(p.lineIndex) && p.lineIndex >= rw.lineIndex);
          if (posIdx === -1) posIdx = n;
          u = posIdx / Math.max(1, n);
        }
        if (!Number.isFinite(u) || u < viewStart || u > viewEnd) continue;
        const x = xOfNorm(u);
        parts.push(
          `<line x1="${x.toFixed(1)}" y1="${padT - 3}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="var(--ci-sys)" stroke-width="1.5" stroke-dasharray="2 2" />`
        );
        const lx = Math.min(W - padR - 18, Math.max(padL + 18, x));
        parts.push(
          `<text x="${lx.toFixed(1)}" y="${padT - 4}" text-anchor="middle" fill="var(--ci-sys)" font-size="8.5" font-weight="600" font-family="var(--ci-font-mono)">undo</text>`
        );
      }
    }

    // Crosshair group (updated dynamically on pointermove)
    parts.push(
      `<g id="ci-crosshair" class="hidden" pointer-events="none">` +
      `<line id="ci-crosshair-line" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="var(--ci-fg-muted)" stroke-width="1" stroke-dasharray="2 2" />` +
      `<circle id="ci-crosshair-dot" cx="0" cy="0" r="3.5" fill="var(--ci-primary)" stroke="var(--ci-surface)" stroke-width="1.5" />` +
      `</g>`
    );

    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.innerHTML = parts.join('');

    // Meta strip (visible slice summary + model-switch notice when dense)
    const firstP = points[visibleIndices[0]];
    const lastP = points[visibleIndices[visibleIndices.length - 1]];
    let totalCpBars = 0;
    for (const p of points) {
      if (p.isCompaction) totalCpBars++;
    }
    let visCpBars = 0;
    for (const idx of visibleIndices) {
      if (points[idx].isCompaction) visCpBars++;
    }
    const cpSuffix = totalCpBars > 0
      ? (visibleIndices.length === n ? ` (incl. ${totalCpBars} compact)` : ` (incl. ${visCpBars}/${totalCpBars} compact)`)
      : '';
    const rangeLeft = `Showing ${visibleIndices.length} of ${n} ${totalCpBars > 0 ? 'steps' : 'model steps'}${cpSuffix} (#${firstP.stepIndex}–#${lastP.stepIndex})`;
    const rangeRightParts = [];
    if (hasRealTime) {
      rangeRightParts.push(`${fmtTickTime(visStartMs, multiDay, false)} → ${fmtTickTime(visEndMs, multiDay, false)}`);
    }
    if (visibleSwitches > 16) {
      rangeRightParts.push(`${visibleSwitches} model switches`);
    }
    metaStrip.innerHTML = `<span>${esc(rangeLeft)}</span><span>${esc(rangeRightParts.join(' · '))}</span>`;
    metaStrip.classList.remove('hidden');

    const stepByUid = new Map();
    for (const st of d.steps || []) {
      stepByUid.set(stepUid(st), st);
    }

    const cpByUid = new Map();
    const visibleAllCps = (d.compactions || []).filter((c) => state.showUndone || !c.undone);
    visibleAllCps.forEach((cp, i) => {
      cpByUid.set(stepUid(cp), { cp, num: i + 1 });
    });

    chartCtx = {
      W, H, padL, padR, padT, padB, plotW, plotH,
      viewStart, viewEnd, viewSpan, axis,
      points, n, ts, hasRealTime, tMin, tSpan,
      visibleIndices, maxVal, stepByUid, cpByUid,
    };

    renderMinimap(d, chartCtx);
  }

  function renderMinimap(d, ctx) {
    const wrap = $('minimap-wrap');
    const svg = $('minimap-chart');
    const win = $('minimap-window');
    const showMinimap = ctx.n > 60 || ctx.viewSpan < 0.996;

    if (!showMinimap) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');

    const W = Math.max(260, Math.round(wrap.clientWidth || ctx.W));
    const H = 30;
    const { points, n, axis, ts, tMin, tSpan } = ctx;

    let fullMax = 100;
    for (let i = 0; i < n; i++) {
      const v = visibleValue(points[i]);
      if (v > fullMax) fullMax = v;
    }

    // Build compact polyline path (max ~160 vertices for speed)
    const stride = Math.max(1, Math.floor(n / 160));
    const coords = [];
    for (let i = 0; i < n; i += stride) {
      let peakIdx = i;
      let peakVal = visibleValue(points[i]);
      for (let j = i + 1; j < Math.min(n, i + stride); j++) {
        const v = visibleValue(points[j]);
        if (v > peakVal) { peakVal = v; peakIdx = j; }
      }
      const x = pointNormX(peakIdx, n, axis, ts, tMin, tSpan) * W;
      const y = H - 2 - (peakVal / fullMax) * (H - 5);
      coords.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    }
    if (n > 1) {
      const xLast = pointNormX(n - 1, n, axis, ts, tMin, tSpan) * W;
      const yLast = H - 2 - (visibleValue(points[n - 1]) / fullMax) * (H - 5);
      coords.push(`${xLast.toFixed(1)},${yLast.toFixed(1)}`);
    }

    const parts = [];
    if (coords.length > 0) {
      const firstX = coords[0].split(',')[0];
      const lastX = coords[coords.length - 1].split(',')[0];
      parts.push(
        `<polygon points="${firstX},${H} ${coords.join(' ')} ${lastX},${H}" fill="var(--ci-cache-soft)" />`
      );
      parts.push(
        `<polyline points="${coords.join(' ')}" fill="none" stroke="var(--ci-cache)" stroke-width="1.2" />`
      );
    }

    if (state.chartSeries.cp) {
      for (const cp of getFilteredCompactions(d)) {
        const u = compactionNormX(cp, points, n, axis, ts, tMin, tSpan);
        const x = u * W;
        parts.push(`<line x1="${x.toFixed(1)}" y1="0" x2="${x.toFixed(1)}" y2="${H}" stroke="var(--ci-cp)" stroke-width="1" opacity="0.8" />`);
      }
    }

    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.innerHTML = parts.join('');

    const leftPct = ctx.viewStart * 100;
    const widthPct = Math.max(1.5, ctx.viewSpan * 100);
    win.style.left = `${Math.min(100 - widthPct, leftPct).toFixed(3)}%`;
    win.style.width = `${widthPct.toFixed(3)}%`;
  }

  function findNearestChartPoint(svgX) {
    const ctx = chartCtx;
    if (!ctx || !ctx.visibleIndices.length) return null;
    const uTarget = ctx.viewStart + ((svgX - ctx.padL) / ctx.plotW) * ctx.viewSpan;
    let bestIdx = ctx.visibleIndices[0];
    let bestDist = Infinity;
    for (const idx of ctx.visibleIndices) {
      const u = pointNormX(idx, ctx.n, ctx.axis, ctx.ts, ctx.tMin, ctx.tSpan);
      const d = Math.abs(u - uTarget);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = idx;
      }
    }
    return bestIdx;
  }

  function showChartTooltipFor(idx, clientX, clientY) {
    const ctx = chartCtx;
    const tooltip = $('chart-tooltip');
    if (!ctx || idx == null) {
      tooltip.classList.add('hidden');
      return;
    }
    const p = ctx.points[idx];
    const u = pointNormX(idx, ctx.n, ctx.axis, ctx.ts, ctx.tMin, ctx.tSpan);
    const x = ctx.padL + ((u - ctx.viewStart) / ctx.viewSpan) * ctx.plotW;
    const y = ctx.padT + ctx.plotH - (visibleValue(p) / ctx.maxVal) * ctx.plotH;

    const ch = $('ci-crosshair');
    const chLine = $('ci-crosshair-line');
    const chDot = $('ci-crosshair-dot');
    if (ch && chLine && chDot) {
      ch.classList.remove('hidden');
      chLine.setAttribute('x1', x.toFixed(1));
      chLine.setAttribute('x2', x.toFixed(1));
      chDot.setAttribute('cx', x.toFixed(1));
      chDot.setAttribute('cy', y.toFixed(1));
      chDot.setAttribute('fill', p.isCompaction ? 'var(--ci-cp)' : 'var(--ci-primary)');
    }

    const timeLine = ctx.hasRealTime
      ? `${fmtDateTime(p.createdAt)} (${fmtElapsed(ctx.ts[idx] - ctx.tMin)})`
      : '';
    const stepEst = estimateTokensUsd(p.model, p.cacheReadTokens, p.inputTokens, p.outputTokens);
    const stepObj = ctx.stepByUid?.get(stepUid(p)) || null;
    const cpMeta = p.isCompaction ? ctx.cpByUid?.get(stepUid(p)) : null;
    const cpObj = cpMeta?.cp || null;
    const preview = stepObj?.preview || cpObj?.preview || '';
    const modelLabel = p.model ? `${p.modelInferred ? '~' : ''}${shortModel(p.model)}` : '';
    const titleHtml = p.isCompaction
      ? `<span style="color:var(--ci-cp)">Compaction${cpMeta ? ` #${cpMeta.num}` : ''}</span> · Step #${p.stepIndex}${modelLabel ? ` · ${esc(modelLabel)}` : ''}`
      : `Step #${p.stepIndex}${modelLabel ? ` · ${esc(modelLabel)}` : ''}`;
    const cpDeltaRow = cpObj && cpObj.afterContext != null
      ? `<div class="tt-row"><span style="color:var(--ci-cp)">Context reset</span><strong>${fmtTok(cpObj.beforeContext)} → ${fmtTok(cpObj.afterContext)} (${cpObj.savedTokens >= 0 ? '-' : '+'}${fmtTok(Math.abs(cpObj.savedTokens))})</strong></div>`
      : '';

    tooltip.innerHTML = `
      <div class="tt-title">${titleHtml}${p.undone ? ' <span class="pill pill-sys">Undone</span>' : ''}</div>
      ${timeLine ? `<div class="tt-sub">${esc(timeLine)}</div>` : ''}
      ${preview ? `<div class="tt-preview">${esc(preview)}</div>` : ''}
      ${cpDeltaRow}
      <div class="tt-row"><span>Total context</span><strong>${fmtExact(p.totalContext)}</strong></div>
      <div class="tt-row"><span style="color:var(--ci-cache)">Cached read</span><span>${fmtExact(p.cacheReadTokens)}</span></div>
      <div class="tt-row"><span style="color:var(--ci-new)">New input</span><span>${fmtExact(p.inputTokens)}</span></div>
      <div class="tt-row"><span style="color:var(--ci-out)">Output</span><span>${fmtExact(p.outputTokens)}</span></div>
      <div class="tt-row"><span>Cache hit</span><span>${fmtPct(p.cacheHitRate)}</span></div>
      ${stepEst ? `<div class="tt-row"><span>Est. USD</span><strong>${fmtUsd(stepEst.totalUsd)}</strong></div>` : ''}
      ${p.toolCount ? `<div class="tt-row"><span>Tool calls</span><span>${p.toolCount}</span></div>` : ''}
    `;
    tooltip.classList.remove('hidden');

    const vw = window.innerWidth || document.documentElement.clientWidth || 400;
    const vh = window.innerHeight || document.documentElement.clientHeight || 600;
    const pad = 8;
    const offset = 14;
    const ttW = tooltip.offsetWidth || 220;
    const ttH = tooltip.offsetHeight || 160;

    let left = clientX + offset;
    if (left + ttW > vw - pad) {
      left = clientX - ttW - offset;
    }
    left = Math.max(pad, Math.min(vw - ttW - pad, left));

    let top = clientY - 18;
    if (top + ttH > vh - pad) {
      top = clientY - ttH - 12;
    }
    top = Math.max(pad, Math.min(vh - ttH - pad, top));

    tooltip.style.left = `${Math.round(left)}px`;
    tooltip.style.top = `${Math.round(top)}px`;
  }

  function hideChartHover() {
    $('chart-tooltip').classList.add('hidden');
    const ch = $('ci-crosshair');
    if (ch) ch.classList.add('hidden');
  }

  // Bind chart & breakdown controls once
  (function initOverviewControls() {
    // Breakdown scope toggle
    $('breakdown-scope-toggle').querySelectorAll('[data-breakdown-scope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.breakdownScope = btn.dataset.breakdownScope;
        if (state.data) {
          renderModelFilterBar(state.data);
          renderKpis(state.data);
          renderTokenBreakdown(state.data);
        }
      });
    });

    // USD Rates drawer toggle
    $('btn-usd-rates').addEventListener('click', () => toggleRatesEditor());

    // Copy exact tokens
    $('btn-copy-tokens').addEventListener('click', async () => {
      if (!state.data) return;
      const info = getActiveBreakdown(state.data);
      const usd = computeModelsUsdSummary(info.models, info.filtered ? state.selectedModels : null);
      const label = info.useCombined ? 'Combined (Main + Subagents)' : 'Main Conversation';
      const filterSuffix = info.filtered ? ` · Filtered: ${[...state.selectedModels].join(', ')}` : '';
      const lines = [
        `Chat Inspector — Exact Token Breakdown (${label}${filterSuffix})`,
        `Cached Read: ${fmtExact(info.cached)} (${fmtShare(info.cached, info.total)})${usd.hasAnyPriced ? ` · ${fmtUsd(usd.cacheUsd)}` : ''}`,
        `New Input:   ${fmtExact(info.fresh)} (${fmtShare(info.fresh, info.total)})${usd.hasAnyPriced ? ` · ${fmtUsd(usd.newUsd)}` : ''}`,
        `Output:      ${fmtExact(info.out)} (${fmtShare(info.out, info.total)})${usd.hasAnyPriced ? ` · ${fmtUsd(usd.outUsd)}` : ''}`,
        `Total:       ${fmtExact(info.total)}${usd.hasAnyPriced ? ` · Est. ${usd.isPartial ? `~${fmtUsd(usd.totalUsd)} (${usd.pricedModels}/${usd.consideredModels} models, ${fmtShare(usd.pricedTokens, usd.consideredTokens)} of tokens)` : fmtUsd(usd.totalUsd)}` : ''}`,
      ];
      if (usd.hasAnyPriced && usd.savedUsd > 0.0001) {
        lines.push(`Cache Saved: ~${fmtUsd(usd.savedUsd)}`);
      }
      if (info.models.length >= 1) {
        let sCache = 0;
        let sNew = 0;
        let sOut = 0;
        for (const m of info.models) {
          sCache += m.cacheRead || 0;
          sNew += m.newInput || 0;
          sOut += m.output || 0;
        }
        const sTot = sCache + sNew + sOut;
        lines.push('', 'By Model:');
        for (const m of info.models) {
          const mTot = (m.cacheRead || 0) + (m.newInput || 0) + (m.output || 0);
          const mEst = usd.perModel.get(m.model);
          lines.push(
            `- ${m.model} (${m.steps} steps${m.compactions > 0 ? `, ${m.compactions} compact` : ''}): Total ${fmtExact(mTot)} (${fmtShare(mTot, sTot)})${mEst ? ` · ${fmtUsd(mEst.totalUsd)}` : ''} | Cached ${fmtExact(m.cacheRead)} (${fmtShare(m.cacheRead, sCache)}) | New ${fmtExact(m.newInput)} (${fmtShare(m.newInput, sNew)}) | Out ${fmtExact(m.output)} (${fmtShare(m.output, sOut)})`
          );
        }
      }
      const btn = $('btn-copy-tokens');
      try {
        await navigator.clipboard.writeText(lines.join('\n'));
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
      } catch {
        btn.textContent = 'Failed';
      }
    });

    // Legend series toggles
    $('chart-legend').querySelectorAll('[data-series]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.series;
        state.chartSeries[key] = !state.chartSeries[key];
        // Keep at least one token bar series visible if all three were turned off
        if (!state.chartSeries.cache && !state.chartSeries.new && !state.chartSeries.out) {
          state.chartSeries[key] = true;
        }
        if (state.data) renderChart(state.data);
      });
    });

    // Range presets
    $('chart-toolbar').querySelectorAll('[data-chart-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.chartPreset;
        state.chartPreset = preset;
        if (state.data) {
          state.chartView = computePresetView(state.data, preset);
          renderChart(state.data);
        }
      });
    });

    // Axis mode toggle (Steps | Time)
    $('chart-toolbar').querySelectorAll('[data-chart-axis]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextAxis = btn.dataset.chartAxis;
        if (state.chartAxis === nextAxis) return;
        state.chartAxis = nextAxis;
        if (state.data) {
          if (state.chartPreset !== 'custom') {
            state.chartView = computePresetView(state.data, state.chartPreset);
          } else {
            state.chartPreset = 'all';
            state.chartView = { start: 0, end: 1 };
          }
          renderChart(state.data);
        }
      });
    });

    // Zoom buttons
    $('btn-zoom-in').addEventListener('click', () => zoomChart(0.6, 0.5));
    $('btn-zoom-out').addEventListener('click', () => zoomChart(1 / 0.6, 0.5));
    $('btn-zoom-reset').addEventListener('click', () => applyChartView(0, 1, 'all'));

    // Main SVG pointer pan + hover crosshair + click-to-jump + wheel zoom
    const svg = $('context-chart');
    let panState = null;

    svg.addEventListener('wheel', (ev) => {
      if (!chartCtx) return;
      const zoomingIn = ev.deltaY < 0;
      const isZoomed = chartCtx.viewSpan < 0.996;
      // Only intercept wheel when zooming in or already zoomed in (so page scrolling at 1x works freely)
      if (!zoomingIn && !isZoomed) return;
      ev.preventDefault();
      const rect = svg.getBoundingClientRect();
      const svgX = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * chartCtx.W;
      const anchor = Math.max(0, Math.min(1, (svgX - chartCtx.padL) / chartCtx.plotW));
      const factor = zoomingIn ? 0.78 : 1 / 0.78;
      zoomChart(factor, anchor);
    }, { passive: false });

    svg.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || !chartCtx) return;
      panState = {
        pointerId: ev.pointerId,
        startX: ev.clientX,
        moved: false,
        viewStart: chartCtx.viewStart,
        viewEnd: chartCtx.viewEnd,
        viewSpan: chartCtx.viewSpan,
      };
      if (chartCtx.viewSpan < 0.996) {
        svg.setPointerCapture(ev.pointerId);
      }
    });

    svg.addEventListener('pointermove', (ev) => {
      if (!chartCtx) return;
      const rect = svg.getBoundingClientRect();
      if (panState && panState.viewSpan < 0.996) {
        const dx = ev.clientX - panState.startX;
        if (Math.abs(dx) > 4) {
          panState.moved = true;
          svg.classList.add('panning');
          hideChartHover();
          const deltaNorm = -(dx / Math.max(1, rect.width * (chartCtx.plotW / chartCtx.W))) * panState.viewSpan;
          let s = panState.viewStart + deltaNorm;
          let e = panState.viewEnd + deltaNorm;
          if (s < 0) { e -= s; s = 0; }
          if (e > 1) { s -= (e - 1); e = 1; }
          applyChartView(s, e, 'custom');
          return;
        }
      }
      const svgX = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * chartCtx.W;
      if (svgX < chartCtx.padL - 4 || svgX > chartCtx.W - chartCtx.padR + 4) {
        hideChartHover();
        return;
      }
      const idx = findNearestChartPoint(svgX);
      showChartTooltipFor(idx, ev.clientX, ev.clientY);
    });

    svg.addEventListener('pointerup', (ev) => {
      if (!panState) return;
      const wasMoved = panState.moved;
      if (svg.hasPointerCapture(ev.pointerId)) {
        svg.releasePointerCapture(ev.pointerId);
      }
      svg.classList.remove('panning');
      panState = null;

      if (!wasMoved && chartCtx) {
        const rect = svg.getBoundingClientRect();
        const svgX = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * chartCtx.W;
        if (svgX >= chartCtx.padL - 4 && svgX <= chartCtx.W - chartCtx.padR + 4) {
          const idx = findNearestChartPoint(svgX);
          const p = idx != null ? chartCtx.points[idx] : null;
          if (p) jumpToStep(stepUid(p));
        }
      }
    });

    svg.addEventListener('pointerleave', () => {
      if (!panState || !panState.moved) hideChartHover();
    });

    window.addEventListener('scroll', hideChartHover, { passive: true });

    // Minimap scrubber drag / resize / click-to-center
    const minimapWrap = $('minimap-wrap');
    const minimapWin = $('minimap-window');
    let miniDrag = null;

    minimapWrap.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || !chartCtx) return;
      const rect = minimapWrap.getBoundingClientRect();
      const handle = ev.target?.dataset?.handle;
      const inWin = ev.target === minimapWin || Boolean(handle);

      if (!inWin) {
        const clickNorm = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
        const half = chartCtx.viewSpan / 2;
        applyChartView(clickNorm - half, clickNorm + half, chartCtx.viewSpan >= 0.996 ? 'all' : 'custom');
        return;
      }

      miniDrag = {
        mode: handle || 'move',
        pointerId: ev.pointerId,
        startX: ev.clientX,
        width: Math.max(1, rect.width),
        origStart: chartCtx.viewStart,
        origEnd: chartCtx.viewEnd,
      };
      minimapWin.classList.add('dragging');
      minimapWrap.setPointerCapture(ev.pointerId);
    });

    minimapWrap.addEventListener('pointermove', (ev) => {
      if (!miniDrag) return;
      const dNorm = (ev.clientX - miniDrag.startX) / miniDrag.width;
      if (miniDrag.mode === 'move') {
        const span = miniDrag.origEnd - miniDrag.origStart;
        let s = miniDrag.origStart + dNorm;
        let e = s + span;
        if (s < 0) { s = 0; e = span; }
        if (e > 1) { e = 1; s = 1 - span; }
        applyChartView(s, e, 'custom');
      } else if (miniDrag.mode === 'left') {
        applyChartView(Math.min(miniDrag.origEnd - 0.01, miniDrag.origStart + dNorm), miniDrag.origEnd, 'custom');
      } else if (miniDrag.mode === 'right') {
        applyChartView(miniDrag.origStart, Math.max(miniDrag.origStart + 0.01, miniDrag.origEnd + dNorm), 'custom');
      }
    });

    const endMiniDrag = (ev) => {
      if (!miniDrag) return;
      if (minimapWrap.hasPointerCapture(ev.pointerId)) {
        minimapWrap.releasePointerCapture(ev.pointerId);
      }
      minimapWin.classList.remove('dragging');
      miniDrag = null;
    };
    minimapWrap.addEventListener('pointerup', endMiniDrag);
    minimapWrap.addEventListener('pointercancel', endMiniDrag);

    // Responsive re-render on side-pane width changes
    if (typeof ResizeObserver === 'function') {
      let lastW = 0;
      new ResizeObserver(() => {
        const w = $('chart-wrap').clientWidth || 0;
        if (w > 0 && Math.abs(w - lastW) >= 4) {
          lastW = w;
          if (state.data && state.activeTab === 'overview') renderChart(state.data);
        }
      }).observe($('chart-wrap'));
    }
  })();

  function renderCompactions(d) {
    const cps = (d.compactions || []).filter((c) => state.showUndone || !c.undone);
    const rewinds = d.rewinds || [];
    const truncs = (d.truncatedEvents || []).filter((t) => state.showUndone || !t.undone);
    const errs = (d.modelErrors || []).filter((e) => state.showUndone || !e.undone);
    const totalCount = cps.length + rewinds.length + truncs.length + errs.length;

    const badge = $('badge-compactions');
    const overviewCount = $('overview-events-count');
    if (badge) {
      const alertCount = cps.length + errs.length;
      badge.textContent = String(alertCount);
      badge.className = 'tab-badge' + (alertCount > 0 ? ' alert' : ' hidden');
    }
    if (overviewCount) {
      overviewCount.textContent = String(totalCount);
      overviewCount.className = 'section-badge' + (cps.length > 0 || errs.length > 0 ? ' alert' : '');
    }

    const body = $('body-compactions');
    if (totalCount === 0) {
      patchHtmlIfChanged(body, '<div class="muted-note">No compactions, rewinds, truncations, or model errors in this conversation.</div>');
      return;
    }

    const html = [];

    rewinds.forEach((rw) => {
      const rangeStr = rw.discardedFromStep === rw.discardedToStep
        ? `#${rw.discardedFromStep}`
        : `#${rw.discardedFromStep}–#${rw.discardedToStep}`;
      const tokStr = rw.discardedTotalTokens > 0
        ? `${fmtExact(rw.discardedTotalTokens)} tok spent (${fmtTok(rw.discardedCacheRead)} cached · ${fmtTok(rw.discardedNewInput)} new · ${fmtTok(rw.discardedOutput)} out)`
        : '0 tokens';
      html.push(`
        <div class="event-card" style="border-style:dashed;border-color:var(--ci-sys)">
          <div class="event-head">
            <div class="step-row-left">
              <span class="pill pill-sys">Undo / Rewind #${rw.rewindId}</span>
              <span class="step-idx">Rewound to #${rw.rewoundToStep}</span>
              <span class="step-time">${esc(fmtTime(rw.createdAt))}</span>
            </div>
            <span class="event-delta">${rw.discardedSteps} step${rw.discardedSteps === 1 ? '' : 's'} (${rangeStr})</span>
          </div>
          <div class="event-preview">${esc(tokStr)}</div>
          <div style="margin-top:6px">
            <button class="secondary-btn" type="button" data-toggle-undone-card>${state.showUndone ? 'Hide undone steps' : 'Show undone steps'}</button>
          </div>
        </div>
      `);
    });

    cps.forEach((cp, idx) => {
      const uid = stepUid(cp);
      const deltaStr = cp.afterContext != null
        ? `${fmtTok(cp.beforeContext)} → ${fmtTok(cp.afterContext)} (${cp.savedTokens >= 0 ? '-' : '+'}${fmtTok(Math.abs(cp.savedTokens))}${cp.savedPct != null ? ` / ${fmtPct(cp.savedPct)}` : ''})`
        : `${fmtTok(cp.beforeContext)} → awaiting next step`;
      const isOpen = state.openCompactions.has(uid);
      const fullEntry = state.fullSteps.get(uid);
      const fullData = fullEntry?.status === 'loaded' ? fullEntry.data : null;
      const summaryText = fullData ? fullData.content : cp.summary;
      const viewKey = `cp:${uid}`;
      const mode = getViewMode(viewKey, 'CHECKPOINT');
      const isTall = state.expandedHeights.has(viewKey);

      let statusPill = '';
      if (fullEntry?.status === 'loading') {
        statusPill = '<span class="pill pill-new">Loading full summary…</span>';
      } else if (fullData) {
        statusPill = `<span class="pill pill-cache" title="Loaded untruncated from ${esc(fullData.sourceFile)}">Full · ${esc(fmtChars(fullData.contentLength))}</span>`;
      } else if (fullEntry?.status === 'error') {
        statusPill = `<span class="pill pill-err" title="${esc(fullEntry.error)}">Compact fallback</span>`;
      }

      const renderedBody = mode === 'md'
        ? `<div class="md-body${isTall ? ' expanded' : ''}">${renderMarkdown(summaryText)}</div>`
        : `<pre class="code-block${isTall ? ' expanded' : ''}">${esc(summaryText)}${!fullData && cp.summaryTruncated ? '\n… (truncated)' : ''}</pre>`;

      const cpModelPill = cp.model
        ? `<span class="pill pill-mono"${cp.modelInferred ? ` title="Inferred from previous model step (${esc(cp.model)})"` : ` title="${esc(cp.model)}"`}>${cp.modelInferred ? '~' : ''}${esc(shortModel(cp.model))}</span>`
        : '';
      const cpEst = cp.totalContext != null
        ? estimateTokensUsd(cp.model, cp.cacheReadTokens, cp.inputTokens, cp.outputTokens)
        : null;
      const cpTokHtml = cp.totalContext != null
        ? `<div class="step-tokens-inline" style="margin-top:4px">
             <span style="color:var(--ci-cache)">${fmtTok(cp.cacheReadTokens)} cached</span>
             <span style="color:var(--ci-new)">+${fmtTok(cp.inputTokens)} new</span>
             <span style="color:var(--ci-out)">${fmtTok(cp.outputTokens)} out</span>
             <span>(${fmtPct(cp.cacheHitRate)})</span>
             ${cpEst ? `<span class="usd-val">· ${fmtUsd(cpEst.totalUsd)}</span>` : ''}
           </div>`
        : '';

      html.push(`
        <div class="event-card">
          <div class="event-head">
            <div class="step-row-left">
              <span class="pill pill-cp">Compaction #${idx + 1}</span>
              ${cpModelPill}
              ${cp.undone ? '<span class="pill pill-sys">Undone</span>' : ''}
              <span class="step-idx">Step #${cp.stepIndex}</span>
              <span class="step-time">${esc(fmtTime(cp.createdAt))}</span>
            </div>
            <span class="event-delta ${cp.savedTokens > 0 ? 'saved' : ''}">${esc(deltaStr)}</span>
          </div>
          ${cpTokHtml}
          <div class="event-preview">${esc(cp.preview)}</div>
          <details class="inline-details" data-cp-details="${uid}" data-cp-step="${cp.stepIndex}" ${isOpen ? 'open' : ''}>
            <summary>View full compaction summary</summary>
            <div class="content-toolbar" style="margin-top:6px">
              <div class="content-toolbar-left">
                ${statusPill}
                <div class="seg-toggle" role="group" aria-label="Format">
                  <button class="seg-btn${mode === 'md' ? ' active' : ''}" type="button" data-set-mode="${viewKey}" data-mode="md">Markdown</button>
                  <button class="seg-btn${mode === 'plain' ? ' active' : ''}" type="button" data-set-mode="${viewKey}" data-mode="plain">Plain</button>
                </div>
              </div>
              <div class="content-toolbar-right">
                <button class="mini-btn" type="button" data-toggle-height="${viewKey}">${isTall ? 'Collapse height' : 'Full height'}</button>
                <button class="mini-btn" type="button" data-copy-cp="${uid}">Copy</button>
              </div>
            </div>
            ${renderedBody}
          </details>
          <div style="margin-top:6px">
            <button class="secondary-btn" type="button" data-jump-step="${uid}">Jump to step #${cp.stepIndex}</button>
          </div>
        </div>
      `);
    });

    errs.forEach((err) => {
      html.push(`
        <div class="event-card" style="border-color:var(--ci-err)">
          <div class="event-head">
            <div class="step-row-left">
              <span class="pill pill-err">Model Error</span>
              ${err.undone ? '<span class="pill pill-sys">Undone</span>' : ''}
              <span class="step-idx">Step #${err.stepIndex}</span>
              ${err.errorCode ? `<span class="pill pill-mono">${esc(err.errorCode)}</span>` : ''}
            </div>
            <span class="step-time">${esc(fmtTime(err.createdAt))}</span>
          </div>
          <div class="event-preview" style="color:var(--ci-err)">${esc(err.error)}</div>
        </div>
      `);
    });

    if (truncs.length > 0) {
      const items = truncs.slice(-10).reverse().map((t) =>
        `<button class="chip-btn" type="button" data-jump-step="${stepUid(t)}">#${t.stepIndex} ${esc(t.toolName || t.type)} (${esc(t.fields.join(', '))})</button>`
      ).join('');
      html.push(`
        <div class="event-card">
          <div class="event-head">
            <span class="pill pill-out">Truncated Fields (${truncs.length})</span>
            <span class="muted-note">Compact log truncated large fields</span>
          </div>
          <div class="filter-chips" style="margin-top:6px">${items}</div>
        </div>
      `);
    }

    patchHtmlIfChanged(body, html.join(''), (el) => {
      bindJumpButtons(el);
      bindContentControls(el);

      el.querySelectorAll('[data-toggle-undone-card]').forEach((btn) => {
        btn.addEventListener('click', () => setShowUndone(!state.showUndone));
      });

      el.querySelectorAll('[data-cp-details]').forEach((det) => {
        det.addEventListener('toggle', () => {
          const uid = Number(det.dataset.cpDetails);
          const stIdx = Number(det.dataset.cpStep);
          if (det.open) {
            state.openCompactions.add(uid);
            ensureFullStep(uid, stIdx);
          } else {
            state.openCompactions.delete(uid);
          }
        });
      });

      el.querySelectorAll('[data-copy-cp]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const uid = Number(btn.dataset.copyCp);
          const fullData = state.fullSteps.get(uid)?.data;
          const cp = cps.find((c) => stepUid(c) === uid);
          const text = fullData ? fullData.content : (cp?.summary || '');
          try {
            await navigator.clipboard.writeText(text);
            btn.textContent = 'Copied!';
            setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
          } catch {
            btn.textContent = 'Failed';
          }
        });
      });
    });
  }

  function renderSubagents(d) {
    const subs = d.subagents || [];
    const btws = getSideQuestions(d);
    const c = activeCombinedTotals(d);
    const badge = $('badge-subagents');
    if (subs.length > 0 && btws.length > 0) {
      badge.textContent = `${subs.length} · ${btws.length} /btw`;
    } else if (btws.length > 0) {
      badge.textContent = `${btws.length} /btw`;
    } else {
      badge.textContent = String(subs.length);
    }
    const body = $('body-subagents');

    if (subs.length === 0 && btws.length === 0) {
      patchHtmlIfChanged(body, '<div class="muted-note">No subagents or /btw side questions in this conversation.</div>');
      return;
    }

    const html = [];
    if (c) {
      const combinedUsd = computeModelsUsdSummary(mergeModelsUsed(d));
      const nestedNote = c.nestedSubagentCount > 0 ? `, ${c.nestedSubagentCount} nested` : '';
      const scopeParts = [];
      if (subs.length > 0) scopeParts.push(`${subs.length} Subagent${subs.length === 1 ? '' : 's'}${nestedNote}`);
      if (btws.length > 0) scopeParts.push(`${btws.length} /btw`);
      const usdPill = combinedUsd.hasAnyPriced
        ? `<span class="pill pill-usd" title="${combinedUsd.isPartial ? `Partial estimate covering ${fmtShare(combinedUsd.pricedTokens, combinedUsd.consideredTokens)} of tokens (${combinedUsd.pricedModels}/${combinedUsd.consideredModels} models)` : 'Estimated combined USD based on configured rates'}">${combinedUsd.isPartial ? '~' : ''}${fmtUsd(combinedUsd.totalUsd)}${combinedUsd.isPartial ? '*' : ''}</span>`
        : '';
      html.push(`
        <div class="rollup-strip">
          <span><strong>Combined (Main + ${scopeParts.join(' + ')})</strong></span>
          <span class="rollup-stats">${fmtTok(c.totalTokensProcessed)} tok · ${fmtTok(c.totalNewInput)} new · ${fmtTok(c.totalCacheRead)} cached (${fmtPct(c.overallCacheHitRate)}) · ${fmtTok(c.totalOutput)} out ${usdPill}</span>
        </div>
      `);
    }

    subs.forEach((sub) => {
      const depth = sub.depth || 1;
      const useAll = state.showUndone;
      const subNew = useAll ? (sub.totalNewInputAll ?? sub.totalNewInput) : sub.totalNewInput;
      const subCache = useAll ? (sub.totalCacheReadAll ?? sub.totalCacheRead) : sub.totalCacheRead;
      const subOut = useAll ? (sub.totalOutputAll ?? sub.totalOutput) : sub.totalOutput;
      const subSteps = useAll ? (sub.totalStepsAll ?? sub.totalSteps) : sub.totalSteps;
      const subErrors = useAll ? (sub.errorCountAll ?? sub.errorCount) : sub.errorCount;
      const subIn = subNew + subCache;
      const subRate = subIn > 0 ? subCache / subIn : sub.overallCacheHitRate;

      const models = [...subagentModels(sub)].sort((a, b) => {
        const ta = (a.cacheRead || 0) + (a.newInput || 0) + (a.output || 0);
        const tb = (b.cacheRead || 0) + (b.newInput || 0) + (b.output || 0);
        return tb - ta || (b.steps || 0) - (a.steps || 0);
      });
      const subUsd = computeModelsUsdSummary(models);
      const modelPills = models.length > 0
        ? models.slice(0, 3).map((m) => `<span class="pill pill-mono" title="${esc(m.model)}">${esc(shortModel(m.model))}</span>`).join('') +
          (models.length > 3 ? `<span class="pill pill-mono" title="${esc(models.slice(3).map((m) => m.model).join(', '))}">+${models.length - 3}</span>` : '')
        : (sub.model ? `<span class="pill pill-mono">${esc(shortModel(sub.model))}</span>` : '');
      const subUsdPill = subUsd.hasAnyPriced
        ? `<span class="pill pill-usd" title="${subUsd.isPartial ? `Partial estimate covering ${fmtShare(subUsd.pricedTokens, subUsd.consideredTokens)} of tokens (${subUsd.pricedModels}/${subUsd.consideredModels} models)` : 'Estimated USD for this subagent'}">${subUsd.isPartial ? '~' : ''}${fmtUsd(subUsd.totalUsd)}${subUsd.isPartial ? '*' : ''}</span>`
        : '';
      const parentPill = depth > 1
        ? `<span class="pill pill-nested" title="Spawned by ${esc(sub.parentLabel || sub.parentConversationId || 'parent')}">↳ ${esc(sub.parentLabel || 'nested')}</span>`
        : '';
      const childPill = sub.childCount > 0
        ? `<span class="pill" title="Spawned ${sub.childCount} child subagent${sub.childCount === 1 ? '' : 's'}">${sub.childCount} child${sub.childCount === 1 ? '' : 'ren'}</span>`
        : '';

      const dotCls = subErrors > 0 ? 'error' : sub.state === 'alive' ? 'alive' : '';
      const undoneNote = !useAll && sub.undoneSteps > 0 ? ` · ${sub.undoneSteps} undone hidden` : '';
      const tokInfo = sub.hasTranscript
        ? `${fmtTok(subNew)} new · ${fmtTok(subCache)} cached (${fmtPct(subRate)}) · ${fmtTok(subOut)} out · ${subSteps} steps${undoneNote}`
        : 'Transcript not available';
      const nestedStyle = depth > 1 ? ` style="margin-left:${Math.min(depth - 1, 4) * 14}px"` : '';
      html.push(`
        <div class="subagent-card${depth > 1 ? ' nested' : ''}"${nestedStyle}>
          <div class="subagent-info">
            <div class="subagent-title">
              <span class="status-dot ${dotCls}" title="State: ${esc(sub.state)}"></span>
              ${parentPill}
              <span>${esc(sub.role || sub.typeName)}</span>
              <span class="pill pill-mono">${esc(sub.typeName)}</span>
              ${modelPills}
              ${subUsdPill}
              ${childPill}
              ${sub.spawnStepIndex != null ? `<span class="step-idx">@ #${sub.spawnStepIndex}</span>` : ''}
            </div>
            <div class="subagent-meta">${esc(tokInfo)}</div>
          </div>
          <button class="secondary-btn" type="button" data-open-conv="${esc(sub.conversationId)}">Open</button>
        </div>
      `);
    });

    if (btws.length > 0) {
      if (subs.length > 0) {
        html.push(`<div class="btw-section-heading"><span class="pill pill-btw">/btw</span> Side Questions (${btws.length})</div>`);
      }
      btws.forEach((btw) => {
        const models = subagentModels(btw);
        const btwUsd = computeModelsUsdSummary(models);
        const modelPills = models.length > 0
          ? models.slice(0, 2).map((m) => `<span class="pill pill-mono" title="${esc(m.model)}">${esc(shortModel(m.model))}</span>`).join('')
          : (btw.model ? `<span class="pill pill-mono">${esc(shortModel(btw.model))}</span>` : '');
        const btwUsdPill = btwUsd.hasAnyPriced
          ? `<span class="pill pill-usd" title="Estimated USD for this /btw thread">${btwUsd.isPartial ? '~' : ''}${fmtUsd(btwUsd.totalUsd)}${btwUsd.isPartial ? '*' : ''}</span>`
          : '';
        const dotCls = btw.errorCount > 0 ? 'error' : btw.status === 'running' ? 'alive' : '';
        const tokInfo = `${fmtTok(btw.totalNewInput)} new · ${fmtTok(btw.totalCacheRead)} cached (${fmtPct(btw.overallCacheHitRate)}) · ${fmtTok(btw.totalOutput)} out · ${btw.totalSteps} steps`;
        html.push(`
          <div class="subagent-card">
            <div class="subagent-info">
              <div class="subagent-title">
                <span class="status-dot ${dotCls}" title="Status: ${esc(btw.status)}"></span>
                <span class="pill pill-btw">/btw</span>
                <span>${esc(btw.questionPreview)}</span>
                ${modelPills}
                ${btwUsdPill}
                <span class="step-idx">@ #${btw.forkStepIndex}</span>
              </div>
              <div class="subagent-meta">${esc(tokInfo)}${btw.createdAt ? ` · ${esc(fmtTime(btw.createdAt))}` : ''}</div>
              ${btw.answerPreview ? `<div class="btw-answer-preview">A: ${esc(btw.answerPreview)}</div>` : ''}
            </div>
            <button class="secondary-btn" type="button" data-jump-btw="${esc(btw.conversationId)}">Inspect</button>
          </div>
        `);
      });
    }

    patchHtmlIfChanged(body, html.join(''), (el) => {
      el.querySelectorAll('[data-open-conv]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = btn.dataset.openConv;
          if (target && window.sidecar?.ui?.toggleConversation) {
            window.sidecar.ui.toggleConversation(target);
          }
        });
      });
      el.querySelectorAll('[data-jump-btw]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = btn.dataset.jumpBtw;
          if (target) jumpToBtw(target);
        });
      });
    });
  }

  function renderTools(d) {
    const tools = activeTools(d);
    const failed = (d.failedTools || []).filter((f) => state.showUndone || !f.undone);
    const s = activeSummary(d);
    const badge = $('badge-tools');
    badge.textContent = failed.length > 0 ? `${s.toolCallCount} · ${failed.length}!` : String(s.toolCallCount);
    badge.className = 'tab-badge' + (failed.length > 0 ? ' alert' : '');

    const body = $('body-tools');
    if (tools.length === 0) {
      patchHtmlIfChanged(body, '<div class="muted-note">No tool calls recorded in this conversation yet.</div>');
      return;
    }

    const maxCount = Math.max(1, tools[0].count);
    const rows = tools.map((t) => {
      const pct = Math.max(4, (t.count / maxCount) * 100);
      return `
        <div class="tool-row">
          <span class="tool-name" title="${esc(t.name)}">${esc(t.name)}</span>
          <div class="tool-bar-track">
            <div class="tool-bar-fill ${t.errors > 0 ? 'has-err' : ''}" style="width:${pct.toFixed(1)}%"></div>
          </div>
          <span class="tool-stats">
            <strong>${t.count}</strong>
            ${t.errors > 0 ? `<span class="pill pill-err">${t.errors} err</span>` : ''}
          </span>
        </div>
      `;
    });

    let failedHtml = '';
    if (failed.length > 0) {
      const items = failed.slice(-15).reverse().map((f) => `
        <div class="event-card" style="border-color:var(--ci-err)">
          <div class="event-head">
            <div class="step-row-left">
              <span class="pill pill-err">${esc(f.name)}</span>
              ${f.undone ? '<span class="pill pill-sys">Undone</span>' : ''}
              <span class="step-idx">#${f.stepIndex}</span>
              ${f.exitCode != null ? `<span class="pill pill-mono">exit ${f.exitCode}</span>` : ''}
            </div>
            <button class="secondary-btn" type="button" data-jump-step="${stepUid(f)}">Inspect</button>
          </div>
          <div class="event-preview">${esc(f.summary)} — ${esc(f.error)}</div>
        </div>
      `).join('');
      failedHtml = `<div class="failed-list"><div class="failed-title">Failed Tool Calls (${failed.length})</div>${items}</div>`;
    }

    patchHtmlIfChanged(body, rows.join('') + failedHtml, (el) => {
      bindJumpButtons(el);
    });
  }

  // ---------- Steps Timeline (Keyed DOM reconciliation — zero scroll resets on live poll) ----------
  const FILTER_DEFS = [
    { id: 'all', label: 'All', match: () => true },
    { id: 'model', label: 'Model', match: (st) => st.type === 'PLANNER_RESPONSE' },
    { id: 'tools', label: 'Tools', match: (st) => st.type === 'GENERIC' },
    { id: 'user', label: 'User', match: (st) => st.type === 'USER_INPUT' },
    { id: 'btw', label: '/btw', match: (st) => st.type === 'SIDE_QUESTION' },
    { id: 'checkpoint', label: 'Checkpoints', match: (st) => st.type === 'CHECKPOINT' },
    { id: 'system', label: 'System', match: (st) => st.type === 'SYSTEM_MESSAGE' },
    { id: 'errors', label: 'Errors', match: (st) => st.hasError },
    { id: 'undone', label: 'Undone', match: (st) => Boolean(st.undone), onlyWhenUndone: true },
  ];

  function captureStepsScrollAnchor(listEl) {
    if (state.activeTab !== 'steps' || !listEl || window.scrollY <= 40) return null;
    const header = document.querySelector('.header');
    const headerBottom = header ? header.getBoundingClientRect().bottom : 0;
    const cards = listEl.children;
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const key = card?.dataset?.stepCard;
      if (!key) continue;
      const rect = card.getBoundingClientRect();
      if (rect.bottom > headerBottom + 4) {
        return { key, top: rect.top };
      }
    }
    return null;
  }

  function computeCardRenderKey(item) {
    if (item.type === 'SIDE_QUESTION') {
      const btw = item.btw;
      const key = `btw:${btw.conversationId}`;
      const isOpen = state.expandedSteps.has(key);
      const fullEntry = state.fullSteps.get(key);
      const viewKey = `btw:${btw.conversationId}`;
      const mode = getViewMode(viewKey, 'PLANNER_RESPONSE');
      const isTall = state.expandedHeights.has(viewKey);
      const threadOpen = state.openBtwThreads.has(btw.conversationId);
      return [
        'btw', btw.conversationId, btw.status, btw.totalSteps, btw.totalTokensProcessed,
        btw.answer.length, btw.errorCount, isOpen ? 1 : 0,
        fullEntry ? `${fullEntry.status}:${fullEntry.data?.contentLength || 0}` : '',
        mode, isTall ? 1 : 0, threadOpen ? 1 : 0, state.ratesVersion,
      ].join('|');
    }
    const uid = stepUid(item);
    const isOpen = state.expandedSteps.has(String(uid));
    const isRaw = state.rawOpenSteps.has(uid);
    const fullEntry = state.fullSteps.get(uid);
    const viewKey = `step:${uid}`;
    const mode = getViewMode(viewKey, item.type);
    const isTall = state.expandedHeights.has(viewKey);
    const thinkOpen = state.openThinking.has(uid);
    return [
      uid, item.stepIndex, item.status, item.undone ? 1 : 0, item.model, item.modelInferred ? 1 : 0,
      item.totalContext ?? '', item.cacheReadTokens ?? '', item.inputTokens ?? '', item.outputTokens ?? '',
      item.hasError ? 1 : 0, item.exitCode ?? '', (item.truncatedFields || []).length,
      (item.preview || '').length, (item.content || '').length,
      isOpen ? 1 : 0, isRaw ? 1 : 0,
      fullEntry ? `${fullEntry.status}:${fullEntry.data?.contentLength || 0}:${fullEntry.data?.rawLength || 0}` : '',
      isOpen ? mode : '', isOpen && isTall ? 1 : 0, isOpen && thinkOpen ? 1 : 0,
      isOpen ? state.ratesVersion : 0,
    ].join('|');
  }

  function bindStepCardEvents(cardEl, item) {
    if (!cardEl) return;
    if (item.type === 'SIDE_QUESTION') {
      const btw = item.btw;
      const key = `btw:${btw.conversationId}`;
      const rowBtn = cardEl.querySelector('.step-row-btn');
      if (rowBtn) {
        rowBtn.addEventListener('click', () => {
          if (state.expandedSteps.has(key)) {
            state.expandedSteps.delete(key);
            renderSteps(state.data);
          } else {
            state.expandedSteps.add(key);
            renderSteps(state.data);
            if (btw.answerTruncated) {
              ensureFullBtwAnswer(btw);
            }
          }
        });
      }
      cardEl.querySelector('[data-load-full-btw]')?.addEventListener('click', () => {
        ensureFullBtwAnswer(btw, true);
      });
      cardEl.querySelector('[data-copy-btw-answer]')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        const fullData = state.fullSteps.get(key)?.data;
        const text = fullData ? fullData.content : (btw.answer || '');
        try {
          await navigator.clipboard.writeText(text);
          btn.textContent = 'Copied!';
          setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
        } catch {
          btn.textContent = 'Failed';
        }
      });
      cardEl.querySelector('[data-btw-thread-details]')?.addEventListener('toggle', (ev) => {
        if (ev.currentTarget.open) {
          state.openBtwThreads.add(btw.conversationId);
        } else {
          state.openBtwThreads.delete(btw.conversationId);
        }
      });
      bindContentControls(cardEl);
      return;
    }

    const uid = stepUid(item);
    const key = String(uid);
    const rowBtn = cardEl.querySelector('.step-row-btn');
    if (rowBtn) {
      rowBtn.addEventListener('click', () => {
        if (state.expandedSteps.has(key)) {
          state.expandedSteps.delete(key);
          renderSteps(state.data);
        } else {
          state.expandedSteps.add(key);
          renderSteps(state.data);
          if (needsFullLoad(item)) {
            ensureFullStep(uid, item.stepIndex);
          }
        }
      });
    }

    cardEl.querySelector('[data-load-full]')?.addEventListener('click', () => {
      ensureFullStep(uid, item.stepIndex, true);
    });

    cardEl.querySelector('[data-thinking-details]')?.addEventListener('toggle', (ev) => {
      if (ev.currentTarget.open) {
        state.openThinking.add(uid);
      } else {
        state.openThinking.delete(uid);
      }
    });

    cardEl.querySelector('[data-toggle-raw]')?.addEventListener('click', () => {
      if (state.rawOpenSteps.has(uid)) {
        state.rawOpenSteps.delete(uid);
      } else {
        state.rawOpenSteps.add(uid);
      }
      renderSteps(state.data);
    });

    cardEl.querySelector('[data-copy-raw]')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const fullData = state.fullSteps.get(uid)?.data;
      const text = fullData ? fullData.rawJson : (item.rawJson || '');
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = 'Copy JSON'; }, 1200);
      } catch {
        btn.textContent = 'Copy failed';
      }
    });

    cardEl.querySelector('[data-copy-content]')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const fullData = state.fullSteps.get(uid)?.data;
      const text = fullData ? fullData.content : (item.content || '');
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
      } catch {
        btn.textContent = 'Failed';
      }
    });

    bindContentControls(cardEl);
  }

  function renderSteps(d, preserveScroll = true) {
    const allSteps = getModelFilteredSteps(d);
    const totalUnfiltered = buildUnifiedStepItems(d).length;
    $('badge-steps').textContent = isModelFiltered()
      ? `${allSteps.length}/${totalUnfiltered}`
      : String(totalUnfiltered);

    // Filter chips with counts
    const activeDefs = FILTER_DEFS.filter((def) => !def.onlyWhenUndone || state.showUndone);
    const chipsHtml = activeDefs.map((def) => {
      const count = allSteps.filter(def.match).length;
      const active = state.filter === def.id ? ' active' : '';
      return `<button class="chip-btn${active}" type="button" data-filter="${def.id}">${def.label} <span>${count}</span></button>`;
    }).join('');
    patchHtmlIfChanged($('step-filters'), chipsHtml, (el) => {
      el.querySelectorAll('[data-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.filter = btn.dataset.filter;
          state.stepLimit = STEP_PAGE_SIZE;
          renderSteps(state.data, false);
        });
      });
    });

    const activeDef = activeDefs.find((f) => f.id === state.filter) || activeDefs[0];
    const q = state.search.trim().toLowerCase();

    let filtered = allSteps.filter((st) => {
      if (!activeDef.match(st)) return false;
      if (!q) return true;
      if (st.type === 'SIDE_QUESTION') {
        const btw = st.btw;
        return (
          '/btw'.includes(q) ||
          'btw'.includes(q) ||
          String(btw.forkStepIndex).includes(q) ||
          (btw.model || '').toLowerCase().includes(q) ||
          (btw.question || '').toLowerCase().includes(q) ||
          (btw.answer || '').toLowerCase().includes(q) ||
          (btw.steps || []).some((subSt) =>
            (subSt.pairedToolName || '').toLowerCase().includes(q) ||
            (subSt.preview || '').toLowerCase().includes(q)
          )
        );
      }
      return (
        String(st.stepIndex).includes(q) ||
        st.type.toLowerCase().includes(q) ||
        st.model.toLowerCase().includes(q) ||
        st.pairedToolName.toLowerCase().includes(q) ||
        st.preview.toLowerCase().includes(q) ||
        st.error.toLowerCase().includes(q) ||
        st.content.toLowerCase().includes(q)
      );
    });

    if (state.newestFirst) {
      filtered = [...filtered].reverse();
    }

    const listEl = $('steps-list');
    const scrollAnchor = preserveScroll ? captureStepsScrollAnchor(listEl) : null;

    // If user is scrolled down reading an older step while newest steps arrive at top,
    // keep the anchored step inside the mounted page window so it is never evicted.
    if (scrollAnchor && state.newestFirst) {
      const anchorPos = filtered.findIndex((it) => itemCardKey(it) === scrollAnchor.key);
      if (anchorPos >= state.stepLimit) {
        state.stepLimit = anchorPos + 25;
      }
    }

    const visible = filtered.slice(0, state.stepLimit);

    if (visible.length === 0) {
      if (listEl.dataset.emptyState !== '1') {
        listEl.innerHTML = '<div class="muted-note">No steps match the current filter.</div>';
        listEl.dataset.emptyState = '1';
      }
      $('steps-footer').classList.add('hidden');
      return;
    }

    if (listEl.dataset.emptyState === '1') {
      listEl.innerHTML = '';
      delete listEl.dataset.emptyState;
    }

    // Keyed reconciliation: reuse unchanged DOM cards in place so reading position,
    // open drawers, inner .md-body scrollbars, text selection, and focus never reset.
    const existingByKey = new Map();
    const toRemove = [];
    for (const child of Array.from(listEl.children)) {
      const k = child.dataset?.stepCard;
      if (k) {
        existingByKey.set(k, child);
      } else {
        toRemove.push(child);
      }
    }
    for (const node of toRemove) node.remove();

    const visibleKeys = new Set(visible.map((it) => itemCardKey(it)));
    for (const [k, node] of existingByKey.entries()) {
      if (!visibleKeys.has(k)) {
        node.remove();
        existingByKey.delete(k);
      }
    }

    const tpl = document.createElement('template');
    for (let i = 0; i < visible.length; i++) {
      const item = visible[i];
      const key = itemCardKey(item);
      const rk = computeCardRenderKey(item);
      const existing = existingByKey.get(key);
      const refNode = listEl.children[i] || null;

      if (existing && existing.dataset.renderKey === rk) {
        if (existing !== refNode) {
          listEl.insertBefore(existing, refNode);
        }
        continue;
      }

      const innerScrolls = existing ? saveInnerScrollPositions(existing) : null;
      const htmlStr = item.type === 'SIDE_QUESTION' ? renderBtwItem(item.btw) : renderStepItem(item);
      tpl.innerHTML = htmlStr.trim();
      const newEl = tpl.content.firstElementChild;
      if (!newEl) continue;
      newEl.dataset.renderKey = rk;
      bindStepCardEvents(newEl, item);

      if (existing) {
        existing.replaceWith(newEl);
        if (newEl !== listEl.children[i]) {
          listEl.insertBefore(newEl, listEl.children[i] || null);
        }
        restoreInnerScrollPositions(newEl, innerScrolls);
      } else {
        listEl.insertBefore(newEl, refNode);
      }
    }

    // Restore exact pixel offset of the card the user was reading.
    if (scrollAnchor) {
      const anchorEl = listEl.querySelector(`[data-step-card="${CSS.escape(scrollAnchor.key)}"]`);
      if (anchorEl) {
        const delta = anchorEl.getBoundingClientRect().top - scrollAnchor.top;
        if (Math.abs(delta) > 0.5) {
          window.scrollBy(0, delta);
        }
      }
    }

    const remaining = filtered.length - visible.length;
    const footer = $('steps-footer');
    if (remaining > 0) {
      footer.classList.remove('hidden');
      $('btn-load-more').textContent = `Show more steps (${remaining} remaining)`;
    } else {
      footer.classList.add('hidden');
    }
  }

  function renderBtwItem(btw) {
    const key = `btw:${btw.conversationId}`;
    const isOpen = state.expandedSteps.has(key);
    const models = subagentModels(btw);
    const btwUsd = computeModelsUsdSummary(models);
    const modelLabel = btw.model ? shortModel(btw.model) : '';

    const tokLine = btw.totalTokensProcessed > 0
      ? `<div class="step-tokens-inline">
           <span style="color:var(--ci-cache)">${fmtTok(btw.totalCacheRead)} cached</span>
           <span style="color:var(--ci-new)">+${fmtTok(btw.totalNewInput)} new</span>
           <span style="color:var(--ci-out)">${fmtTok(btw.totalOutput)} out</span>
           <span>(${fmtPct(btw.overallCacheHitRate)})</span>
           ${btwUsd.hasAnyPriced ? `<span class="usd-val">· ${btwUsd.isPartial ? '~' : ''}${fmtUsd(btwUsd.totalUsd)}</span>` : ''}
         </div>`
      : '';

    const extraPills = [];
    if (btw.status === 'running') {
      extraPills.push('<span class="pill pill-new">running</span>');
    }
    if (btw.toolCallCount > 0) {
      extraPills.push(`<span class="pill">${btw.toolCallCount} tool${btw.toolCallCount === 1 ? '' : 's'}</span>`);
    }
    if (btw.errorCount > 0) {
      extraPills.push(`<span class="pill pill-err">${btw.errorCount} err</span>`);
    }

    return `
      <div class="step-item btw${btw.errorCount > 0 ? ' has-error' : ''}" data-step-card="${esc(key)}">
        <button class="step-row-btn" type="button" data-btw-id="${esc(btw.conversationId)}" aria-expanded="${isOpen}">
          <div class="step-row-top">
            <div class="step-row-left">
              <span class="step-idx">@#${btw.forkStepIndex}</span>
              <span class="pill pill-btw">/btw</span>
              ${modelLabel ? `<span class="pill pill-mono" title="${esc(btw.model)}">${esc(modelLabel)}</span>` : ''}
              <span class="pill">${btw.totalSteps} step${btw.totalSteps === 1 ? '' : 's'}</span>
              ${extraPills.join('')}
            </div>
            <span class="step-time">${esc(fmtTime(btw.createdAt))}</span>
          </div>
          <div class="step-preview"><strong>Q:</strong> ${esc(btw.questionPreview)}</div>
          ${btw.answerPreview ? `<div class="btw-answer-preview"><strong>A:</strong> ${esc(btw.answerPreview)}</div>` : ''}
          ${tokLine}
        </button>
        ${isOpen ? renderBtwDrawer(btw) : ''}
      </div>
    `;
  }

  function renderBtwDrawer(btw) {
    const key = `btw:${btw.conversationId}`;
    const blocks = [];
    const models = subagentModels(btw);
    const btwUsd = computeModelsUsdSummary(models);
    const fullEntry = state.fullSteps.get(key);
    const fullData = fullEntry?.status === 'loaded' ? fullEntry.data : null;

    if (btw.totalTokensProcessed > 0) {
      blocks.push(`
        <div class="drawer-grid">
          <div class="drawer-stat"><div class="drawer-stat-k">Cached Read</div><div class="drawer-stat-v" style="color:var(--ci-cache)">${fmtExact(btw.totalCacheRead)}</div></div>
          <div class="drawer-stat"><div class="drawer-stat-k">New Input</div><div class="drawer-stat-v" style="color:var(--ci-new)">${fmtExact(btw.totalNewInput)}</div></div>
          <div class="drawer-stat"><div class="drawer-stat-k">Output</div><div class="drawer-stat-v" style="color:var(--ci-out)">${fmtExact(btw.totalOutput)}</div></div>
          <div class="drawer-stat"><div class="drawer-stat-k">Total Tokens</div><div class="drawer-stat-v">${fmtExact(btw.totalTokensProcessed)}</div></div>
          <div class="drawer-stat"><div class="drawer-stat-k">Cache Hit</div><div class="drawer-stat-v">${fmtPct(btw.overallCacheHitRate)}</div></div>
          ${btwUsd.hasAnyPriced ? `<div class="drawer-stat"><div class="drawer-stat-k">Est. USD</div><div class="drawer-stat-v">${btwUsd.isPartial ? '~' : ''}${fmtUsd(btwUsd.totalUsd)}</div></div>` : ''}
        </div>
      `);
    }

    const meta = [
      `side-question id: ${shortId(btw.conversationId)}`,
      `forked at #${btw.forkStepIndex}`,
      `status: ${btw.status}`,
      btw.model ? `model: ${btw.model}` : '',
      `${btw.modelSteps} model · ${btw.toolCallCount} tools`,
    ].filter(Boolean);
    blocks.push(`<div class="drawer-meta-row"><span class="muted-note">${esc(meta.join(' · '))}</span></div>`);

    // Question block
    blocks.push(`
      <div>
        <div class="drawer-label">/btw Request</div>
        <div class="btw-question-box">${esc(btw.question || btw.questionPreview)}</div>
      </div>
    `);

    // Answer block
    const answerText = fullData ? fullData.content : btw.answer;
    if (answerText) {
      const viewKey = `btw:${btw.conversationId}`;
      const mode = getViewMode(viewKey, 'PLANNER_RESPONSE');
      const isTall = state.expandedHeights.has(viewKey);
      const ansLen = fullData ? fullData.contentLength : answerText.length;
      const isClipped = fullData ? fullData.contentCapped : btw.answerTruncated;
      const bodyHtml = mode === 'md'
        ? `<div class="md-body${isTall ? ' expanded' : ''}">${renderMarkdown(answerText)}</div>`
        : `<pre class="code-block${isTall ? ' expanded' : ''}">${esc(answerText)}${isClipped ? '\n…' : ''}</pre>`;

      let fullStatusPill = '';
      if (fullEntry?.status === 'loading') {
        fullStatusPill = '<span class="pill pill-new">Loading full…</span>';
      } else if (fullData) {
        fullStatusPill = `<span class="pill pill-cache">Full · ${esc(fullData.sourceFile)}</span>`;
      } else if (btw.answerTruncated && btw.answerStepIndex != null) {
        fullStatusPill = `<button class="mini-btn" type="button" data-load-full-btw>Load full</button>`;
      }

      blocks.push(`
        <div>
          <div class="content-toolbar">
            <div class="content-toolbar-left">
              <span class="drawer-label" style="margin:0">/btw Answer</span>
              <span class="muted-note">${esc(fmtChars(ansLen))}</span>
              ${fullStatusPill}
            </div>
            <div class="content-toolbar-right">
              <div class="seg-toggle" role="group" aria-label="Format">
                <button class="seg-btn${mode === 'md' ? ' active' : ''}" type="button" data-set-mode="${esc(viewKey)}" data-mode="md">Markdown</button>
                <button class="seg-btn${mode === 'plain' ? ' active' : ''}" type="button" data-set-mode="${esc(viewKey)}" data-mode="plain">Plain</button>
              </div>
              <button class="mini-btn" type="button" data-toggle-height="${esc(viewKey)}">${isTall ? 'Collapse height' : 'Full height'}</button>
              <button class="mini-btn" type="button" data-copy-btw-answer>Copy</button>
            </div>
          </div>
          ${bodyHtml}
        </div>
      `);
    } else if (btw.status === 'running') {
      blocks.push('<div class="muted-note">Waiting for /btw answer…</div>');
    }

    // Internal /btw thread turns (tool calls, follow-up questions, intermediate replies)
    const threadSteps = btw.steps || [];
    if (threadSteps.length > 0) {
      const threadOpen = state.openBtwThreads.has(btw.conversationId);
      const turnsHtml = threadSteps.map((st) => {
        const tokPart = st.totalContext != null
          ? `<div class="step-tokens-inline"><span style="color:var(--ci-cache)">${fmtTok(st.cacheReadTokens)} cached</span><span style="color:var(--ci-new)">+${fmtTok(st.inputTokens)} new</span><span style="color:var(--ci-out)">${fmtTok(st.outputTokens)} out</span><span>(${fmtPct(st.cacheHitRate)})</span></div>`
          : '';
        const cleanReq = (raw) => {
          const s = String(raw || '').trim();
          const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
          return m ? m[1].trim() : s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
        };
        const bodyPreview = st.type === 'USER_INPUT'
          ? (cleanReq(st.content) || st.preview)
          : st.preview;
        return `
          <div class="btw-turn-card">
            <div class="step-row-top">
              <div class="step-row-left">
                <span class="step-idx">#${st.stepIndex}</span>
                ${typeBadge(st)}
                ${st.model ? `<span class="pill pill-mono">${esc(shortModel(st.model))}</span>` : ''}
                ${st.exitCode != null && st.exitCode !== 0 ? `<span class="pill pill-err">exit ${st.exitCode}</span>` : ''}
              </div>
              <span class="step-time">${esc(fmtTime(st.createdAt))}</span>
            </div>
            <div class="step-preview" style="white-space:normal">${esc(bodyPreview)}</div>
            ${tokPart}
          </div>
        `;
      }).join('');

      blocks.push(`
        <details class="inline-details" data-btw-thread-details ${threadOpen ? 'open' : ''}>
          <summary>All ${threadSteps.length} steps in /btw thread</summary>
          <div class="btw-thread-list">${turnsHtml}</div>
        </details>
      `);
    }

    return `<div class="step-drawer">${blocks.join('')}</div>`;
  }

  function typeBadge(st) {
    switch (st.type) {
      case 'PLANNER_RESPONSE': return '<span class="pill pill-new">Model</span>';
      case 'GENERIC': return `<span class="pill">${esc(st.pairedToolName || 'Tool')}</span>`;
      case 'USER_INPUT': return '<span class="pill pill-cache">User</span>';
      case 'SIDE_QUESTION': return '<span class="pill pill-btw">/btw</span>';
      case 'CHECKPOINT': return '<span class="pill pill-cp">Compaction</span>';
      case 'SYSTEM_MESSAGE': return '<span class="pill pill-sys">System</span>';
      case 'ERROR_MESSAGE': return '<span class="pill pill-err">Error</span>';
      default: return `<span class="pill">${esc(st.type || 'Step')}</span>`;
    }
  }

  function renderStepItem(st) {
    const uid = stepUid(st);
    const key = String(uid);
    const isOpen = state.expandedSteps.has(key);
    const isRaw = state.rawOpenSteps.has(uid);
    const cls = [
      'step-item',
      st.type === 'CHECKPOINT' ? 'checkpoint' : '',
      st.hasError ? 'has-error' : '',
      st.undone ? 'undone' : '',
    ].filter(Boolean).join(' ');

    const tokLine = st.totalContext != null
      ? `<div class="step-tokens-inline">
           <span style="color:var(--ci-cache)">${fmtTok(st.cacheReadTokens)} cached</span>
           <span style="color:var(--ci-new)">+${fmtTok(st.inputTokens)} new</span>
           <span style="color:var(--ci-out)">${fmtTok(st.outputTokens)} out</span>
           <span>(${fmtPct(st.cacheHitRate)})</span>
         </div>`
      : '';

    const extraPills = [];
    if (st.undone) {
      extraPills.push(`<span class="pill pill-sys" title="Removed by Undo (Rewind #${st.rewindId || 1})">Undone</span>`);
    }
    if (st.exitCode != null && st.exitCode !== 0) {
      extraPills.push(`<span class="pill pill-err">exit ${st.exitCode}</span>`);
    }
    if (st.truncatedFields && st.truncatedFields.length > 0) {
      extraPills.push(`<span class="pill pill-out">truncated</span>`);
    }
    if (st.modelChanged) {
      extraPills.push(`<span class="pill pill-out">model switch</span>`);
    }

    const modelPill = st.model
      ? `<span class="pill pill-mono"${st.modelInferred ? ` title="Inferred from previous model step (${esc(st.model)})"` : ` title="${esc(st.model)}"`}>${st.modelInferred ? '~' : ''}${esc(shortModel(st.model))}</span>`
      : '';

    return `
      <div class="${cls}" data-step-card="${uid}">
        <button class="step-row-btn" type="button" data-step-uid="${uid}" aria-expanded="${isOpen}">
          <div class="step-row-top">
            <div class="step-row-left">
              <span class="step-idx">#${st.stepIndex}</span>
              ${typeBadge(st)}
              ${modelPill}
              ${extraPills.join('')}
            </div>
            <span class="step-time">${esc(fmtTime(st.createdAt))}</span>
          </div>
          <div class="step-preview">${esc(st.preview)}</div>
          ${tokLine}
        </button>
        ${isOpen ? renderStepDrawer(st, isRaw) : ''}
      </div>
    `;
  }

  function renderStepDrawer(st, isRaw) {
    const uid = stepUid(st);
    const blocks = [];
    const fullEntry = state.fullSteps.get(uid);
    const fullData = fullEntry?.status === 'loaded' ? fullEntry.data : null;

    // Token breakdown grid for model steps
    if (st.totalContext != null) {
      const stepEst = estimateTokensUsd(st.model, st.cacheReadTokens, st.inputTokens, st.outputTokens);
      blocks.push(`
        <div class="drawer-grid">
          <div class="drawer-stat"><div class="drawer-stat-k">Cached Read</div><div class="drawer-stat-v" style="color:var(--ci-cache)">${fmtExact(st.cacheReadTokens)}</div></div>
          <div class="drawer-stat"><div class="drawer-stat-k">New Input</div><div class="drawer-stat-v" style="color:var(--ci-new)">${fmtExact(st.inputTokens)}</div></div>
          <div class="drawer-stat"><div class="drawer-stat-k">Output</div><div class="drawer-stat-v" style="color:var(--ci-out)">${fmtExact(st.outputTokens)}</div></div>
          <div class="drawer-stat"><div class="drawer-stat-k">Total Context</div><div class="drawer-stat-v">${fmtExact(st.totalContext)}</div></div>
          <div class="drawer-stat"><div class="drawer-stat-k">Cache Hit</div><div class="drawer-stat-v">${fmtPct(st.cacheHitRate)}</div></div>
          ${stepEst ? `<div class="drawer-stat"><div class="drawer-stat-k">Est. USD</div><div class="drawer-stat-v">${fmtUsd(stepEst.totalUsd)}</div></div>` : ''}
        </div>
      `);
    }

    // Metadata pills + full-version status
    const meta = [
      `source: ${st.source || '—'}`,
      `status: ${st.status || '—'}`,
      st.undone ? `undone (rewind #${st.rewindId || 1})` : '',
      st.model ? `model: ${st.model}${st.modelInferred ? ' (inferred from previous step)' : ''}` : '',
      st.exitCode != null ? `exit_code: ${st.exitCode}` : '',
      st.errorCode ? `error_code: ${st.errorCode}` : '',
      st.truncatedFields?.length ? `truncated_fields: ${st.truncatedFields.join(', ')}` : '',
    ].filter(Boolean);

    let fullStatusHtml = '';
    if (fullEntry?.status === 'loading') {
      fullStatusHtml = '<span class="pill pill-new">Loading full version…</span>';
    } else if (fullData) {
      fullStatusHtml = `<span class="pill pill-cache" title="Loaded untruncated from ${esc(fullData.sourceFile)}">Full · ${esc(fullData.sourceFile)}</span>`;
    } else if (fullEntry?.status === 'error') {
      fullStatusHtml = `<span class="pill pill-err" title="${esc(fullEntry.error)}">Full load failed</span>`;
    }

    blocks.push(
      `<div class="drawer-meta-row"><span class="muted-note">${esc(meta.join(' · '))}</span>${fullStatusHtml}</div>`
    );

    // Error box
    const errorText = fullData ? fullData.error : st.error;
    if (errorText) {
      blocks.push(`<div><div class="drawer-label" style="color:var(--ci-err)">Error</div><pre class="code-block" style="border-color:var(--ci-err)">${esc(errorText)}</pre></div>`);
    }

    // Tool calls (show full untruncated args once full version is loaded)
    const toolCalls = fullData && fullData.toolCalls.length > 0 ? fullData.toolCalls : st.toolCalls;
    if (toolCalls && toolCalls.length > 0) {
      const tcText = toolCalls.map((tc, i) => {
        const argLines = Object.entries(tc.args || {}).map(([k, v]) => `  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n');
        return `${i + 1}. ${tc.name}${tc.summary && tc.summary !== tc.name ? ` — ${tc.summary}` : ''}${argLines ? `\n${argLines}` : ''}`;
      }).join('\n\n');
      blocks.push(`<div><div class="drawer-label">Tool Calls (${toolCalls.length})</div><pre class="code-block">${esc(tcText)}</pre></div>`);
    }

    // Thinking preview (formatted as Markdown)
    const thinkingText = fullData ? fullData.thinking : st.thinking;
    if (thinkingText) {
      const thinkOpen = state.openThinking.has(uid);
      const thinkLen = fullData ? fullData.thinkingLength : thinkingText.length;
      const thinkClipped = fullData ? fullData.thinkingCapped : st.thinkingTruncated;
      blocks.push(`
        <details class="inline-details" data-thinking-details="${uid}" ${thinkOpen ? 'open' : ''}>
          <summary>Thinking (${esc(fmtChars(thinkLen))}${thinkClipped ? ', capped' : fullData ? ', full' : ''})</summary>
          <div class="md-body" style="margin-top:5px">${renderMarkdown(thinkingText)}</div>
        </details>
      `);
    }

    // Content (compaction summary, system message, prompt, reply, or tool output)
    const contentText = fullData ? fullData.content : st.content;
    if (contentText) {
      const label = st.type === 'CHECKPOINT'
        ? 'Compaction Summary'
        : st.type === 'SYSTEM_MESSAGE'
          ? 'System Message Payload'
          : 'Content';
      const contentLen = fullData ? fullData.contentLength : contentText.length;
      const isClipped = fullData ? fullData.contentCapped : st.contentTruncated;
      const viewKey = `step:${uid}`;
      const mode = getViewMode(viewKey, st.type);
      const isTall = state.expandedHeights.has(viewKey);

      const contentBody = mode === 'md'
        ? `<div class="md-body${isTall ? ' expanded' : ''}">${renderMarkdown(contentText)}</div>`
        : `<pre class="code-block${isTall ? ' expanded' : ''}">${esc(contentText)}${isClipped ? '\n…' : ''}</pre>`;

      blocks.push(`
        <div>
          <div class="content-toolbar">
            <div class="content-toolbar-left">
              <span class="drawer-label" style="margin:0">${label}</span>
              <span class="muted-note">${esc(fmtChars(contentLen))}${isClipped ? ' (capped)' : ''}</span>
            </div>
            <div class="content-toolbar-right">
              <div class="seg-toggle" role="group" aria-label="Format">
                <button class="seg-btn${mode === 'md' ? ' active' : ''}" type="button" data-set-mode="${viewKey}" data-mode="md">Markdown</button>
                <button class="seg-btn${mode === 'plain' ? ' active' : ''}" type="button" data-set-mode="${viewKey}" data-mode="plain">Plain</button>
              </div>
              <button class="mini-btn" type="button" data-toggle-height="${viewKey}">${isTall ? 'Collapse height' : 'Full height'}</button>
              <button class="mini-btn" type="button" data-copy-content="${uid}">Copy</button>
            </div>
          </div>
          ${contentBody}
        </div>
      `);
    }

    // Raw JSON toggle (uses full untruncated JSON when loaded)
    const rawSource = fullData ? fullData.rawJson : st.rawJson;
    const rawIsClipped = fullData ? fullData.rawCapped : st.rawTruncated;
    let prettyRaw = rawSource;
    if (isRaw) {
      try {
        prettyRaw = JSON.stringify(JSON.parse(rawSource), null, 2);
      } catch {
        // Keep raw line if clipped before closing brace
      }
    }

    const loadFullBtn = !fullData
      ? `<button class="secondary-btn" type="button" data-load-full="${uid}" ${fullEntry?.status === 'loading' ? 'disabled' : ''}>${fullEntry?.status === 'loading' ? 'Loading full…' : 'Load full version'}</button>`
      : '';

    blocks.push(`
      <div class="drawer-actions">
        ${loadFullBtn}
        <button class="secondary-btn" type="button" data-toggle-raw="${uid}">${isRaw ? 'Hide Raw JSON' : 'Show Raw JSON'}</button>
        <button class="secondary-btn" type="button" data-copy-raw="${uid}">Copy JSON</button>
      </div>
      ${isRaw ? `<pre class="code-block">${esc(prettyRaw)}${rawIsClipped ? '\n… (raw line clipped)' : ''}</pre>` : ''}
    `);

    return `<div class="step-drawer">${blocks.join('')}</div>`;
  }

  function bindContentControls(container) {
    container.querySelectorAll('[data-set-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.viewModes.set(btn.dataset.setMode, btn.dataset.mode);
        if (state.data) {
          renderCompactions(state.data);
          renderSteps(state.data);
        }
      });
    });

    container.querySelectorAll('[data-toggle-height]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.toggleHeight;
        if (state.expandedHeights.has(key)) {
          state.expandedHeights.delete(key);
        } else {
          state.expandedHeights.add(key);
        }
        if (state.data) {
          renderCompactions(state.data);
          renderSteps(state.data);
        }
      });
    });
  }

  function jumpToStep(targetUid) {
    state.filter = 'all';
    state.search = '';
    $('step-search').value = '';

    const rawMatch = findStepByUid(state.data?.steps, targetUid);
    const uid = rawMatch ? stepUid(rawMatch) : targetUid;
    const key = String(uid);
    if (rawMatch?.undone && !state.showUndone) {
      state.showUndone = true;
      if (state.data) renderAll();
    }
    state.expandedSteps.add(key);

    // Clear model filter only if the target step is hidden by it.
    let visiblePool = getModelFilteredSteps(state.data);
    if (isModelFiltered() && !visiblePool.some((s) => itemCardKey(s) === key)) {
      state.selectedModels.clear();
      if (state.data) {
        renderModelFilterBar(state.data);
        renderKpis(state.data);
        renderTokenBreakdown(state.data);
        renderChart(state.data);
      }
      visiblePool = getModelFilteredSteps(state.data);
    }

    // Ensure the step is inside the mounted page window.
    const ordered = state.newestFirst ? [...visiblePool].reverse() : visiblePool;
    const pos = ordered.findIndex((s) => itemCardKey(s) === key);
    if (pos >= state.stepLimit) {
      state.stepLimit = pos + 25;
    }

    const st = findStepByUid(visiblePool, uid);
    setActiveTab('steps');
    renderSteps(state.data);
    if (needsFullLoad(st)) {
      ensureFullStep(uid, st?.stepIndex);
    }

    requestAnimationFrame(() => {
      const card = document.querySelector(`[data-step-card="${CSS.escape(key)}"]`);
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.classList.add('highlight');
        setTimeout(() => card.classList.remove('highlight'), 1600);
      }
    });
  }

  function jumpToBtw(btwConvId) {
    if (!btwConvId || !state.data) return;
    const key = `btw:${btwConvId}`;
    state.filter = 'all';
    state.search = '';
    $('step-search').value = '';
    state.expandedSteps.add(key);

    let visiblePool = getModelFilteredSteps(state.data);
    if (isModelFiltered() && !visiblePool.some((s) => itemCardKey(s) === key)) {
      state.selectedModels.clear();
      renderModelFilterBar(state.data);
      renderKpis(state.data);
      renderTokenBreakdown(state.data);
      renderChart(state.data);
      visiblePool = getModelFilteredSteps(state.data);
    }

    const ordered = state.newestFirst ? [...visiblePool].reverse() : visiblePool;
    const pos = ordered.findIndex((s) => itemCardKey(s) === key);
    if (pos >= state.stepLimit) {
      state.stepLimit = pos + 25;
    }

    const btw = getSideQuestions(state.data).find((b) => b.conversationId === btwConvId);
    setActiveTab('steps');
    renderSteps(state.data);
    if (btw?.answerTruncated) {
      ensureFullBtwAnswer(btw);
    }

    requestAnimationFrame(() => {
      const card = document.querySelector(`[data-step-card="${CSS.escape(key)}"]`);
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.classList.add('highlight');
        setTimeout(() => card.classList.remove('highlight'), 1600);
      }
    });
  }

  function bindJumpButtons(container) {
    container.querySelectorAll('[data-jump-step]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.jumpStep);
        if (Number.isFinite(idx)) jumpToStep(idx);
      });
    });
  }

  // Toolbar bindings
  $('step-search').addEventListener('input', (ev) => {
    state.search = ev.target.value;
    state.stepLimit = STEP_PAGE_SIZE;
    if (state.data) renderSteps(state.data, false);
  });

  $('btn-sort').addEventListener('click', () => {
    state.newestFirst = !state.newestFirst;
    $('btn-sort').textContent = state.newestFirst ? 'Newest ↓' : 'Oldest ↑';
    if (state.data) renderSteps(state.data, false);
  });

  $('btn-load-more').addEventListener('click', () => {
    state.stepLimit += STEP_PAGE_SIZE;
    if (state.data) renderSteps(state.data);
  });

  // =========================================================================
  // All Chats Global Statistics Tab
  // =========================================================================

  let lastAllBreakdownText = '';
  let allChartCtx = null;

  function toDatetimeLocalValue(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function getAllRangeWindow() {
    const now = Date.now();
    // Floor rolling preset start to the minute and keep upper bound open (null = "now")
    // so live steps are never cut off and ETag caching works within each minute.
    const floorMin = (ms) => Math.floor(ms / 60_000) * 60_000;
    switch (state.allRangePreset) {
      case '5h': return { fromMs: floorMin(now - 5 * 3_600_000), toMs: null };
      case '24h': return { fromMs: floorMin(now - 24 * 3_600_000), toMs: null };
      case '7d': return { fromMs: floorMin(now - 7 * 86_400_000), toMs: null };
      case '30d': return { fromMs: floorMin(now - 30 * 86_400_000), toMs: null };
      case 'custom': {
        let f = state.allCustomFrom ? Date.parse(state.allCustomFrom) : NaN;
        let t = state.allCustomTo ? Date.parse(state.allCustomTo) : NaN;
        if (Number.isFinite(f) && Number.isFinite(t) && f > t) {
          const tmp = f;
          f = t;
          t = tmp;
        }
        return {
          fromMs: Number.isFinite(f) ? f : null,
          toMs: Number.isFinite(t) ? t : null,
        };
      }
      default:
        return { fromMs: null, toMs: null };
    }
  }

  function fmtBucketLabel(startMs, granularity) {
    const d = new Date(startMs);
    if (Number.isNaN(d.getTime())) return '';
    if (granularity === '15m' || granularity === '1h') {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    }
    if (granularity === 'day') {
      return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    }
    return `Wk ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
  }

  function fmtBucketRangeTitle(b, granularity) {
    const s = new Date(b.startMs);
    const e = new Date(b.endMs);
    if (Number.isNaN(s.getTime())) return '';
    if (granularity === '15m' || granularity === '1h') {
      const dateStr = s.toLocaleDateString([], { month: 'short', day: 'numeric' });
      const t1 = s.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
      const t2 = e.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
      return `${dateStr}, ${t1} – ${t2}`;
    }
    if (granularity === 'day') {
      return s.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    }
    const endInc = new Date(b.endMs - 86_400_000);
    return `${s.toLocaleDateString([], { month: 'short', day: 'numeric' })} – ${endInc.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`;
  }

  function fmtRelativeShort(iso) {
    if (!iso) return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const diff = Date.now() - ms;
    if (diff < 60_000 && diff >= -5000) return 'just now';
    if (diff >= 0 && diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
    if (diff >= 0 && diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
    const d = new Date(ms);
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  async function fetchAllChats(force = false) {
    if (state.allChatsInFlight && !force) return;
    const reqSeq = ++state.allChatsReqSeq;
    state.allChatsInFlight = true;
    state.allChatsError = '';

    if (!state.allChatsData) {
      const note = $('all-status-note');
      if (note) {
        note.textContent = 'Scanning transcripts across all chats…';
        note.classList.remove('hidden');
      }
      $('all-chats-body')?.classList.add('hidden');
    }

    try {
      const { fromMs, toMs } = getAllRangeWindow();
      const qs = new URLSearchParams();
      if (fromMs !== null) qs.set('from', String(Math.floor(fromMs)));
      if (toMs !== null) qs.set('to', String(Math.floor(toMs)));
      qs.set('tzOffset', String(new Date().getTimezoneOffset()));
      if (state.allChatsEtag && !force) qs.set('etag', state.allChatsEtag);

      const res = await getJson(`/api/all-chats?${qs.toString()}`);

      // Drop out-of-order responses from superseded filter/range requests.
      if (reqSeq !== state.allChatsReqSeq) return;

      state.allChatsLastFetchMs = Date.now();

      if (
        typeof res.ratesKey === 'string' &&
        state.ratesLoadedFromDisk &&
        !state.ratesSaveTimer &&
        state.ratesSyncStatus !== 'saving' &&
        res.ratesKey !== state.ratesStatKey
      ) {
        loadRatesFromDisk(false);
      }

      if (res.unchanged) return;

      state.allChatsEtag = res.etag || '';
      state.allChatsData = res;
      const badge = $('badge-all-chats');
      if (badge && res.summary) {
        badge.textContent = String(res.summary.activeChats || 0);
        badge.classList.remove('hidden');
      }
      renderAllChats();
    } catch (err) {
      if (reqSeq !== state.allChatsReqSeq) return;
      state.allChatsError = err?.message || 'Failed to load global statistics';
      console.error('[chat-inspector] all-chats error:', err);
      renderAllChats();
    } finally {
      if (reqSeq === state.allChatsReqSeq) {
        state.allChatsInFlight = false;
      }
    }
  }

  function computeAllChatsView(d) {
    const rawModels = d.summary?.modelsUsed || [];
    if (rawModels.length < 2) {
      state.allSelectedModels.clear();
    } else {
      const availableSet = new Set(rawModels.map((m) => m.model));
      for (const m of [...state.allSelectedModels]) {
        if (!availableSet.has(m)) state.allSelectedModels.delete(m);
      }
      if (state.allSelectedModels.size === rawModels.length) {
        state.allSelectedModels.clear();
      }
    }

    const filtered = state.allSelectedModels.size > 0;
    const sel = state.allSelectedModels;

    const chats = [];
    for (const c of d.chats || []) {
      if (!filtered) {
        const usd = computeModelsUsdSummary(c.modelsUsed || []);
        chats.push({ ...c, usd });
        continue;
      }
      const matchedModels = (c.modelsUsed || []).filter((m) => sel.has(m.model));
      if (matchedModels.length === 0) continue;
      let newIn = 0;
      let cache = 0;
      let out = 0;
      let mSteps = 0;
      let cps = 0;
      for (const m of matchedModels) {
        newIn += m.newInput || 0;
        cache += m.cacheRead || 0;
        out += m.output || 0;
        mSteps += m.steps || 0;
        cps += m.compactions || 0;
      }
      const totIn = newIn + cache;
      const usd = computeModelsUsdSummary(matchedModels);
      chats.push({
        ...c,
        totalNewInput: newIn,
        totalCacheRead: cache,
        totalOutput: out,
        totalTokensProcessed: newIn + cache + out,
        overallCacheHitRate: totIn > 0 ? cache / totIn : null,
        modelSteps: mSteps,
        compactionCount: cps,
        modelsUsed: matchedModels,
        latestModel: matchedModels[0]?.model || c.latestModel,
        usd,
      });
    }

    const modelsUsed = filtered ? rawModels.filter((m) => sel.has(m.model)) : rawModels;
    let totalNewInput = 0;
    let totalCacheRead = 0;
    let totalOutput = 0;
    let modelSteps = 0;
    let compactionCount = 0;
    if (filtered) {
      for (const m of modelsUsed) {
        totalNewInput += m.newInput || 0;
        totalCacheRead += m.cacheRead || 0;
        totalOutput += m.output || 0;
        modelSteps += m.steps || 0;
        compactionCount += m.compactions || 0;
      }
    } else {
      totalNewInput = d.summary.totalNewInput || 0;
      totalCacheRead = d.summary.totalCacheRead || 0;
      totalOutput = d.summary.totalOutput || 0;
      modelSteps = d.summary.modelSteps || 0;
      compactionCount = d.summary.compactionCount || 0;
    }

    const totalIn = totalNewInput + totalCacheRead;
    const usd = computeModelsUsdSummary(modelsUsed);

    const buckets = (d.buckets || []).map((b) => {
      const bm = filtered ? (b.byModel || []).filter((m) => sel.has(m.model)) : (b.byModel || []);
      let cacheRead = 0;
      let newInput = 0;
      let output = 0;
      let bSteps = 0;
      let bCps = 0;
      if (filtered) {
        for (const m of bm) {
          cacheRead += m.cacheRead || 0;
          newInput += m.newInput || 0;
          output += m.output || 0;
          bSteps += m.steps || 0;
          bCps += m.compactions || 0;
        }
      } else {
        cacheRead = b.cacheRead || 0;
        newInput = b.newInput || 0;
        output = b.output || 0;
        bSteps = b.modelSteps || 0;
        bCps = b.compactions || 0;
      }
      const bUsd = computeModelsUsdSummary(bm);
      return {
        startMs: b.startMs,
        endMs: b.endMs,
        cacheRead,
        newInput,
        output,
        totalTokens: cacheRead + newInput + output,
        modelSteps: bSteps,
        compactions: bCps,
        chatCount: filtered ? null : b.chatCount,
        byModel: bm,
        usd: bUsd,
      };
    });

    return {
      filtered,
      rawModels,
      modelsUsed,
      range: d.range || {},
      summary: {
        ...d.summary,
        activeChats: chats.length,
        totalNewInput,
        totalCacheRead,
        totalOutput,
        totalTokensProcessed: totalNewInput + totalCacheRead + totalOutput,
        overallCacheHitRate: totalIn > 0 ? totalCacheRead / totalIn : null,
        modelSteps,
        compactionCount,
      },
      usd,
      buckets,
      chats,
    };
  }

  function renderAllRangeBar(d, view) {
    document.querySelectorAll('#all-range-presets [data-all-range]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.allRange === state.allRangePreset);
    });

    const customEl = $('all-custom-range');
    if (customEl) {
      customEl.classList.toggle('hidden', state.allRangePreset !== 'custom');
    }

    const metaEl = $('all-range-meta');
    if (!metaEl) return;
    if (!d || !d.summary) {
      metaEl.textContent = '';
      return;
    }

    const parts = [];
    if (d.range?.effectiveFromMs && d.range?.effectiveToMs) {
      const f = new Date(d.range.effectiveFromMs).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
      const t = new Date(d.range.effectiveToMs).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
      parts.push(`<span>${esc(f)} → ${esc(t)}</span>`);
    }
    if (view.filtered) {
      parts.push(`<span>${view.summary.activeChats} of ${d.summary.activeChats} chats match model filter</span>`);
    } else if (state.allRangePreset !== 'all') {
      parts.push(`<span>${view.summary.activeChats} of ${d.summary.totalChats} chats active</span>`);
    } else {
      parts.push(`<span>${d.summary.totalChats} chats indexed</span>`);
    }
    if (!view.filtered && d.summary.undoneSteps > 0) {
      parts.push(`<span class="pill pill-sys" title="Undone/rewound steps still consumed real model tokens and are included in All Chats totals">incl. ${fmtExact(d.summary.undoneSteps)} rewound (${fmtTok(d.summary.undoneTokens)})</span>`);
    }
    patchHtmlIfChanged(metaEl, parts.join(' · '));
  }

  function renderAllModelFilterBar(view) {
    const bar = $('all-model-filter-bar');
    if (!bar) return;
    const models = view.rawModels || [];
    if (models.length < 2) {
      bar.classList.add('hidden');
      patchHtmlIfChanged(bar, '');
      return;
    }
    bar.classList.remove('hidden');

    const totalAll = models.reduce((acc, m) => acc + (m.newInput || 0) + (m.cacheRead || 0) + (m.output || 0), 0);
    const allActive = state.allSelectedModels.size === 0;
    const chips = [
      `<button class="model-chip${allActive ? ' active' : ''}" type="button" data-all-model="__all__" aria-pressed="${allActive}">All (${models.length})</button>`,
      ...models.map((m) => {
        const tot = (m.newInput || 0) + (m.cacheRead || 0) + (m.output || 0);
        const active = state.allSelectedModels.has(m.model);
        const share = totalAll > 0 ? fmtShare(tot, totalAll) : '';
        return `<button class="model-chip${active ? ' active' : ''}" type="button" data-all-model="${esc(m.model)}" aria-pressed="${active}" title="${esc(m.model)} · ${fmtExact(tot)} tokens">${esc(shortModel(m.model))}${share ? ` <span class="model-chip-pct">${share}</span>` : ''}</button>`;
      }),
    ];

    patchHtmlIfChanged(bar, chips.join(''), () => {
      bar.querySelectorAll('[data-all-model]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const m = btn.dataset.allModel;
          if (m === '__all__') {
            state.allSelectedModels.clear();
          } else if (state.allSelectedModels.has(m)) {
            state.allSelectedModels.delete(m);
          } else {
            state.allSelectedModels.add(m);
          }
          state.allChatLimit = ALL_CHATS_PAGE_SIZE;
          renderAllChats();
        });
      });
    });
  }

  function renderAllKpis(view) {
    const s = view.summary;
    const usd = view.usd;

    $('all-kpi-total').textContent = fmtTok(s.totalTokensProcessed);
    const usdPill = $('all-kpi-total-usd');
    if (usdPill) {
      if (usd.hasAnyPriced && !usd.isPartial) {
        usdPill.textContent = fmtUsd(usd.totalUsd);
        usdPill.title = `Estimated API-equivalent cost across ${view.modelsUsed.length} model(s)`;
        usdPill.classList.remove('hidden');
      } else if (usd.hasAnyPriced && usd.isPartial) {
        usdPill.textContent = `~${fmtUsd(usd.totalUsd)}+`;
        usdPill.title = `Partial estimate: missing rates for ${usd.unpricedFamilies.join(', ')}`;
        usdPill.classList.remove('hidden');
      } else {
        usdPill.classList.add('hidden');
      }
    }

    const total = s.totalTokensProcessed || 0;
    const cPct = total > 0 ? (s.totalCacheRead / total) * 100 : 0;
    const nPct = total > 0 ? (s.totalNewInput / total) * 100 : 0;
    const oPct = total > 0 ? (s.totalOutput / total) * 100 : 0;
    patchHtmlIfChanged($('all-kpi-token-bar'), total > 0
      ? `<span class="seg-cache" style="width:${cPct.toFixed(2)}%"></span><span class="seg-new" style="width:${nPct.toFixed(2)}%"></span><span class="seg-out" style="width:${oPct.toFixed(2)}%"></span>`
      : '');
    $('all-kpi-total-sub').textContent = `${fmtTok(s.totalNewInput)} new · ${fmtTok(s.totalOutput)} out`;

    $('all-kpi-cache').textContent = fmtPct(s.overallCacheHitRate);
    $('all-kpi-cache').style.color = s.overallCacheHitRate != null && s.overallCacheHitRate >= 0.7 ? 'var(--ci-cache)' : '';
    const savedStr = usd.hasAnyPriced && usd.savedUsd > 0 ? ` · saved ${fmtUsd(usd.savedUsd)}` : '';
    $('all-kpi-cache-sub').textContent = `${fmtTok(s.totalCacheRead)} cached${savedStr}`;

    $('all-kpi-chats').textContent = `${s.activeChats} chat${s.activeChats === 1 ? '' : 's'}`;
    const threadParts = [];
    if (!view.filtered) {
      if (s.subagentCount > 0) threadParts.push(`+${s.subagentCount} sub`);
      if (s.sideQuestionCount > 0) threadParts.push(`+${s.sideQuestionCount} /btw`);
    }
    if (s.activeChats > 0 && s.totalTokensProcessed > 0) {
      threadParts.push(`avg ${fmtTok(s.totalTokensProcessed / s.activeChats)}/chat`);
    }
    $('all-kpi-chats-sub').textContent = threadParts.join(' · ') || 'No threads in window';

    const stepsVal = view.filtered ? (s.modelSteps + s.compactionCount) : s.totalSteps;
    $('all-kpi-steps').textContent = `${fmtExact(stepsVal)} ${view.filtered ? 'model steps' : 'steps'}`;
    const actParts = [];
    if (view.filtered) {
      actParts.push(`${fmtExact(s.modelSteps)} resp`);
      if (s.compactionCount > 0) actParts.push(`${s.compactionCount} compact`);
    } else {
      actParts.push(`${fmtExact(s.userTurns)} turns`);
      actParts.push(`${fmtExact(s.toolCallCount)} tools`);
      if (s.compactionCount > 0) actParts.push(`${s.compactionCount} compact`);
      if (s.errorCount > 0) actParts.push(`${s.errorCount} err`);
    }
    $('all-kpi-steps-sub').textContent = actParts.join(' · ');
  }

  function renderAllTokenBreakdown(view) {
    const body = $('all-token-breakdown-body');
    const ratesBtn = $('btn-all-usd-rates');
    const s = view.summary;
    const usd = view.usd;
    const showUsdCol = usd.hasAnyPriced;
    const tilde = usd.isPartial ? '~' : '';

    if (ratesBtn) {
      ratesBtn.classList.toggle('active', state.allRatesOpen);
      ratesBtn.setAttribute('aria-expanded', String(state.allRatesOpen));
      ratesBtn.textContent = showUsdCol
        ? `$ Rates (${usd.pricedModels}/${usd.consideredModels})`
        : '$ Rates';
    }

    const total = s.totalTokensProcessed || 0;
    const rawTotal = (view.rawModels || []).reduce(
      (acc, m) => acc + (m.cacheRead || 0) + (m.newInput || 0) + (m.output || 0),
      0
    );

    const filterNote = view.filtered
      ? `<div style="margin-bottom:6px"><span class="filter-indicator-pill">Filtered: ${esc([...state.allSelectedModels].map(shortModel).join(', '))} (${fmtShare(total, rawTotal)} of total)<button class="filter-clear-btn" type="button" data-all-clear-model-filter title="Clear model filter">×</button></span></div>`
      : '';

    const usdHdr = showUsdCol
      ? `<th class="num">${usd.isPartial ? `Est. USD*<span class="cell-sub-pct">${usd.pricedModels}/${usd.consideredModels} models</span>` : 'Est. USD'}</th>`
      : '';

    const rowsHtml = `
      ${filterNote}
      <table class="token-table">
        <thead>
          <tr>
            <th>Token Type</th>
            <th class="num">Exact Total</th>
            <th class="num">Share</th>
            ${usdHdr}
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><span class="token-type-cell"><i class="swatch swatch-cache"></i>Cached Read</span></td>
            <td class="num" style="color:var(--ci-cache)">${fmtExact(s.totalCacheRead)}</td>
            <td class="num token-share-muted">${fmtShare(s.totalCacheRead, total)}</td>
            ${showUsdCol ? `<td class="num usd-val">${tilde}${fmtUsd(usd.cacheUsd)}</td>` : ''}
          </tr>
          <tr>
            <td><span class="token-type-cell"><i class="swatch swatch-new"></i>New Input</span></td>
            <td class="num" style="color:var(--ci-new)">${fmtExact(s.totalNewInput)}</td>
            <td class="num token-share-muted">${fmtShare(s.totalNewInput, total)}</td>
            ${showUsdCol ? `<td class="num usd-val">${tilde}${fmtUsd(usd.newUsd)}</td>` : ''}
          </tr>
          <tr>
            <td><span class="token-type-cell"><i class="swatch swatch-out"></i>Output</span></td>
            <td class="num" style="color:var(--ci-out)">${fmtExact(s.totalOutput)}</td>
            <td class="num token-share-muted">${fmtShare(s.totalOutput, total)}</td>
            ${showUsdCol ? `<td class="num usd-val">${tilde}${fmtUsd(usd.outUsd)}</td>` : ''}
          </tr>
          <tr class="total-row">
            <td><span class="token-type-cell"><i class="swatch swatch-total"></i>Total</span></td>
            <td class="num">${fmtExact(total)}</td>
            <td class="num token-share-muted">${view.filtered ? fmtShare(total, rawTotal) : (total > 0 ? '100%' : '—')}</td>
            ${showUsdCol ? `<td class="num usd-val" title="${usd.isPartial ? `Partial estimate covering ${fmtShare(usd.pricedTokens, usd.consideredTokens)} of tokens (${usd.pricedModels}/${usd.consideredModels} models)` : 'Estimated total USD based on your configured rates'}">${tilde}${fmtUsd(usd.totalUsd)}</td>` : ''}
          </tr>
        </tbody>
      </table>
    `;

    const stripParts = [];
    if (showUsdCol && usd.savedUsd > 0.0001) {
      stripParts.push(`
        <div class="usd-savings-strip">
          <span>Context caching saved est. <strong>${tilde}${fmtUsd(usd.savedUsd)}</strong> vs. uncached input</span>
          <span>${usd.isPartial ? `Across ${usd.pricedModels}/${usd.consideredModels} priced models` : 'Est. from your $/1M rates'}</span>
        </div>
      `);
    }
    if (showUsdCol && usd.isPartial) {
      const missingList = usd.unpricedFamilies.slice(0, 3).join(', ') + (usd.unpricedFamilies.length > 3 ? ` +${usd.unpricedFamilies.length - 3}` : '');
      stripParts.push(`
        <div class="usd-unconfigured-strip">
          <span>*Partial est. covers <strong>${fmtShare(usd.pricedTokens, usd.consideredTokens)}</strong> of tokens — missing rate for ${esc(missingList || 'unconfigured model')}.</span>
          <button class="mini-btn" type="button" data-all-open-rates="${esc(usd.unpricedFamilies[0] || '')}">Set rate</button>
        </div>
      `);
    } else if (!showUsdCol && view.rawModels.length > 0 && !state.allRatesOpen) {
      stripParts.push(`
        <div class="usd-unconfigured-strip">
          <span>Set $/1M token rates per model to see estimated USD cost &amp; cache savings.</span>
          <button class="mini-btn" type="button" data-all-open-rates="${esc(usd.unpricedFamilies[0] || '')}">Configure $ rates</button>
        </div>
      `);
    }
    const usdStripHtml = stripParts.join('');

    let modelsHtml = '';
    const allModels = view.rawModels || [];
    if (allModels.length >= 1) {
      const openModels = state.allModelsOpen !== null ? state.allModelsOpen : allModels.length > 1;
      const allModelsUsd = computeModelsUsdSummary(allModels);
      let sumCache = 0;
      let sumNew = 0;
      let sumOut = 0;
      let sumAllUsd = 0;
      let anyModelUsd = false;
      for (const m of allModels) {
        sumCache += m.cacheRead || 0;
        sumNew += m.newInput || 0;
        sumOut += m.output || 0;
        const mEst = allModelsUsd.perModel.get(m.model);
        if (mEst) {
          anyModelUsd = true;
          sumAllUsd += mEst.totalUsd;
        }
      }
      const sumTotal = sumCache + sumNew + sumOut;

      const mRows = allModels.map((m) => {
        const mCache = m.cacheRead || 0;
        const mNew = m.newInput || 0;
        const mOut = m.output || 0;
        const mTot = mCache + mNew + mOut;
        const pctTotal = sumTotal > 0 ? (mTot / sumTotal) * 100 : 0;
        const mEst = allModelsUsd.perModel.get(m.model);
        const rowCls = allModels.length > 1
          ? ('model-row' + (view.filtered ? (state.allSelectedModels.has(m.model) ? ' selected' : ' dimmed') : ''))
          : '';
        const clickAttr = allModels.length > 1 ? ` data-all-model-row="${esc(m.model)}"` : '';
        const famKey = modelRateKey(m.model);
        const usdCell = anyModelUsd
          ? `<td class="num usd-val${mEst ? '' : ' muted'}">${mEst ? `${fmtUsd(mEst.totalUsd)}<span class="cell-sub-pct">${fmtShare(mEst.totalUsd, sumAllUsd)}</span>` : `<button class="mini-btn" type="button" data-all-open-rates="${esc(famKey)}" title="Set $/1M rate for ${esc(famKey)}">Set</button>`}</td>`
          : '';
        return `
          <tr class="${rowCls}"${clickAttr} title="${allModels.length > 1 ? `Click to filter by ${esc(m.model)}` : esc(m.model)}">
            <td class="model-name-cell">${esc(shortModel(m.model))}</td>
            <td class="num token-share-muted">
              ${fmtExact(m.steps)}
              ${m.compactions > 0 ? `<span class="cell-sub-pct">${m.compactions} compact</span>` : ''}
            </td>
            <td class="num" style="color:var(--ci-cache)">
              ${fmtExact(mCache)}
              <span class="cell-sub-pct">${fmtShare(mCache, sumCache)}</span>
            </td>
            <td class="num" style="color:var(--ci-new)">
              ${fmtExact(mNew)}
              <span class="cell-sub-pct">${fmtShare(mNew, sumNew)}</span>
            </td>
            <td class="num" style="color:var(--ci-out)">
              ${fmtExact(mOut)}
              <span class="cell-sub-pct">${fmtShare(mOut, sumOut)}</span>
            </td>
            <td class="num">
              <strong>${fmtExact(mTot)}</strong>
              <span class="cell-sub-pct">${fmtShare(mTot, sumTotal)}</span>
              <span class="share-bar-track"><span class="share-bar-fill" style="width:${pctTotal.toFixed(1)}%"></span></span>
            </td>
            ${usdCell}
          </tr>
        `;
      }).join('');

      const hint = allModels.length > 1 ? ' · click a row to filter' : '';
      modelsHtml = `
        <details class="model-breakdown-details" data-all-models-details ${openModels ? 'open' : ''}>
          <summary>By Model (${allModels.length} model${allModels.length === 1 ? '' : 's'}${hint})</summary>
          <div class="model-table-wrap">
            <table class="token-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th class="num">Steps</th>
                  <th class="num">Cached<span class="cell-sub-pct">% of cached</span></th>
                  <th class="num">New<span class="cell-sub-pct">% of new</span></th>
                  <th class="num">Out<span class="cell-sub-pct">% of out</span></th>
                  <th class="num">Total<span class="cell-sub-pct">% of all</span></th>
                  ${anyModelUsd ? '<th class="num">Est. USD<span class="cell-sub-pct">% of cost</span></th>' : ''}
                </tr>
              </thead>
              <tbody>${mRows}</tbody>
            </table>
          </div>
        </details>
      `;
    }

    const totalUsdLabel = showUsdCol
      ? (usd.isPartial ? `~${fmtUsd(usd.totalUsd)}+` : fmtUsd(usd.totalUsd))
      : '';

    const lines = [
      `All Chats (${state.allRangePreset}) · ${s.activeChats} chats`,
      `Cached Read: ${fmtExact(s.totalCacheRead)} (${fmtShare(s.totalCacheRead, total)})${showUsdCol ? ` · ${tilde}${fmtUsd(usd.cacheUsd)}` : ''}`,
      `New Input:   ${fmtExact(s.totalNewInput)} (${fmtShare(s.totalNewInput, total)})${showUsdCol ? ` · ${tilde}${fmtUsd(usd.newUsd)}` : ''}`,
      `Output:      ${fmtExact(s.totalOutput)} (${fmtShare(s.totalOutput, total)})${showUsdCol ? ` · ${tilde}${fmtUsd(usd.outUsd)}` : ''}`,
      `Total:       ${fmtExact(total)}${showUsdCol ? ` · ${totalUsdLabel}` : ''}`,
    ];
    if (showUsdCol && usd.savedUsd > 0.0001) {
      lines.push(`Est. Cache Savings: ${tilde}${fmtUsd(usd.savedUsd)}`);
    }
    if (view.modelsUsed.length > 0) {
      lines.push('', 'By Model:');
      for (const m of view.modelsUsed) {
        const mTot = (m.newInput || 0) + (m.cacheRead || 0) + (m.output || 0);
        const mEst = estimateTokensUsd(m.model, m.cacheRead, m.newInput, m.output);
        lines.push(`  ${m.model}: ${fmtExact(mTot)} (${fmtShare(mTot, total)})${mEst ? ` · ${fmtUsd(mEst.totalUsd)}` : ''}`);
      }
    }
    lastAllBreakdownText = lines.join('\n');

    patchHtmlIfChanged(body, rowsHtml + usdStripHtml + modelsHtml, (el) => {
      el.querySelector('[data-all-models-details]')?.addEventListener('toggle', (ev) => {
        state.allModelsOpen = ev.target.open;
      });
      el.querySelector('[data-all-clear-model-filter]')?.addEventListener('click', () => {
        state.allSelectedModels.clear();
        state.allChatLimit = ALL_CHATS_PAGE_SIZE;
        renderAllChats();
      });
      el.querySelectorAll('[data-all-model-row]').forEach((row) => {
        row.addEventListener('click', () => {
          const m = row.dataset.allModelRow;
          if (state.allSelectedModels.has(m)) state.allSelectedModels.delete(m);
          else state.allSelectedModels.add(m);
          state.allChatLimit = ALL_CHATS_PAGE_SIZE;
          renderAllChats();
        });
      });
      el.querySelectorAll('[data-all-open-rates]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          toggleAllRatesEditor(true, btn.dataset.allOpenRates || '');
        });
      });
    });
  }

  function renderAllUsageChart(view) {
    const svg = $('all-usage-chart');
    const emptyEl = $('all-chart-empty');
    const legendEl = $('all-chart-legend');
    const granEl = $('all-chart-granularity');
    if (!svg) return;

    const metric = state.allChartMetric;
    document.querySelectorAll('#all-chart-metric-toggle [data-all-metric]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.allMetric === metric);
    });

    const gran = view.range?.granularity || 'day';
    const granLabel = gran === '15m' ? '15m buckets'
      : gran === '1h' ? 'Hourly'
        : gran === 'day' ? 'Daily' : 'Weekly';
    if (granEl) granEl.textContent = granLabel;

    if (legendEl) {
      patchHtmlIfChanged(legendEl, metric === 'usd'
        ? '<span><i class="swatch swatch-cache"></i>Est. USD</span>'
        : '<span><i class="swatch swatch-cache"></i>Cached</span><span><i class="swatch swatch-new"></i>New</span><span><i class="swatch swatch-out"></i>Out</span>');
    }

    const buckets = view.buckets || [];
    const hasData = buckets.some((b) => (metric === 'usd' ? (b.usd?.hasAnyPriced && b.usd.totalUsd > 0) : b.totalTokens > 0));
    if (!hasData || buckets.length === 0) {
      svg.innerHTML = '';
      svg.classList.add('hidden');
      if (emptyEl) {
        if (metric === 'usd' && !view.usd.hasAnyPriced) {
          emptyEl.textContent = 'Configure $ rates above to plot Est. USD over time.';
        } else if (metric === 'usd' && view.usd.hasAnyPriced && view.summary.totalTokensProcessed > 0) {
          emptyEl.textContent = 'Est. USD is $0.00 across this range (configured rates are $0).';
        } else {
          emptyEl.textContent = 'No usage in this time range.';
        }
        emptyEl.classList.remove('hidden');
      }
      allChartCtx = null;
      return;
    }

    svg.classList.remove('hidden');
    emptyEl?.classList.add('hidden');

    const wrap = $('all-chart-wrap');
    const W = Math.max(260, Math.round((wrap?.clientWidth || 340)));
    const H = 174;
    const padL = metric === 'usd' ? 50 : 46;
    const padR = 10;
    const padT = 14;
    const padB = 26;
    const plotW = Math.max(40, W - padL - padR);
    const plotH = H - padT - padB;

    let maxVal = 0;
    for (const b of buckets) {
      const v = metric === 'usd' ? (b.usd?.hasAnyPriced ? b.usd.totalUsd : 0) : b.totalTokens;
      if (v > maxVal) maxVal = v;
    }
    if (maxVal <= 0) maxVal = 1;

    const yFor = (val) => padT + plotH - (val / maxVal) * plotH;
    const fmtY = (val) => (metric === 'usd' ? fmtUsd(val) : fmtTok(val));

    const parts = [];
    // Horizontal gridlines
    for (const frac of [0, 0.5, 1]) {
      const v = maxVal * frac;
      const y = yFor(v);
      parts.push(`<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--ci-grid)" stroke-width="1" />`);
      parts.push(`<text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--ci-fg-muted)" font-size="10" font-family="var(--ci-font-mono)">${esc(fmtY(v))}</text>`);
    }

    const n = buckets.length;
    const slotW = plotW / n;
    const gap = Math.min(4, Math.max(1, slotW * 0.18));
    const barW = Math.min(56, Math.max(2, slotW - gap));

    for (let i = 0; i < n; i++) {
      const b = buckets[i];
      const x = padL + i * slotW + (slotW - barW) / 2;
      if (metric === 'usd') {
        const val = b.usd?.hasAnyPriced ? b.usd.totalUsd : 0;
        if (val > 0) {
          const h = Math.max(1.5, (val / maxVal) * plotH);
          const y = Math.max(padT, padT + plotH - h);
          const opacity = b.usd?.isPartial ? '0.68' : '0.92';
          parts.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${(padT + plotH - y).toFixed(1)}" rx="1.5" fill="var(--ci-cache)" opacity="${opacity}" />`);
        }
      } else if (b.totalTokens > 0) {
        let cum = 0;
        const segs = [
          { v: b.cacheRead, color: 'var(--ci-cache)' },
          { v: b.newInput, color: 'var(--ci-new)' },
          { v: b.output, color: 'var(--ci-out)' },
        ];
        for (const seg of segs) {
          if (seg.v <= 0) continue;
          const yBottom = yFor(cum);
          cum += seg.v;
          const yTop = Math.max(padT, Math.min(yBottom - 0.8, yFor(cum)));
          const h = Math.max(0.8, yBottom - yTop);
          parts.push(`<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" fill="${seg.color}" />`);
        }
      }
    }

    // X-axis labels (up to 5 evenly spaced labels)
    const maxLabels = Math.min(n, Math.max(2, Math.floor(plotW / 62)));
    const labelIndices = new Set([0, n - 1]);
    if (maxLabels > 2 && n > 2) {
      for (let k = 1; k < maxLabels - 1; k++) {
        labelIndices.add(Math.round((k * (n - 1)) / (maxLabels - 1)));
      }
    }
    for (const idx of [...labelIndices].sort((a, b) => a - b)) {
      const cx = padL + (idx + 0.5) * slotW;
      const anchor = n === 1 ? 'middle' : (idx === 0 ? 'start' : idx === n - 1 ? 'end' : 'middle');
      const lx = n === 1 ? cx : (idx === 0 ? padL : idx === n - 1 ? W - padR : cx);
      parts.push(`<text x="${lx.toFixed(1)}" y="${(H - 6).toFixed(1)}" text-anchor="${anchor}" fill="var(--ci-fg-muted)" font-size="10" font-family="var(--ci-font-mono)">${esc(fmtBucketLabel(buckets[idx].startMs, gran))}</text>`);
    }

    // Hover highlight rect
    parts.push(`<rect id="all-chart-hover-band" class="hidden" x="0" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="var(--ci-primary)" opacity="0.12" pointer-events="none" />`);

    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.innerHTML = parts.join('');
    allChartCtx = { buckets, gran, metric, W, H, padL, padR, padT, plotW, plotH, slotW };
  }

  function showAllChartTooltip(idx, clientX, clientY) {
    const ctx = allChartCtx;
    const tooltip = $('chart-tooltip');
    if (!ctx || !tooltip || idx < 0 || idx >= ctx.buckets.length) {
      tooltip?.classList.add('hidden');
      return;
    }
    const b = ctx.buckets[idx];
    const band = $('all-chart-hover-band');
    if (band) {
      band.setAttribute('x', (ctx.padL + idx * ctx.slotW).toFixed(1));
      band.classList.remove('hidden');
    }

    const totIn = b.cacheRead + b.newInput;
    const hitRate = totIn > 0 ? b.cacheRead / totIn : null;
    const usdStr = b.usd?.hasAnyPriced ? `${b.usd.isPartial ? '~' : ''}${fmtUsd(b.usd.totalUsd)}${b.usd.isPartial ? '+' : ''}` : '';
    const subParts = [];
    if (b.chatCount != null) subParts.push(`${b.chatCount} chat${b.chatCount === 1 ? '' : 's'}`);
    subParts.push(`${fmtExact(b.modelSteps)} steps`);
    if (b.compactions > 0) subParts.push(`${b.compactions} compact`);

    const topModels = (b.byModel || []).slice(0, 3).map((m) => {
      const mt = (m.newInput || 0) + (m.cacheRead || 0) + (m.output || 0);
      return `<div class="tt-row"><span>${esc(shortModel(m.model))}</span><span>${fmtTok(mt)}</span></div>`;
    }).join('');

    tooltip.innerHTML = `
      <div class="tt-title">${esc(fmtBucketRangeTitle(b, ctx.gran))}</div>
      <div class="tt-sub">${esc(subParts.join(' · '))}</div>
      <div class="tt-row"><span>Total tokens</span><strong>${fmtExact(b.totalTokens)}</strong></div>
      <div class="tt-row"><span style="color:var(--ci-cache)">Cached read</span><span>${fmtExact(b.cacheRead)}</span></div>
      <div class="tt-row"><span style="color:var(--ci-new)">New input</span><span>${fmtExact(b.newInput)}</span></div>
      <div class="tt-row"><span style="color:var(--ci-out)">Output</span><span>${fmtExact(b.output)}</span></div>
      <div class="tt-row"><span>Cache hit</span><span>${fmtPct(hitRate)}</span></div>
      ${usdStr ? `<div class="tt-row"><span>Est. USD</span><strong>${esc(usdStr)}</strong></div>` : ''}
      ${topModels ? `<div style="margin-top:4px;padding-top:4px;border-top:1px solid var(--ci-line)">${topModels}</div>` : ''}
    `;
    tooltip.classList.remove('hidden');

    const vw = window.innerWidth || document.documentElement.clientWidth || 400;
    const vh = window.innerHeight || document.documentElement.clientHeight || 600;
    const pad = 8;
    const offset = 14;
    const ttW = tooltip.offsetWidth || 220;
    const ttH = tooltip.offsetHeight || 160;
    let left = clientX + offset;
    if (left + ttW > vw - pad) left = clientX - ttW - offset;
    left = Math.max(pad, Math.min(vw - ttW - pad, left));
    let top = clientY - 18;
    if (top + ttH > vh - pad) top = clientY - ttH - 12;
    top = Math.max(pad, Math.min(vh - ttH - pad, top));
    tooltip.style.left = `${Math.round(left)}px`;
    tooltip.style.top = `${Math.round(top)}px`;
  }

  function hideAllChartHover() {
    $('chart-tooltip')?.classList.add('hidden');
    $('all-chart-hover-band')?.classList.add('hidden');
  }

  $('all-usage-chart')?.addEventListener('pointermove', (ev) => {
    if (!allChartCtx) return;
    const svg = $('all-usage-chart');
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const sx = ((ev.clientX - rect.left) / rect.width) * allChartCtx.W;
    if (sx < allChartCtx.padL || sx > allChartCtx.W - allChartCtx.padR) {
      hideAllChartHover();
      return;
    }
    const idx = Math.floor((sx - allChartCtx.padL) / allChartCtx.slotW);
    if (idx >= 0 && idx < allChartCtx.buckets.length) {
      showAllChartTooltip(idx, ev.clientX, ev.clientY);
    }
  });
  $('all-usage-chart')?.addEventListener('pointerleave', hideAllChartHover);

  function renderAllChatsList(view) {
    const listEl = $('all-chats-list');
    const countEl = $('all-list-count');
    const footerEl = $('all-chats-footer');
    if (!listEl) return;

    document.querySelectorAll('#all-sort-group [data-all-sort]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.allSort === state.allSort);
    });

    const q = state.allSearch.trim().toLowerCase();
    let list = view.chats;
    if (q) {
      list = list.filter((c) => {
        if ((c.title || '').toLowerCase().includes(q)) return true;
        if ((c.promptFull || '').toLowerCase().includes(q)) return true;
        if ((c.conversationId || '').toLowerCase().includes(q)) return true;
        if ((c.modelsUsed || []).some((m) => (m.model || '').toLowerCase().includes(q))) return true;
        return false;
      });
    }

    const sorted = [...list].sort((a, b) => {
      if (state.allSort === 'tokens') {
        return (b.totalTokensProcessed - a.totalTokensProcessed) || (b.windowLastMs - a.windowLastMs);
      }
      if (state.allSort === 'usd') {
        const ua = a.usd?.hasAnyPriced ? a.usd.totalUsd : -1;
        const ub = b.usd?.hasAnyPriced ? b.usd.totalUsd : -1;
        return (ub - ua) || (b.totalTokensProcessed - a.totalTokensProcessed);
      }
      if (state.allSort === 'steps') {
        const sa = view.filtered ? (a.modelSteps + a.compactionCount) : a.totalSteps;
        const sb = view.filtered ? (b.modelSteps + b.compactionCount) : b.totalSteps;
        return (sb - sa) || (b.totalTokensProcessed - a.totalTokensProcessed);
      }
      return (b.windowLastMs - a.windowLastMs) || (b.totalTokensProcessed - a.totalTokensProcessed);
    });

    if (countEl) countEl.textContent = String(sorted.length);

    if (sorted.length === 0) {
      patchHtmlIfChanged(listEl, '<div class="muted-note">No chats match the current filters.</div>');
      footerEl?.classList.add('hidden');
      return;
    }

    const hostId = activeHostConvId();
    const visible = sorted.slice(0, state.allChatLimit);
    const html = visible.map((c) => {
      const id = c.conversationId;
      const isOpen = state.allExpandedChats.has(id);
      const isCurrent = Boolean(hostId && hostId === id);
      const isViewing = Boolean(state.overrideConvId && state.overrideConvId === id);
      const usdBadge = c.usd?.hasAnyPriced
        ? `<span class="pill pill-usd">${c.usd.isPartial ? '~' : ''}${fmtUsd(c.usd.totalUsd)}${c.usd.isPartial ? '+' : ''}</span>`
        : '';

      const badges = [
        `<span class="pill pill-mono">${esc(shortId(id))}</span>`,
        isCurrent ? '<span class="pill pill-cache">current</span>' : '',
        isViewing ? '<span class="pill pill-model">viewing</span>' : '',
        c.isOrphanBtw ? '<span class="pill pill-btw">/btw</span>' : '',
        c.latestModel ? `<span class="pill pill-mono" title="${esc(c.latestModel)}">${esc(shortModel(c.latestModel))}</span>` : '',
        c.subagentCount > 0 ? `<span class="pill pill-nested">+${c.subagentCount} sub</span>` : '',
        c.sideQuestionCount > 0 ? `<span class="pill pill-btw">+${c.sideQuestionCount} /btw</span>` : '',
      ].filter(Boolean).join('');

      const metricParts = [
        `<strong>${fmtTok(c.totalTokensProcessed)}</strong>`,
        usdBadge,
        c.overallCacheHitRate != null ? `<span style="color:var(--ci-cache)">${fmtPct(c.overallCacheHitRate)} hit</span>` : '',
        `<span>${fmtExact(view.filtered ? (c.modelSteps + c.compactionCount) : c.totalSteps)} steps</span>`,
        c.compactionCount > 0 ? `<span style="color:var(--ci-cp)">${c.compactionCount} compact</span>` : '',
      ].filter(Boolean).join(' · ');

      let drawerHtml = '';
      if (isOpen) {
        const modelsMini = (c.modelsUsed || []).map((m) => {
          const mt = (m.newInput || 0) + (m.cacheRead || 0) + (m.output || 0);
          const mi = (m.newInput || 0) + (m.cacheRead || 0);
          const mEst = estimateTokensUsd(m.model, m.cacheRead, m.newInput, m.output);
          return `
            <div class="chat-model-line">
              <span><strong>${esc(shortModel(m.model))}</strong> · ${fmtExact(m.steps)} steps${m.compactions > 0 ? ` · ${m.compactions} compact` : ''}</span>
              <span>${fmtExact(mt)} (${mi > 0 ? fmtPct(m.cacheRead / mi) : '—'})${mEst ? ` · <strong>${fmtUsd(mEst.totalUsd)}</strong>` : ''}</span>
            </div>
          `;
        }).join('');

        const spanStr = c.windowFirstTimestamp && c.windowLastTimestamp
          ? `${fmtDateTime(c.windowFirstTimestamp)} → ${fmtDateTime(c.windowLastTimestamp)}`
          : fmtDateTime(c.windowLastTimestamp || c.lastTimestamp);

        drawerHtml = `
          <div class="chat-row-drawer">
            ${c.promptFull ? `<div class="chat-prompt-box">${esc(c.promptFull)}</div>` : ''}
            <div class="drawer-grid">
              <div class="drawer-stat"><div class="drawer-stat-k">Cached Read</div><div class="drawer-stat-v" style="color:var(--ci-cache)">${fmtExact(c.totalCacheRead)}</div></div>
              <div class="drawer-stat"><div class="drawer-stat-k">New Input</div><div class="drawer-stat-v" style="color:var(--ci-new)">${fmtExact(c.totalNewInput)}</div></div>
              <div class="drawer-stat"><div class="drawer-stat-k">Output</div><div class="drawer-stat-v" style="color:var(--ci-out)">${fmtExact(c.totalOutput)}</div></div>
              <div class="drawer-stat"><div class="drawer-stat-k">Total</div><div class="drawer-stat-v">${fmtExact(c.totalTokensProcessed)}</div></div>
              <div class="drawer-stat"><div class="drawer-stat-k">Cache Hit</div><div class="drawer-stat-v">${fmtPct(c.overallCacheHitRate)}</div></div>
              ${c.usd?.hasAnyPriced ? `<div class="drawer-stat"><div class="drawer-stat-k">Est. USD</div><div class="drawer-stat-v">${c.usd.isPartial ? '~' : ''}${fmtUsd(c.usd.totalUsd)}${c.usd.isPartial ? '+' : ''}</div></div>` : ''}
            </div>
            <div class="muted-note">${esc(spanStr)}${!view.filtered && c.undoneSteps > 0 ? ` · incl. ${c.undoneSteps} rewound (${fmtTok(c.undoneTokens)})` : ''}</div>
            ${modelsMini ? `<div class="chat-models-mini">${modelsMini}</div>` : ''}
            <div class="drawer-actions">
              <button class="primary-btn" type="button" data-inspect-chat="${esc(id)}">${isCurrent ? 'Open active chat' : 'Inspect chat'}</button>
              <button class="secondary-btn" type="button" data-copy-chat-id="${esc(id)}">Copy ID</button>
            </div>
          </div>
        `;
      }

      return `
        <div class="chat-row-card${isCurrent ? ' current-chat' : ''}${isOpen ? ' expanded' : ''}" data-chat-card="${esc(id)}">
          <button class="chat-row-summary" type="button" data-toggle-chat="${esc(id)}" aria-expanded="${isOpen}">
            <div class="chat-row-head">
              <div class="chat-row-badges">${badges}</div>
              <span class="chat-row-time" title="${esc(fmtDateTime(c.windowLastTimestamp || c.lastTimestamp))}">${esc(fmtRelativeShort(c.windowLastTimestamp || c.lastTimestamp))}</span>
            </div>
            <div class="chat-row-title">${esc(c.title)}</div>
            <div class="chat-row-metrics">${metricParts}</div>
          </button>
          ${drawerHtml}
        </div>
      `;
    }).join('');

    patchHtmlIfChanged(listEl, html);

    if (footerEl) {
      if (sorted.length > visible.length) {
        footerEl.classList.remove('hidden');
        const btn = $('btn-all-load-more');
        if (btn) btn.textContent = `Show more chats (${sorted.length - visible.length} remaining)`;
      } else {
        footerEl.classList.add('hidden');
      }
    }
  }

  // Delegated click handler on #all-chats-list (never holds stale view/sorted closures).
  $('all-chats-list')?.addEventListener('click', (ev) => {
    const toggleBtn = ev.target.closest?.('[data-toggle-chat]');
    if (toggleBtn) {
      const id = toggleBtn.dataset.toggleChat;
      if (state.allExpandedChats.has(id)) state.allExpandedChats.delete(id);
      else state.allExpandedChats.add(id);
      if (state.allChatsData) renderAllChatsList(computeAllChatsView(state.allChatsData));
      return;
    }
    const inspectBtn = ev.target.closest?.('[data-inspect-chat]');
    if (inspectBtn) {
      const id = inspectBtn.dataset.inspectChat;
      const row = (state.allChatsData?.chats || []).find((x) => x.conversationId === id);
      inspectChatById(id, row?.title || '');
      return;
    }
    const copyBtn = ev.target.closest?.('[data-copy-chat-id]');
    if (copyBtn) {
      copyText(copyBtn.dataset.copyChatId, copyBtn);
    }
  });

  function renderAllChats() {
    const note = $('all-status-note');
    const body = $('all-chats-body');
    const d = state.allChatsData;

    if (state.allChatsError && !d) {
      if (note) {
        note.textContent = `Error: ${state.allChatsError}`;
        note.classList.remove('hidden');
      }
      body?.classList.add('hidden');
      renderAllRangeBar(null, null);
      return;
    }

    if (!d || !d.summary) {
      renderAllRangeBar(null, null);
      return;
    }

    note?.classList.add('hidden');
    body?.classList.remove('hidden');

    const view = computeAllChatsView(d);
    const badge = $('badge-all-chats');
    if (badge) {
      badge.textContent = String(view.summary.activeChats || 0);
      badge.classList.remove('hidden');
    }
    renderAllRangeBar(d, view);
    renderAllModelFilterBar(view);
    renderAllKpis(view);
    renderAllTokenBreakdown(view);
    if (state.allRatesOpen && !isEditingRateInput()) {
      renderRatesEditor(state.data, '', 'all-rates-editor-panel');
    }
    if (state.activeTab === 'all-chats') {
      state.allChartDirty = false;
      renderAllUsageChart(view);
    } else {
      state.allChartDirty = true;
    }
    renderAllChatsList(view);
  }

  // All Chats controls wiring
  document.querySelectorAll('#all-range-presets [data-all-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.allRange;
      state.allRangePreset = preset;
      if (preset === 'custom') {
        const now = Date.now();
        if (!state.allCustomFrom) state.allCustomFrom = toDatetimeLocalValue(now - 7 * 86_400_000);
        if (!state.allCustomTo) state.allCustomTo = toDatetimeLocalValue(now);
        const fInp = $('all-from-input');
        const tInp = $('all-to-input');
        if (fInp) fInp.value = state.allCustomFrom;
        if (tInp) tInp.value = state.allCustomTo;
      }
      saveAllChatsPrefs();
      state.allChatLimit = ALL_CHATS_PAGE_SIZE;
      state.allChatsEtag = '';
      if (state.allChatsData) renderAllRangeBar(state.allChatsData, computeAllChatsView(state.allChatsData));
      if (preset !== 'custom' || (state.allCustomFrom || state.allCustomTo)) {
        fetchAllChats(true);
      }
    });
  });

  function applyCustomAllRange() {
    let fromVal = $('all-from-input')?.value || '';
    let toVal = $('all-to-input')?.value || '';
    if (fromVal && toVal) {
      const fMs = Date.parse(fromVal);
      const tMs = Date.parse(toVal);
      if (Number.isFinite(fMs) && Number.isFinite(tMs) && fMs > tMs) {
        const tmp = fromVal;
        fromVal = toVal;
        toVal = tmp;
        if ($('all-from-input')) $('all-from-input').value = fromVal;
        if ($('all-to-input')) $('all-to-input').value = toVal;
      }
    }
    state.allCustomFrom = fromVal;
    state.allCustomTo = toVal;
    state.allRangePreset = 'custom';
    saveAllChatsPrefs();
    state.allChatLimit = ALL_CHATS_PAGE_SIZE;
    state.allChatsEtag = '';
    fetchAllChats(true);
  }

  $('btn-all-apply-custom')?.addEventListener('click', applyCustomAllRange);
  for (const id of ['all-from-input', 'all-to-input']) {
    $(id)?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') applyCustomAllRange();
    });
  }

  document.querySelectorAll('#all-chart-metric-toggle [data-all-metric]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.allChartMetric = btn.dataset.allMetric === 'usd' ? 'usd' : 'tokens';
      saveAllChatsPrefs();
      if (state.allChatsData) renderAllUsageChart(computeAllChatsView(state.allChatsData));
    });
  });

  document.querySelectorAll('#all-sort-group [data-all-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.allSort = btn.dataset.allSort;
      saveAllChatsPrefs();
      state.allChatLimit = ALL_CHATS_PAGE_SIZE;
      if (state.allChatsData) renderAllChatsList(computeAllChatsView(state.allChatsData));
    });
  });

  $('all-chat-search')?.addEventListener('input', (ev) => {
    state.allSearch = ev.target.value;
    state.allChatLimit = ALL_CHATS_PAGE_SIZE;
    if (state.allChatsData) renderAllChatsList(computeAllChatsView(state.allChatsData));
  });

  $('btn-all-load-more')?.addEventListener('click', () => {
    state.allChatLimit += ALL_CHATS_PAGE_SIZE;
    if (state.allChatsData) renderAllChatsList(computeAllChatsView(state.allChatsData));
  });

  $('btn-all-usd-rates')?.addEventListener('click', () => toggleAllRatesEditor());
  $('btn-all-copy-tokens')?.addEventListener('click', (ev) => {
    if (lastAllBreakdownText) copyText(lastAllBreakdownText, ev.currentTarget);
  });

  window.addEventListener('resize', () => {
    if (state.activeTab === 'all-chats' && state.allChatsData) {
      renderAllUsageChart(computeAllChatsView(state.allChatsData));
    }
  });

  // Restore saved custom date inputs on load
  if ($('all-from-input') && state.allCustomFrom) $('all-from-input').value = state.allCustomFrom;
  if ($('all-to-input') && state.allCustomTo) $('all-to-input').value = state.allCustomTo;

  // Boot
  Promise.all([loadRatesFromDisk(true), poll(true)]).then(schedulePoll);
})();
