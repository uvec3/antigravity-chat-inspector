(() => {
  const POLL_MS = 1500;
  const HIDDEN_POLL_MS = 15000;
  const STEP_PAGE_SIZE = 150;

  const $ = (id) => document.getElementById(id);

  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    location.search;
  const params = new URLSearchParams(rawSearch);

  const state = {
    convId: '',
    etag: '',
    data: null,
    activeTab: 'overview',
    filter: 'all',
    search: '',
    newestFirst: true,
    stepLimit: STEP_PAGE_SIZE,
    expandedSteps: new Set(),
    rawOpenSteps: new Set(),
    fullSteps: new Map(), // stepIndex -> { status: 'loading'|'loaded'|'error', data, error }
    openCompactions: new Set(),
    openThinking: new Set(),
    viewModes: new Map(), // key -> 'md' | 'plain'
    expandedHeights: new Set(), // key
    breakdownScope: 'main', // 'main' | 'combined'
    modelsOpen: null, // null = auto (open if > 1 model), or boolean
    chartAxis: 'steps', // 'steps' | 'time'
    chartPreset: 'all', // 'all' | 'last100' | 'last50' | 'sinceCompact' | 'custom'
    chartView: { start: 0, end: 1 },
    chartSeries: { cache: true, new: true, out: true, cp: true },
    pollTimer: null,
    inFlight: false,
  };

  let chartCtx = null;

  const currentConvId = () => window.sidecar?.conversationId || params.get('conversationId') || '';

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

  // ---------- Polling ----------
  async function getJson(path, background = true) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const headers = background ? { 'X-Sidecar-Background-Poll': '1' } : {};
    const res = await f(path, { method: 'GET', headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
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
    state.viewModes.clear();
    state.expandedHeights.clear();
    state.breakdownScope = 'main';
    state.modelsOpen = null;
    state.chartPreset = 'all';
    state.chartView = { start: 0, end: 1 };
    state.stepLimit = STEP_PAGE_SIZE;
  }

  async function ensureFullStep(stepIndex, force = false) {
    const convId = state.convId;
    if (!convId || !Number.isInteger(stepIndex) || stepIndex < 0) return;
    const existing = state.fullSteps.get(stepIndex);
    if (!force && existing && (existing.status === 'loading' || existing.status === 'loaded')) {
      return;
    }

    state.fullSteps.set(stepIndex, { status: 'loading', data: null, error: '' });
    if (state.data) {
      renderCompactions(state.data);
      renderSteps(state.data);
    }

    try {
      const qs = new URLSearchParams({ conversationId: convId, step: String(stepIndex) });
      const res = await getJson(`/api/step?${qs.toString()}`, false);
      if (state.convId !== convId) return;
      if (!res || !res.exists) {
        state.fullSteps.set(stepIndex, {
          status: 'error',
          data: null,
          error: res?.reason || 'Not found in full transcript',
        });
      } else {
        state.fullSteps.set(stepIndex, { status: 'loaded', data: res, error: '' });
      }
    } catch (err) {
      if (state.convId !== convId) return;
      state.fullSteps.set(stepIndex, {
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
    if (state.inFlight && !force) return;
    const convId = currentConvId();
    if (convId !== state.convId) {
      resetForConversation(convId);
    }

    const dot = $('live-dot');
    if (!convId) {
      dot.className = 'live-dot idle';
      showEmpty('No active conversation', 'Open a conversation to inspect its live tokens, compactions, tools, and steps.');
      updateTabTitle(null);
      return;
    }

    state.inFlight = true;
    try {
      const qs = new URLSearchParams({ conversationId: convId });
      if (state.etag && !force) qs.set('etag', state.etag);
      const res = await getJson(`/api/inspect?${qs.toString()}`);

      if (!res.exists) {
        dot.className = 'live-dot idle';
        $('conv-badge').textContent = shortId(convId);
        $('conv-badge').title = convId;
        showEmpty(
          'No transcript yet',
          'Waiting for .system_generated/logs/transcript.jsonl to appear for this conversation.'
        );
        updateTabTitle(null);
        return;
      }

      dot.className = 'live-dot';
      if (res.unchanged) return;

      state.etag = res.etag || '';
      state.data = res;
      renderAll();
    } catch (err) {
      dot.className = 'live-dot error';
      console.error('[chat-inspector] poll error:', err);
    } finally {
      state.inFlight = false;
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

  // ---------- Tabs & Rendering ----------
  const TAB_IDS = ['overview', 'steps', 'tools', 'subagents'];

  function setActiveTab(tabId, scrollTop = false) {
    if (!TAB_IDS.includes(tabId)) return;
    state.activeTab = tabId;
    document.querySelectorAll('#tab-bar [data-tab]').forEach((btn) => {
      const active = btn.dataset.tab === tabId;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('#dashboard [data-panel]').forEach((panel) => {
      panel.classList.toggle('hidden', panel.dataset.panel !== tabId);
    });
    if (scrollTop) window.scrollTo({ top: 0 });
    if (tabId === 'overview' && state.data && scrollTop) {
      requestAnimationFrame(() => renderChart(state.data));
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
    $('empty-state').classList.remove('hidden');
    $('dashboard').classList.add('hidden');
    $('tab-bar').classList.add('hidden');
  }

  function renderAll() {
    const d = state.data;
    if (!d || !d.summary) return;

    $('empty-state').classList.add('hidden');
    $('dashboard').classList.remove('hidden');
    $('tab-bar').classList.remove('hidden');
    setActiveTab(state.activeTab);

    const s = d.summary;
    updateTabTitle(s);

    renderHeader(d);
    renderKpis(d);
    renderTokenBreakdown(d);
    renderChart(d);
    renderCompactions(d);
    renderSubagents(d);
    renderTools(d);
    renderSteps(d);
  }

  function renderHeader(d) {
    const s = d.summary;
    const badge = $('conv-badge');
    badge.textContent = shortId(d.conversationId);
    badge.title = d.conversationId;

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
    if (s.lastTimestamp) {
      pills.push(`<span>Last step ${esc(fmtTime(s.lastTimestamp))}</span>`);
    }
    $('header-meta').innerHTML = pills.join('');
  }

  function renderKpis(d) {
    const s = d.summary;
    const lastPoint = d.chart.length ? d.chart[d.chart.length - 1] : null;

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

    // 3. Cumulative Tokens
    $('kpi-total').textContent = fmtTok(s.totalTokensProcessed);
    $('kpi-total').title = `New: ${fmtExact(s.totalNewInput)} | Cached: ${fmtExact(s.totalCacheRead)} | Output: ${fmtExact(s.totalOutput)}`;
    const denom = Math.max(1, s.totalTokensProcessed);
    const pCache = (s.totalCacheRead / denom) * 100;
    const pNew = (s.totalNewInput / denom) * 100;
    const pOut = (s.totalOutput / denom) * 100;
    $('kpi-token-bar').innerHTML =
      `<span class="seg-cache" style="width:${pCache.toFixed(1)}%"></span>` +
      `<span class="seg-new" style="width:${pNew.toFixed(1)}%"></span>` +
      `<span class="seg-out" style="width:${pOut.toFixed(1)}%"></span>`;
    $('kpi-total-sub').textContent =
      `${fmtTok(s.totalNewInput)} new · ${fmtTok(s.totalOutput)} out`;

    // 4. Steps & Health
    $('kpi-steps').textContent = `${s.totalSteps} steps`;
    const healthParts = [`${s.userTurns} turns`, `${s.toolCallCount} tools`];
    if (s.compactionCount > 0) healthParts.push(`${s.compactionCount} compact`);
    if (s.errorCount > 0) healthParts.push(`${s.errorCount} err`);
    $('kpi-steps-sub').textContent = healthParts.join(' · ');
  }

  function mergeModelsUsed(d) {
    const map = new Map();
    const add = (arr) => {
      for (const m of arr || []) {
        if (!m || !m.model) continue;
        let entry = map.get(m.model);
        if (!entry) {
          entry = { model: m.model, steps: 0, newInput: 0, cacheRead: 0, output: 0 };
          map.set(m.model, entry);
        }
        entry.steps += m.steps || 0;
        entry.newInput += m.newInput || 0;
        entry.cacheRead += m.cacheRead || 0;
        entry.output += m.output || 0;
      }
    };
    add(d.summary?.modelsUsed);
    for (const sub of d.subagents || []) {
      add(sub.modelsUsed);
    }
    return [...map.values()].sort((a, b) => b.steps - a.steps);
  }

  function getActiveBreakdown(d) {
    const hasSubs = (d.subagents || []).length > 0 && d.combinedTotals;
    const useCombined = hasSubs && state.breakdownScope === 'combined';
    const src = useCombined ? d.combinedTotals : d.summary;
    const cached = src.totalCacheRead || 0;
    const fresh = src.totalNewInput || 0;
    const out = src.totalOutput || 0;
    const total = cached + fresh + out;
    const lastPoint = !useCombined && d.chart?.length ? d.chart[d.chart.length - 1] : null;
    const models = useCombined ? mergeModelsUsed(d) : (d.summary?.modelsUsed || []);
    return { hasSubs, useCombined, cached, fresh, out, total, lastPoint, models };
  }

  function renderTokenBreakdown(d) {
    const scopeToggle = $('breakdown-scope-toggle');
    const body = $('token-breakdown-body');
    const info = getActiveBreakdown(d);

    if (info.hasSubs) {
      scopeToggle.classList.remove('hidden');
      const subCount = d.subagents.length;
      scopeToggle.querySelectorAll('[data-breakdown-scope]').forEach((btn) => {
        const isComb = btn.dataset.breakdownScope === 'combined';
        if (isComb) btn.textContent = `Combined (+${subCount})`;
        btn.classList.toggle('active', (isComb && info.useCombined) || (!isComb && !info.useCombined));
      });
    } else {
      scopeToggle.classList.add('hidden');
    }

    const showLast = Boolean(info.lastPoint);
    const lp = info.lastPoint;
    const lastTotal = lp ? (lp.cacheReadTokens + lp.inputTokens + lp.outputTokens) : 0;

    const rowsHtml = `
      <table class="token-table">
        <thead>
          <tr>
            <th>Token Type</th>
            <th class="num">Exact Total</th>
            <th class="num">Share</th>
            ${showLast ? '<th class="num">Last Step</th>' : ''}
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><span class="token-type-cell"><i class="swatch swatch-cache"></i>Cached Read</span></td>
            <td class="num" style="color:var(--ci-cache)">${fmtExact(info.cached)}</td>
            <td class="num token-share-muted">${fmtShare(info.cached, info.total)}</td>
            ${showLast ? `<td class="num">${fmtExact(lp.cacheReadTokens)}</td>` : ''}
          </tr>
          <tr>
            <td><span class="token-type-cell"><i class="swatch swatch-new"></i>New Input</span></td>
            <td class="num" style="color:var(--ci-new)">${fmtExact(info.fresh)}</td>
            <td class="num token-share-muted">${fmtShare(info.fresh, info.total)}</td>
            ${showLast ? `<td class="num">${fmtExact(lp.inputTokens)}</td>` : ''}
          </tr>
          <tr>
            <td><span class="token-type-cell"><i class="swatch swatch-out"></i>Output</span></td>
            <td class="num" style="color:var(--ci-out)">${fmtExact(info.out)}</td>
            <td class="num token-share-muted">${fmtShare(info.out, info.total)}</td>
            ${showLast ? `<td class="num">${fmtExact(lp.outputTokens)}</td>` : ''}
          </tr>
          <tr class="total-row">
            <td><span class="token-type-cell"><i class="swatch swatch-total"></i>Total</span></td>
            <td class="num">${fmtExact(info.total)}</td>
            <td class="num token-share-muted">100%</td>
            ${showLast ? `<td class="num">${fmtExact(lastTotal)}</td>` : ''}
          </tr>
        </tbody>
      </table>
    `;

    let modelsHtml = '';
    if (info.models.length > 1) {
      const openModels = state.modelsOpen !== null ? state.modelsOpen : true;
      const mRows = info.models.map((m) => {
        const mTot = (m.cacheRead || 0) + (m.newInput || 0) + (m.output || 0);
        return `
          <tr>
            <td class="model-name-cell" title="${esc(m.model)}">${esc(shortModel(m.model))}</td>
            <td class="num token-share-muted">${fmtExact(m.steps)}</td>
            <td class="num" style="color:var(--ci-cache)">${fmtExact(m.cacheRead)}</td>
            <td class="num" style="color:var(--ci-new)">${fmtExact(m.newInput)}</td>
            <td class="num" style="color:var(--ci-out)">${fmtExact(m.output)}</td>
            <td class="num"><strong>${fmtExact(mTot)}</strong></td>
          </tr>
        `;
      }).join('');
      modelsHtml = `
        <details class="model-breakdown-details" data-models-details ${openModels ? 'open' : ''}>
          <summary>By Model (${info.models.length} models used)</summary>
          <div class="model-table-wrap">
            <table class="token-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th class="num">Steps</th>
                  <th class="num">Cached</th>
                  <th class="num">New</th>
                  <th class="num">Out</th>
                  <th class="num">Total</th>
                </tr>
              </thead>
              <tbody>${mRows}</tbody>
            </table>
          </div>
        </details>
      `;
    }

    body.innerHTML = rowsHtml + modelsHtml;
    const det = body.querySelector('[data-models-details]');
    if (det) {
      det.addEventListener('toggle', () => {
        state.modelsOpen = det.open;
      });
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
    let posIdx = points.findIndex((p) => p.stepIndex > cp.stepIndex);
    if (posIdx === -1) posIdx = n;
    if (axis === 'time' && tSpan > 0) {
      const refIdx = Math.min(n - 1, Math.max(0, posIdx));
      return (ts[refIdx] - tMin) / tSpan;
    }
    return posIdx / Math.max(1, n);
  }

  function computePresetView(d, preset) {
    const points = d?.chart || [];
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
      const cps = d.compactions || [];
      if (cps.length > 0) {
        const lastCp = cps[cps.length - 1];
        const idx = points.findIndex((p) => p.stepIndex > lastCp.stepIndex);
        startIdx = idx > 0 ? Math.max(0, idx - 2) : Math.max(0, n - 25);
      }
    }
    if (startIdx <= 0) return { start: 0, end: 1 };

    const start = axis === 'time'
      ? Math.max(0, (ts[startIdx] - tMin) / tSpan - 0.01)
      : startIdx / n;
    return { start: Math.min(0.98, start), end: 1 };
  }

  function applyChartView(start, end, preset = 'custom') {
    const n = state.data?.chart?.length || 1;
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
    const points = d.chart || [];
    const compactions = d.compactions || [];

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
        if (!buckets[b] || val >= buckets[b].val) {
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

      if (hCache > 0.35) {
        barParts.push(`<rect x="${x.toFixed(1)}" y="${yCache.toFixed(1)}" width="${barW.toFixed(1)}" height="${hCache.toFixed(1)}" fill="var(--ci-cache)" rx="${barW >= 4 ? 1 : 0}" />`);
      }
      if (hNew > 0.35) {
        barParts.push(`<rect x="${x.toFixed(1)}" y="${yNew.toFixed(1)}" width="${barW.toFixed(1)}" height="${hNew.toFixed(1)}" fill="var(--ci-new)" rx="${barW >= 4 ? 1 : 0}" />`);
      }
      if (hOut > 0.35) {
        barParts.push(`<rect x="${x.toFixed(1)}" y="${yOut.toFixed(1)}" width="${barW.toFixed(1)}" height="${hOut.toFixed(1)}" fill="var(--ci-out)" rx="${barW >= 4 ? 1 : 0}" />`);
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
    const rangeLeft = `Showing ${visibleIndices.length} of ${n} model steps (#${firstP.stepIndex}–#${lastP.stepIndex})`;
    const rangeRightParts = [];
    if (hasRealTime) {
      rangeRightParts.push(`${fmtTickTime(visStartMs, multiDay, false)} → ${fmtTickTime(visEndMs, multiDay, false)}`);
    }
    if (visibleSwitches > 16) {
      rangeRightParts.push(`${visibleSwitches} model switches`);
    }
    metaStrip.innerHTML = `<span>${esc(rangeLeft)}</span><span>${esc(rangeRightParts.join(' · '))}</span>`;
    metaStrip.classList.remove('hidden');

    chartCtx = {
      W, H, padL, padR, padT, padB, plotW, plotH,
      viewStart, viewEnd, viewSpan, axis,
      points, n, ts, hasRealTime, tMin, tSpan,
      visibleIndices, maxVal,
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
      for (const cp of d.compactions || []) {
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
    }

    const timeLine = ctx.hasRealTime
      ? `${fmtDateTime(p.createdAt)} (${fmtElapsed(ctx.ts[idx] - ctx.tMin)})`
      : '';

    tooltip.innerHTML = `
      <div class="tt-title">Step #${p.stepIndex} · ${esc(shortModel(p.model))}</div>
      ${timeLine ? `<div class="tt-sub">${esc(timeLine)}</div>` : ''}
      <div class="tt-row"><span>Total context</span><strong>${fmtExact(p.totalContext)}</strong></div>
      <div class="tt-row"><span style="color:var(--ci-cache)">Cached read</span><span>${fmtExact(p.cacheReadTokens)}</span></div>
      <div class="tt-row"><span style="color:var(--ci-new)">New input</span><span>${fmtExact(p.inputTokens)}</span></div>
      <div class="tt-row"><span style="color:var(--ci-out)">Output</span><span>${fmtExact(p.outputTokens)}</span></div>
      <div class="tt-row"><span>Cache hit</span><span>${fmtPct(p.cacheHitRate)}</span></div>
      ${p.toolCount ? `<div class="tt-row"><span>Tool calls</span><span>${p.toolCount}</span></div>` : ''}
    `;
    tooltip.classList.remove('hidden');

    const rect = $('chart-wrap').getBoundingClientRect();
    const rx = clientX - rect.left;
    const ry = clientY - rect.top;
    const ttW = tooltip.offsetWidth || 190;
    const left = rx + 12 + ttW > rect.width ? Math.max(4, rx - ttW - 10) : rx + 12;
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${Math.max(0, ry - 20)}px`;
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
        if (state.data) renderTokenBreakdown(state.data);
      });
    });

    // Copy exact tokens
    $('btn-copy-tokens').addEventListener('click', async () => {
      if (!state.data) return;
      const info = getActiveBreakdown(state.data);
      const label = info.useCombined ? 'Combined (Main + Subagents)' : 'Main Conversation';
      const lines = [
        `Chat Inspector — Exact Token Breakdown (${label})`,
        `Cached Read: ${fmtExact(info.cached)} (${fmtShare(info.cached, info.total)})`,
        `New Input:   ${fmtExact(info.fresh)} (${fmtShare(info.fresh, info.total)})`,
        `Output:      ${fmtExact(info.out)} (${fmtShare(info.out, info.total)})`,
        `Total:       ${fmtExact(info.total)}`,
      ];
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
          if (p) jumpToStep(p.stepIndex);
        }
      }
    });

    svg.addEventListener('pointerleave', () => {
      if (!panState || !panState.moved) hideChartHover();
    });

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
    const cps = d.compactions || [];
    const truncs = d.truncatedEvents || [];
    const errs = d.modelErrors || [];
    const totalCount = cps.length + truncs.length + errs.length;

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
      body.innerHTML = '<div class="muted-note">No compactions, truncations, or model errors in this conversation.</div>';
      return;
    }

    const html = [];

    cps.forEach((cp, idx) => {
      const deltaStr = cp.afterContext != null
        ? `${fmtTok(cp.beforeContext)} → ${fmtTok(cp.afterContext)} (${cp.savedTokens >= 0 ? '-' : '+'}${fmtTok(Math.abs(cp.savedTokens))}${cp.savedPct != null ? ` / ${fmtPct(cp.savedPct)}` : ''})`
        : `${fmtTok(cp.beforeContext)} → awaiting next step`;
      const isOpen = state.openCompactions.has(cp.stepIndex);
      const fullEntry = state.fullSteps.get(cp.stepIndex);
      const fullData = fullEntry?.status === 'loaded' ? fullEntry.data : null;
      const summaryText = fullData ? fullData.content : cp.summary;
      const viewKey = `cp:${cp.stepIndex}`;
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

      html.push(`
        <div class="event-card">
          <div class="event-head">
            <div class="step-row-left">
              <span class="pill pill-cp">Compaction #${idx + 1}</span>
              <span class="step-idx">Step #${cp.stepIndex}</span>
              <span class="step-time">${esc(fmtTime(cp.createdAt))}</span>
            </div>
            <span class="event-delta ${cp.savedTokens > 0 ? 'saved' : ''}">${esc(deltaStr)}</span>
          </div>
          <div class="event-preview">${esc(cp.preview)}</div>
          <details class="inline-details" data-cp-details="${cp.stepIndex}" ${isOpen ? 'open' : ''}>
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
                <button class="mini-btn" type="button" data-copy-cp="${cp.stepIndex}">Copy</button>
              </div>
            </div>
            ${renderedBody}
          </details>
          <div style="margin-top:6px">
            <button class="secondary-btn" type="button" data-jump-step="${cp.stepIndex}">Jump to step #${cp.stepIndex}</button>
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
        `<button class="chip-btn" type="button" data-jump-step="${t.stepIndex}">#${t.stepIndex} ${esc(t.toolName || t.type)} (${esc(t.fields.join(', '))})</button>`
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

    body.innerHTML = html.join('');
    bindJumpButtons(body);
    bindContentControls(body);

    body.querySelectorAll('[data-cp-details]').forEach((el) => {
      el.addEventListener('toggle', () => {
        const idx = Number(el.dataset.cpDetails);
        if (el.open) {
          state.openCompactions.add(idx);
          ensureFullStep(idx);
        } else {
          state.openCompactions.delete(idx);
        }
      });
    });

    body.querySelectorAll('[data-copy-cp]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.dataset.copyCp);
        const fullData = state.fullSteps.get(idx)?.data;
        const cp = cps.find((c) => c.stepIndex === idx);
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
  }

  function renderSubagents(d) {
    const subs = d.subagents || [];
    const c = d.combinedTotals;
    $('badge-subagents').textContent = String(subs.length);
    const body = $('body-subagents');

    if (subs.length === 0) {
      body.innerHTML = '<div class="muted-note">No subagents spawned in this conversation.</div>';
      return;
    }

    const html = [];
    if (c) {
      html.push(`
        <div class="rollup-strip">
          <span><strong>Combined (Main + ${subs.length} Subagent${subs.length === 1 ? '' : 's'})</strong></span>
          <span>${fmtTok(c.totalTokensProcessed)} tok · ${fmtTok(c.totalNewInput)} new · ${fmtTok(c.totalCacheRead)} cached (${fmtPct(c.overallCacheHitRate)}) · ${fmtTok(c.totalOutput)} out</span>
        </div>
      `);
    }

    subs.forEach((sub) => {
      const dotCls = sub.errorCount > 0 ? 'error' : sub.state === 'alive' ? 'alive' : '';
      const tokInfo = sub.hasTranscript
        ? `${fmtTok(sub.totalNewInput)} new · ${fmtTok(sub.totalCacheRead)} cached (${fmtPct(sub.overallCacheHitRate)}) · ${fmtTok(sub.totalOutput)} out · ${sub.totalSteps} steps`
        : 'Transcript not available';
      html.push(`
        <div class="subagent-card">
          <div class="subagent-info">
            <div class="subagent-title">
              <span class="status-dot ${dotCls}" title="State: ${esc(sub.state)}"></span>
              <span>${esc(sub.role || sub.typeName)}</span>
              <span class="pill pill-mono">${esc(sub.typeName)}</span>
              ${sub.model ? `<span class="pill pill-mono">${esc(shortModel(sub.model))}</span>` : ''}
              ${sub.spawnStepIndex != null ? `<span class="step-idx">@ #${sub.spawnStepIndex}</span>` : ''}
            </div>
            <div class="subagent-meta">${esc(tokInfo)}</div>
          </div>
          <button class="secondary-btn" type="button" data-open-conv="${esc(sub.conversationId)}">Open</button>
        </div>
      `);
    });

    body.innerHTML = html.join('');
    body.querySelectorAll('[data-open-conv]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.openConv;
        if (target && window.sidecar?.ui?.toggleConversation) {
          window.sidecar.ui.toggleConversation(target);
        }
      });
    });
  }

  function renderTools(d) {
    const tools = d.tools || [];
    const failed = d.failedTools || [];
    const badge = $('badge-tools');
    badge.textContent = failed.length > 0 ? `${d.summary.toolCallCount} · ${failed.length}!` : String(d.summary.toolCallCount);
    badge.className = 'tab-badge' + (failed.length > 0 ? ' alert' : '');

    const body = $('body-tools');
    if (tools.length === 0) {
      body.innerHTML = '<div class="muted-note">No tool calls recorded in this conversation yet.</div>';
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
              <span class="step-idx">#${f.stepIndex}</span>
              ${f.exitCode != null ? `<span class="pill pill-mono">exit ${f.exitCode}</span>` : ''}
            </div>
            <button class="secondary-btn" type="button" data-jump-step="${f.stepIndex}">Inspect</button>
          </div>
          <div class="event-preview">${esc(f.summary)} — ${esc(f.error)}</div>
        </div>
      `).join('');
      failedHtml = `<div class="failed-list"><div class="failed-title">Failed Tool Calls (${failed.length})</div>${items}</div>`;
    }

    body.innerHTML = rows.join('') + failedHtml;
    bindJumpButtons(body);
  }

  // ---------- Steps Timeline ----------
  const FILTER_DEFS = [
    { id: 'all', label: 'All', match: () => true },
    { id: 'model', label: 'Model', match: (st) => st.type === 'PLANNER_RESPONSE' },
    { id: 'tools', label: 'Tools', match: (st) => st.type === 'GENERIC' },
    { id: 'user', label: 'User', match: (st) => st.type === 'USER_INPUT' },
    { id: 'checkpoint', label: 'Checkpoints', match: (st) => st.type === 'CHECKPOINT' },
    { id: 'system', label: 'System', match: (st) => st.type === 'SYSTEM_MESSAGE' },
    { id: 'errors', label: 'Errors', match: (st) => st.hasError },
  ];

  function renderSteps(d) {
    const allSteps = d.steps || [];
    $('badge-steps').textContent = String(allSteps.length);

    // Filter chips with counts
    const chipsHtml = FILTER_DEFS.map((def) => {
      const count = allSteps.filter(def.match).length;
      const active = state.filter === def.id ? ' active' : '';
      return `<button class="chip-btn${active}" type="button" data-filter="${def.id}">${def.label} <span>${count}</span></button>`;
    }).join('');
    $('step-filters').innerHTML = chipsHtml;
    $('step-filters').querySelectorAll('[data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.filter = btn.dataset.filter;
        state.stepLimit = STEP_PAGE_SIZE;
        renderSteps(state.data);
      });
    });

    const activeDef = FILTER_DEFS.find((f) => f.id === state.filter) || FILTER_DEFS[0];
    const q = state.search.trim().toLowerCase();

    let filtered = allSteps.filter((st) => {
      if (!activeDef.match(st)) return false;
      if (!q) return true;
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

    const visible = filtered.slice(0, state.stepLimit);
    const listEl = $('steps-list');

    if (visible.length === 0) {
      listEl.innerHTML = '<div class="muted-note">No steps match the current filter.</div>';
      $('steps-footer').classList.add('hidden');
      return;
    }

    listEl.innerHTML = visible.map((st) => renderStepItem(st)).join('');

    // Wire expand/collapse and inner drawer actions
    listEl.querySelectorAll('.step-row-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.stepIndex);
        if (state.expandedSteps.has(idx)) {
          state.expandedSteps.delete(idx);
          renderSteps(state.data);
        } else {
          state.expandedSteps.add(idx);
          const st = allSteps.find((x) => x.stepIndex === idx);
          renderSteps(state.data);
          if (needsFullLoad(st)) {
            ensureFullStep(idx);
          }
        }
      });
    });

    listEl.querySelectorAll('[data-load-full]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.loadFull);
        ensureFullStep(idx, true);
      });
    });

    listEl.querySelectorAll('[data-thinking-details]').forEach((el) => {
      el.addEventListener('toggle', () => {
        const idx = Number(el.dataset.thinkingDetails);
        if (el.open) {
          state.openThinking.add(idx);
        } else {
          state.openThinking.delete(idx);
        }
      });
    });

    listEl.querySelectorAll('[data-toggle-raw]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.toggleRaw);
        if (state.rawOpenSteps.has(idx)) {
          state.rawOpenSteps.delete(idx);
        } else {
          state.rawOpenSteps.add(idx);
        }
        renderSteps(state.data);
      });
    });

    listEl.querySelectorAll('[data-copy-raw]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.dataset.copyRaw);
        const st = allSteps.find((x) => x.stepIndex === idx);
        const fullData = state.fullSteps.get(idx)?.data;
        const text = fullData ? fullData.rawJson : (st?.rawJson || '');
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          btn.textContent = 'Copied!';
          setTimeout(() => { btn.textContent = 'Copy JSON'; }, 1200);
        } catch {
          btn.textContent = 'Copy failed';
        }
      });
    });

    listEl.querySelectorAll('[data-copy-content]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.dataset.copyContent);
        const st = allSteps.find((x) => x.stepIndex === idx);
        const fullData = state.fullSteps.get(idx)?.data;
        const text = fullData ? fullData.content : (st?.content || '');
        try {
          await navigator.clipboard.writeText(text);
          btn.textContent = 'Copied!';
          setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
        } catch {
          btn.textContent = 'Failed';
        }
      });
    });

    bindContentControls(listEl);

    const remaining = filtered.length - visible.length;
    const footer = $('steps-footer');
    if (remaining > 0) {
      footer.classList.remove('hidden');
      $('btn-load-more').textContent = `Show more steps (${remaining} remaining)`;
    } else {
      footer.classList.add('hidden');
    }
  }

  function typeBadge(st) {
    switch (st.type) {
      case 'PLANNER_RESPONSE': return '<span class="pill pill-new">Model</span>';
      case 'GENERIC': return `<span class="pill">${esc(st.pairedToolName || 'Tool')}</span>`;
      case 'USER_INPUT': return '<span class="pill pill-cache">User</span>';
      case 'CHECKPOINT': return '<span class="pill pill-cp">Compaction</span>';
      case 'SYSTEM_MESSAGE': return '<span class="pill pill-sys">System</span>';
      case 'ERROR_MESSAGE': return '<span class="pill pill-err">Error</span>';
      default: return `<span class="pill">${esc(st.type || 'Step')}</span>`;
    }
  }

  function renderStepItem(st) {
    const isOpen = state.expandedSteps.has(st.stepIndex);
    const isRaw = state.rawOpenSteps.has(st.stepIndex);
    const cls = [
      'step-item',
      st.type === 'CHECKPOINT' ? 'checkpoint' : '',
      st.hasError ? 'has-error' : '',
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
    if (st.exitCode != null && st.exitCode !== 0) {
      extraPills.push(`<span class="pill pill-err">exit ${st.exitCode}</span>`);
    }
    if (st.truncatedFields && st.truncatedFields.length > 0) {
      extraPills.push(`<span class="pill pill-out">truncated</span>`);
    }
    if (st.modelChanged) {
      extraPills.push(`<span class="pill pill-out">model switch</span>`);
    }

    return `
      <div class="${cls}" data-step-card="${st.stepIndex}">
        <button class="step-row-btn" type="button" data-step-index="${st.stepIndex}" aria-expanded="${isOpen}">
          <div class="step-row-top">
            <div class="step-row-left">
              <span class="step-idx">#${st.stepIndex}</span>
              ${typeBadge(st)}
              ${st.model ? `<span class="pill pill-mono">${esc(shortModel(st.model))}</span>` : ''}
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
    const blocks = [];
    const fullEntry = state.fullSteps.get(st.stepIndex);
    const fullData = fullEntry?.status === 'loaded' ? fullEntry.data : null;

    // Token breakdown grid for model steps
    if (st.totalContext != null) {
      blocks.push(`
        <div class="drawer-grid">
          <div class="drawer-stat"><div class="drawer-stat-k">Cached Read</div><div class="drawer-stat-v" style="color:var(--ci-cache)">${fmtExact(st.cacheReadTokens)}</div></div>
          <div class="drawer-stat"><div class="drawer-stat-k">New Input</div><div class="drawer-stat-v" style="color:var(--ci-new)">${fmtExact(st.inputTokens)}</div></div>
          <div class="drawer-stat"><div class="drawer-stat-k">Output</div><div class="drawer-stat-v" style="color:var(--ci-out)">${fmtExact(st.outputTokens)}</div></div>
          <div class="drawer-stat"><div class="drawer-stat-k">Total Context</div><div class="drawer-stat-v">${fmtExact(st.totalContext)}</div></div>
          <div class="drawer-stat"><div class="drawer-stat-k">Cache Hit</div><div class="drawer-stat-v">${fmtPct(st.cacheHitRate)}</div></div>
        </div>
      `);
    }

    // Metadata pills + full-version status
    const meta = [
      `source: ${st.source || '—'}`,
      `status: ${st.status || '—'}`,
      st.model ? `model: ${st.model}` : '',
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
      const thinkOpen = state.openThinking.has(st.stepIndex);
      const thinkLen = fullData ? fullData.thinkingLength : thinkingText.length;
      const thinkClipped = fullData ? fullData.thinkingCapped : st.thinkingTruncated;
      blocks.push(`
        <details class="inline-details" data-thinking-details="${st.stepIndex}" ${thinkOpen ? 'open' : ''}>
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
      const viewKey = `step:${st.stepIndex}`;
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
              <button class="mini-btn" type="button" data-copy-content="${st.stepIndex}">Copy</button>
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
      ? `<button class="secondary-btn" type="button" data-load-full="${st.stepIndex}" ${fullEntry?.status === 'loading' ? 'disabled' : ''}>${fullEntry?.status === 'loading' ? 'Loading full…' : 'Load full version'}</button>`
      : '';

    blocks.push(`
      <div class="drawer-actions">
        ${loadFullBtn}
        <button class="secondary-btn" type="button" data-toggle-raw="${st.stepIndex}">${isRaw ? 'Hide Raw JSON' : 'Show Raw JSON'}</button>
        <button class="secondary-btn" type="button" data-copy-raw="${st.stepIndex}">Copy JSON</button>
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

  function jumpToStep(stepIndex) {
    state.filter = 'all';
    state.search = '';
    $('step-search').value = '';
    state.expandedSteps.add(stepIndex);

    // Ensure the step is inside the mounted page window.
    const all = state.data?.steps || [];
    const ordered = state.newestFirst ? [...all].reverse() : all;
    const pos = ordered.findIndex((s) => s.stepIndex === stepIndex);
    if (pos >= state.stepLimit) {
      state.stepLimit = pos + 25;
    }

    const st = all.find((x) => x.stepIndex === stepIndex);
    setActiveTab('steps');
    renderSteps(state.data);
    if (needsFullLoad(st)) {
      ensureFullStep(stepIndex);
    }

    requestAnimationFrame(() => {
      const card = document.querySelector(`[data-step-card="${stepIndex}"]`);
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
    if (state.data) renderSteps(state.data);
  });

  $('btn-sort').addEventListener('click', () => {
    state.newestFirst = !state.newestFirst;
    $('btn-sort').textContent = state.newestFirst ? 'Newest ↓' : 'Oldest ↑';
    if (state.data) renderSteps(state.data);
  });

  $('btn-load-more').addEventListener('click', () => {
    state.stepLimit += STEP_PAGE_SIZE;
    if (state.data) renderSteps(state.data);
  });

  // Boot
  poll(true).then(schedulePoll);
})();
