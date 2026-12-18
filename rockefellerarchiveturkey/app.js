/* Archival Stacks — reading-room edition of the zero-bloat local-first frontend */

const state = {
  stats: null,
  entities: [],
  selectedMatrixSpecs: [], // [{ spec: 'e:1'|'t:letter'|'q:Konya', label: '...', kind: '...' }]
  matrixCat: 'all',
  searchQuery: '',
  searchOffset: 0,
  searchLimit: 30,
  searchTotal: 0,
  currentDoc: null,
  currentPages: [],
  currentSubdocs: [],
  currentPageNum: 1,
  currentDpi: 130,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeSnippet(html) {
  // Escape everything, then restore <mark> and </mark> from SQLite FTS5 snippet()
  return esc(html)
    .replace(/&lt;mark&gt;/g, '<mark>')
    .replace(/&lt;\/mark&gt;/g, '</mark>');
}

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 2600);
}

// The API runs on a free Render instance that sleeps when idle. While it wakes
// (up to ~1-2 minutes, it also re-downloads the database), requests fail with a
// network error or a 502/503/504. Retry quietly instead of showing an error.
const WAKE_STATUSES = new Set([502, 503, 504]);
const WAKE_MAX_MS = 150000;
let _wakeNoticeShown = false;
function showWakeNotice(on) {
  const el = $('#auth-login-error');
  if (on && !_wakeNoticeShown) {
    _wakeNoticeShown = true;
    if (el) { el.textContent = 'Waking up the archive server. This can take up to two minutes after a quiet period; the page will continue on its own.'; el.classList.remove('hidden'); }
    toast('Waking up the archive server…');
  } else if (!on && _wakeNoticeShown) {
    _wakeNoticeShown = false;
    if (el && el.textContent.startsWith('Waking up')) { el.textContent = ''; el.classList.add('hidden'); }
  }
}
async function fetchWithWake(url, opts) {
  const started = Date.now();
  let delay = 2000;
  for (;;) {
    let res = null;
    let netErr = null;
    try {
      res = await fetch(url, opts);
    } catch (err) {
      netErr = err;
    }
    if (res && !WAKE_STATUSES.has(res.status)) {
      showWakeNotice(false);
      return res;
    }
    if (Date.now() - started > WAKE_MAX_MS) {
      showWakeNotice(false);
      if (res) return res;
      throw netErr;
    }
    showWakeNotice(true);
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 1.5, 8000);
  }
}

async function api(path, opts = {}) {
  const token = getAuthToken();
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchWithWake(apiUrl(path), { headers, ...opts });
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    clearAuthToken();
    showAuthGate('Session expired. Please sign in again.');
    throw new Error('Authentication required');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json();
}

const API_BASE = ((window.STACKS_CONFIG && window.STACKS_CONFIG.apiBase) || '').replace(/\/+$/, '');
const TOKEN_KEY = 'stacks_auth_token_v1';

// Keep the token in memory too: if the browser refuses or cannot write
// localStorage (storage full, blocked site data, private mode), the sign-in
// still works for this page instead of failing with "Session expired".
let _memToken = '';
function getAuthToken() {
  let stored = '';
  try { stored = localStorage.getItem(TOKEN_KEY) || ''; } catch {}
  return stored || _memToken;
}
function setAuthToken(tok) {
  _memToken = tok || '';
  try { localStorage.setItem(TOKEN_KEY, _memToken); } catch {}
}
function clearAuthToken() {
  _memToken = '';
  try { localStorage.removeItem(TOKEN_KEY); } catch {}
}
function apiUrl(path) {
  if (!API_BASE) return path;
  return path.startsWith('/') ? `${API_BASE}${path}` : `${API_BASE}/${path}`;
}
function authImgUrl(path) {
  const full = apiUrl(path);
  const tok = getAuthToken();
  if (!tok) return full;
  return `${full}${full.includes('?') ? '&' : '?'}token=${encodeURIComponent(tok)}`;
}

function switchView(name) {
  $$('.nav-tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  if (name === 'corpus') loadCorpus();
  if (name === 'verification') loadVerification();
  if (name === 'matrix') loadMatrixView();
  if (name === 'letters') loadLettersView().then(fillLetterFind);
  if (name === 'visuals') loadVisualsView();
  if (name === 'brief') loadBrief();
  if (name === 'pins') loadPinsView();
  if (name === 'analytics') renderAnalytics();
}

function qualityBadge(q) {
  const pct = Math.round((q || 0) * 100);
  const cls = pct >= 70 ? 'badge-ok' : pct >= 45 ? 'badge-accent' : 'badge-bad';
  return `<span class="badge ${cls} mono">OCR ${pct}%</span>`;
}

function pageTypeBadge(pt) {
  const map = {
    typed_text: ['Typed', 'badge-blue'],
    table: ['Table', 'badge-accent'],
    figure_or_map: ['Figure/Map', 'badge-blue'],
    low_quality_scan: ['Low-Q Scan', 'badge-bad'],
    handwriting: ['Handwriting', 'badge-bad'],
    blank: ['Blank', 'badge-muted'],
  };
  const [label, cls] = map[pt] || [pt || 'Page', 'badge-muted'];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

/* ---------- STATS & FACETS ---------- */
async function loadStats() {
  const stats = await api('/api/stats');
  state.stats = stats;
  $('#topbar-meta').textContent =
    `${stats.docs_read} of ${stats.total_docs} read · ${stats.total_pages.toLocaleString()} pages · ${stats.db_size_mb} MB DB`;

  const fillSelect = (id, items, placeholder) => {
    const sel = $(id);
    const prev = sel.value;
    sel.innerHTML = `<option value="">${placeholder}</option>` +
      items.map((x) => `<option value="${esc(x.name)}">${esc(x.name)} (${x.count})</option>`).join('');
    sel.value = prev;
  };
  fillSelect('#filter-collection', stats.facets.collections, 'All collections');
  fillSelect('#filter-category', stats.facets.categories, 'All categories');
  fillSelect('#filter-orientation', stats.facets.orientations, 'All orientations');
  fillSelect('#cov-collection', stats.facets.collections, 'All record groups');
  fillSelect('#lt-collection', stats.facets.collections, 'All record groups');
  fillSelect('#vz-collection', stats.facets.collections, 'All record groups');
  if ($('#view-analytics').classList.contains('active')) renderAnalytics();
}

/* ---------- SEARCH ---------- */
async function runSearch(resetOffset = true) {
  const q = $('#search-input').value.trim();
  if (resetOffset) state.searchOffset = 0;
  state.searchQuery = q;

  if (!q) {
    $('#search-status').textContent = 'Enter a query or pick a Quick Probe to search across all archival PDFs.';
    $('#search-results').innerHTML = '';
    $('#search-pagination').classList.add('hidden');
    return;
  }

  const params = new URLSearchParams({
    q,
    limit: String(state.searchLimit),
    offset: String(state.searchOffset),
  });
  const col = $('#filter-collection').value;
  const cat = $('#filter-category').value;
  const ori = $('#filter-orientation').value;
  const pt = $('#filter-page-type').value;
  if (col) params.set('collection', col);
  if (cat) params.set('category', cat);
  if (ori) params.set('orientation', ori);
  if (pt) params.set('page_type', pt);

  $('#search-status').textContent = 'Searching…';
  try {
    const data = await api(`/api/search?${params.toString()}`);
    state.searchTotal = data.total;
    $('#search-status').innerHTML =
      `Found <strong>${data.total.toLocaleString()}</strong> matching pages for <span class="mono">${esc(data.query)}</span>`;

    if (!data.results.length) {
      $('#search-results').innerHTML = '<div class="empty-state">No matching archival pages. Try broader terms or clear filters.</div>';
      $('#search-pagination').classList.add('hidden');
      return;
    }

    $('#search-results').innerHTML = data.results.map((r) => `
      <article class="hit-card">
        <div class="hit-header">
          <div>
            <span class="badge badge-accent mono">${esc(r.doc_id)}</span>
            <span class="hit-title">${esc(r.file_name)}</span>
          </div>
          <button class="jump-btn" data-doc="${esc(r.doc_id)}" data-page="${r.page_num}">
            PDF p. ${r.page_num} &rsaquo;
          </button>
        </div>
        <div class="hit-meta">
          ${r.archival_collection ? `<span>${esc(r.archival_collection)}</span>` : ''}
          ${r.date_range ? `<span>· ${esc(r.date_range)}</span>` : ''}
          ${r.document_category ? `<span class="badge">${esc(r.document_category)}</span>` : ''}
          ${pageTypeBadge(r.page_type)}
          ${qualityBadge(r.ocr_quality)}
        </div>
        <div class="hit-snippet">${safeSnippet(r.snippet)}</div>
      </article>
    `).join('');

    $$('#search-results .jump-btn').forEach((btn) => {
      btn.addEventListener('click', () => openReader(btn.dataset.doc, Number(btn.dataset.page)));
    });

    const pag = $('#search-pagination');
    if (data.total > state.searchLimit) {
      pag.classList.remove('hidden');
      const start = state.searchOffset + 1;
      const end = Math.min(data.total, state.searchOffset + data.results.length);
      $('#pagination-info').textContent = `${start}–${end} of ${data.total}`;
      $('#btn-prev-page').disabled = state.searchOffset === 0;
      $('#btn-next-page').disabled = end >= data.total;
    } else {
      pag.classList.add('hidden');
    }
  } catch (err) {
    $('#search-status').textContent = `Search error: ${err.message}`;
  }
}

async function loadSavedSearches() {
  const data = await api('/api/saved-searches');
  const list = $('#saved-searches-list');
  if (!data.saved_searches.length) {
    list.innerHTML = '<div class="muted" style="font-size:12px;">No saved searches yet.</div>';
    return;
  }
  list.innerHTML = data.saved_searches.map((s) => `
    <div class="saved-item">
      <button class="saved-run" data-q="${esc(s.query)}" title="${esc(s.query)}">${esc(s.name)}</button>
      <button class="btn-link saved-del" data-id="${s.id}" title="Delete">✕</button>
    </div>
  `).join('');

  $$('.saved-run').forEach((b) => b.addEventListener('click', () => {
    $('#search-input').value = b.dataset.q;
    runSearch(true);
  }));
  $$('.saved-del').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/saved-searches/${b.dataset.id}`, { method: 'DELETE' });
    loadSavedSearches();
  }));
}

/* ---------- CORPUS ---------- */
async function loadCorpus() {
  const params = new URLSearchParams({
    q: $('#corpus-filter-q').value.trim(),
    read_status: $('#corpus-filter-read').value,
    sort: $('#corpus-sort').value,
  });
  const data = await api(`/api/documents?${params.toString()}`);
  $('#corpus-count').textContent = `${data.documents.length} documents`;

  $('#corpus-tbody').innerHTML = data.documents.map((d) => `
    <tr>
      <td class="mono"><span class="badge badge-accent">${esc(d.doc_id)}</span></td>
      <td>
        <div style="font-weight:600;">${esc(d.file_name)}</div>
        <div class="doc-sub">
          ${esc(d.archival_collection)}${d.box_folder ? ' · ' + esc(d.box_folder) : ''}
          ${d.has_unpaginated_txt ? ' · <span class="badge badge-muted">Unpaginated legacy TXT</span>' : ''}
        </div>
        ${d.subdoc_count > 1 ? `<div style="margin-top:5px;"><button class="btn-link corpus-expand" data-doc="${esc(d.doc_id)}" data-open="0">▸ ${d.subdoc_count} archival items inside this PDF</button></div>` : ''}
      </td>
      <td class="mono muted" style="white-space:nowrap;">${esc(d.date_range || '—')}</td>
      <td class="mono">${d.page_count}</td>
      <td>${
        (d.ocr_done_pages ?? d.page_count) === 0
          ? `<span class="badge badge-muted mono" title="Queued for background Apple Vision OCR">Queued 0/${d.page_count}</span>`
          : (d.ocr_done_pages < d.page_count
              ? `${qualityBadge(d.avg_ocr_quality)} <span class="mono muted" style="font-size:11px;">${d.ocr_done_pages}/${d.page_count}</span>`
              : qualityBadge(d.avg_ocr_quality))
      }</td>
      <td>
        <select class="input-xs doc-read-sel" data-doc="${esc(d.doc_id)}">
          <option value="unread" ${d.read_status === 'unread' ? 'selected' : ''}>Unread</option>
          <option value="skimming" ${d.read_status === 'skimming' ? 'selected' : ''}>Skimming</option>
          <option value="read" ${d.read_status === 'read' ? 'selected' : ''}>Read</option>
        </select>
      </td>
      <td>
        <button class="jump-btn corpus-open" data-doc="${esc(d.doc_id)}">Open &rsaquo;</button>
      </td>
    </tr>
    <tr class="hidden" id="subrow-${esc(d.doc_id)}"><td colspan="7" style="padding:0;"><div class="corpus-subdocs" id="subbox-${esc(d.doc_id)}"></div></td></tr>
  `).join('');

  $$('.corpus-open').forEach((b) => b.addEventListener('click', () => openReader(b.dataset.doc, 1)));
  $$('.corpus-expand').forEach((b) => b.addEventListener('click', async () => {
    const docId = b.dataset.doc;
    const row = $(`#subrow-${CSS.escape(docId)}`);
    const box = $(`#subbox-${CSS.escape(docId)}`);
    const isOpen = b.dataset.open === '1';
    if (isOpen) {
      row.classList.add('hidden');
      b.dataset.open = '0';
      b.textContent = b.textContent.replace('▾', '▸');
      return;
    }
    row.classList.remove('hidden');
    b.dataset.open = '1';
    b.textContent = b.textContent.replace('▸', '▾');
    if (!box.dataset.loaded) {
      box.innerHTML = '<div class="muted" style="font-size:12px;">Loading archival items…</div>';
      const subData = await api(`/api/documents/${encodeURIComponent(docId)}/subdocuments`);
      box.dataset.loaded = '1';
      box.innerHTML = subData.subdocuments.map((s) => `
        <div class="corpus-subdoc-row">
          <div>
            <span class="badge badge-blue">${esc(s.doc_type)}</span>
            <strong>${esc(s.title)}</strong>
            ${s.date_str ? `<span class="mono muted"> · ${esc(s.date_str)}</span>` : ''}
            ${s.author_from ? `<span class="muted"> · From: ${esc(s.author_from)}</span>` : ''}
          </div>
          <button class="jump-btn sub-jump" data-doc="${esc(docId)}" data-page="${s.start_page}">
            p. ${s.start_page}${s.end_page > s.start_page ? '–' + s.end_page : ''} &rsaquo;
          </button>
        </div>
      `).join('');
      box.querySelectorAll('.sub-jump').forEach((jb) =>
        jb.addEventListener('click', () => openReader(jb.dataset.doc, Number(jb.dataset.page)))
      );
    }
  }));
  $$('.doc-read-sel').forEach((sel) => sel.addEventListener('change', async () => {
    await api(`/api/documents/${encodeURIComponent(sel.dataset.doc)}`, {
      method: 'PATCH',
      body: JSON.stringify({ read_status: sel.value }),
    });
    loadStats();
    toast(`Marked ${sel.dataset.doc} as ${sel.value}`);
  }));
}

/* ---------- READER (3-COLUMN WITH LEFT PAGE & SUB-DOCUMENT RAIL) ---------- */
function renderRailSubdocs() {
  const subs = state.currentSubdocs || [];
  $('#rail-tab-items').textContent = `Items (${subs.length})`;
  const p = state.currentPageNum;
  $('#rail-items-list').innerHTML = subs.map((s) => {
    const isActive = p >= s.start_page && p <= s.end_page;
    return `
      <div class="subdoc-card ${isActive ? 'active' : ''}" data-start="${s.start_page}" data-id="${s.id}">
        <div class="subdoc-top">
          <span class="badge badge-blue">${esc(s.doc_type)}</span>
          <div style="display:flex;align-items:center;gap:6px;">
            <span class="mono muted" style="font-size:11px;">p.${s.start_page}${s.end_page > s.start_page ? '–' + s.end_page : ''}</span>
            <button class="btn-link sub-edit" data-id="${s.id}" title="Edit item" style="font-size:11px;">✎</button>
            ${subs.length > 1 ? `<button class="btn-link sub-del" data-id="${s.id}" title="Remove split" style="font-size:11px;color:var(--text-dim);">✕</button>` : ''}
          </div>
        </div>
        <div class="subdoc-title">${esc(s.title)}</div>
        ${(s.date_str || s.author_from || s.recipient_to) ? `
          <div class="subdoc-meta">
            ${s.date_str ? esc(s.date_str) : ''}
            ${s.author_from ? ` · From: ${esc(s.author_from)}` : ''}
            ${s.recipient_to ? ` · To: ${esc(s.recipient_to)}` : ''}
          </div>
        ` : ''}
      </div>
    `;
  }).join('') || '<div class="empty-state" style="padding:16px;">No items segmented yet.</div>';

  $$('#rail-items-list .subdoc-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.sub-edit') || e.target.closest('.sub-del')) return;
      loadReaderPage(Number(card.dataset.start));
    });
  });
  $$('#rail-items-list .sub-del').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const res = await api(`/api/subdocuments/${btn.dataset.id}`, { method: 'DELETE' });
      state.currentSubdocs = res.subdocuments;
      renderRailSubdocs();
      toast('Merged split back into previous item');
    });
  });
  $$('#rail-items-list .sub-edit').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const sub = state.currentSubdocs.find((x) => x.id === Number(btn.dataset.id));
      if (!sub) return;
      openSubdocModal(sub);
    });
  });
}

function renderRailPages() {
  const pages = state.currentPages || [];
  $('#rail-tab-pages').textContent = `Pages (${pages.length})`;
  const cur = state.currentPageNum;
  $('#rail-pages-list').innerHTML = pages.map((pg) => {
    const q = pg.ocr_quality || 0;
    const dotCls = pg.char_count === 0 ? 'q-none' : q >= 0.7 ? 'q-ok' : q >= 0.45 ? 'q-warn' : 'q-bad';
    return `
      <div class="page-row ${pg.page_num === cur ? 'active' : ''}" data-p="${pg.page_num}">
        <span><span class="q-dot ${dotCls}"></span><span class="mono">p. ${pg.page_num}</span></span>
        <span class="mono muted" style="font-size:11px;">${pg.word_count > 0 ? pg.word_count + 'w' : pg.page_type}</span>
      </div>
    `;
  }).join('');

  $$('#rail-pages-list .page-row').forEach((row) => {
    row.addEventListener('click', () => loadReaderPage(Number(row.dataset.p)));
  });
  const activeEl = $('#rail-pages-list .page-row.active');
  if (activeEl) activeEl.scrollIntoView({ block: 'nearest' });
}

function openSubdocModal(existing = null) {
  const isEdit = Boolean(existing);
  const sp = existing ? existing.start_page : state.currentPageNum;
  const types = ['letter', 'memorandum', 'report', 'telegram', 'field_notes', 'agreement', 'minutes', 'table_stats', 'cover_sheet', 'document'];
  openModal(isEdit ? `Edit Archival Item (p. ${sp})` : `New Archival Item Starting at p. ${sp}`, `
    <form id="subdoc-form" class="modal-form">
      <label class="field-label">Document Type
        <select id="sd-type">
          ${types.map((t) => `<option value="${t}" ${(existing?.doc_type || 'letter') === t ? 'selected' : ''}>${t}</option>`).join('')}
        </select>
      </label>
      <label class="field-label">Title <input type="text" id="sd-title" value="${esc(existing?.title || '')}" placeholder="e.g. Letter from Floyd Bolton to Dr. Arthur Klatt" required /></label>
      <label class="field-label">Date <input type="text" id="sd-date" value="${esc(existing?.date_str || '')}" placeholder="e.g. February 11, 1971" /></label>
      <label class="field-label">From (Author) <input type="text" id="sd-from" value="${esc(existing?.author_from || '')}" /></label>
      <label class="field-label">To (Recipient) <input type="text" id="sd-to" value="${esc(existing?.recipient_to || '')}" /></label>
      <button type="submit" class="btn btn-primary">${isEdit ? 'Save Changes' : 'Create Item Split'}</button>
    </form>
  `, () => {
    $('#subdoc-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const payload = {
        start_page: sp,
        doc_type: $('#sd-type').value,
        title: $('#sd-title').value.trim(),
        date_str: $('#sd-date').value.trim(),
        author_from: $('#sd-from').value.trim(),
        recipient_to: $('#sd-to').value.trim(),
      };
      const res = isEdit
        ? await api(`/api/subdocuments/${existing.id}`, { method: 'PATCH', body: JSON.stringify(payload) })
        : await api(`/api/documents/${encodeURIComponent(state.currentDoc.doc_id)}/subdocuments`, { method: 'POST', body: JSON.stringify(payload) });
      state.currentSubdocs = res.subdocuments;
      renderRailSubdocs();
      closeModal();
      toast(isEdit ? 'Updated archival item' : `Split new item at p.${sp}`);
    });
  });
}

async function openReader(docId, pageNum = 1) {
  switchView('reader');
  const data = await api(`/api/documents/${encodeURIComponent(docId)}`);
  state.currentDoc = data.document;
  state.currentPages = data.pages;
  state.currentSubdocs = data.subdocuments || [];
  state.currentPageNum = Math.max(1, Math.min(data.document.page_count || 1, pageNum));

  $('#reader-doc-id').textContent = data.document.doc_id;
  $('#reader-doc-title').textContent = data.document.file_name;
  $('#reader-doc-prov').textContent = [data.document.archival_collection, data.document.box_folder, data.document.date_range].filter(Boolean).join(' · ');
  $('#reader-read-status').value = data.document.read_status || 'unread';
  $('#reader-page-total').textContent = `/ ${data.document.page_count}`;
  $('#reader-page-input').max = data.document.page_count;

  renderRailSubdocs();
  renderRailPages();
  await loadReaderPage(state.currentPageNum);
}

async function loadReaderPage(pageNum) {
  if (!state.currentDoc) return;
  const maxP = state.currentDoc.page_count || 1;
  pageNum = Math.max(1, Math.min(maxP, pageNum));
  state.currentPageNum = pageNum;
  $('#reader-page-input').value = pageNum;

  const docId = encodeURIComponent(state.currentDoc.doc_id);
  const imgUrl = authImgUrl(`/api/documents/${docId}/pages/${pageNum}/image?dpi=${state.currentDpi}`);
  $('#reader-scan-container').innerHTML = `<img src="${imgUrl}" alt="Page ${pageNum} scan" />`;

  const data = await api(`/api/documents/${docId}/pages/${pageNum}`);
  const pg = data.page;
  $('#reader-ocr-text').value = pg.ocr_text || '';
  renderReaderTables();
  $('#reader-meta-strip').innerHTML = `
    ${pageTypeBadge(pg.page_type)}
    ${qualityBadge(pg.ocr_quality)}
    <span class="badge mono">Tier: ${esc(pg.ocr_tier)}</span>
    <span class="badge mono">${pg.word_count} words</span>
  `;

  // Show unpaginated-TXT banner if legacy txt lacked page breaks and current page has no OCR yet
  const showBanner = Boolean(state.currentDoc.has_unpaginated_txt) && (!pg.ocr_text || pg.ocr_text.trim().length === 0);
  $('#reader-unpaginated-banner').classList.toggle('hidden', !showBanner);

  // Sync active highlight in Left Rail
  renderRailSubdocs();
  $$('#rail-pages-list .page-row').forEach((row) => {
    row.classList.toggle('active', Number(row.dataset.p) === pageNum);
  });
  const activeEl = $('#rail-pages-list .page-row.active');
  if (activeEl) activeEl.scrollIntoView({ block: 'nearest' });
}

/* ---------- BRIEF & HYPOTHESES ---------- */
async function loadBrief() {
  const [hypData, evData] = await Promise.all([api('/api/hypotheses'), api('/api/evidence')]);

  $('#hypotheses-list').innerHTML = hypData.hypotheses.map((h) => `
    <article class="card">
      <div class="hit-header">
        <span class="badge badge-accent mono">${esc(h.revision_id)}</span>
        <span class="badge badge-ok">${esc(h.status)}</span>
      </div>
      <div class="hyp-label">Initial Hypothesis / Claim</div>
      <div class="hyp-body">${esc(h.initial_claim)}</div>
      ${h.contradictory_evidence ? `<div class="hyp-label">New / Contradictory Archival Evidence</div><div class="hyp-body">${esc(h.contradictory_evidence)}</div>` : ''}
      ${h.primary_citations ? `<div class="hyp-label">Primary Citations</div><div class="hyp-body mono" style="font-size:12px;color:var(--accent);">${esc(h.primary_citations)}</div>` : ''}
      ${h.revised_argument ? `<div class="hyp-label">Revised Interpretation</div><div class="hyp-body">${esc(h.revised_argument)}</div>` : ''}
    </article>
  `).join('') || '<div class="empty-state">No hypotheses yet.</div>';

  $('#evidence-count-badge').textContent = `${evData.evidence.length} items`;
  $('#evidence-list').innerHTML = evData.evidence.map((e) => `
    <article class="card">
      <div class="hit-header">
        <div>
          <span class="badge badge-blue mono">${esc(e.evidence_id)}</span>
          ${e.doc_id ? `<span class="badge badge-accent mono">${esc(e.doc_id)}</span>` : ''}
          ${e.evidence_direction ? `<span class="badge">${esc(e.evidence_direction)}</span>` : ''}
        </div>
        ${e.doc_id ? `<button class="jump-btn ev-jump" data-doc="${esc(e.doc_id)}" data-page="${e.page_num || 1}">PDF p. ${e.page_num || 1} &rsaquo;</button>` : ''}
      </div>
      <div class="hit-meta" style="margin-top:6px;">
        ${e.actor_or_institution ? `<strong>${esc(e.actor_or_institution)}</strong>` : ''}
        ${e.date_str ? `<span>· ${esc(e.date_str)}</span>` : ''}
        ${e.theme_cluster ? `<span class="badge">${esc(e.theme_cluster)}</span>` : ''}
      </div>
      ${e.archival_location ? `<div class="mono muted" style="font-size:11.5px;margin-bottom:6px;">${esc(e.archival_location)}</div>` : ''}
      ${e.quote_or_finding ? `<div class="hit-snippet">${esc(e.quote_or_finding)}</div>` : ''}
    </article>
  `).join('') || '<div class="empty-state">No evidence items yet.</div>';

  $$('.ev-jump').forEach((b) => b.addEventListener('click', () => openReader(b.dataset.doc, Number(b.dataset.page))));
}

/* ---------- PINS VIEW (dedicated page) ---------- */
function roleBadge(role) {
  const map = {
    before: 'badge-muted',
    shift: 'badge-accent',
    after: 'badge-blue',
    capacity: 'badge-ok',
    constraint: 'badge-bad',
  };
  const cls = map[role] || 'badge-muted';
  return `<span class="badge ${cls}">${esc(role || 'evidence')}</span>`;
}

async function loadPinsView() {
  const evData = await api('/api/evidence');
  const items = evData.evidence || [];
  $('#pins-count').textContent = `${items.length} pins`;

  const groups = new Map();
  for (const e of items) {
    const t = e.theme_cluster || 'Uncategorized';
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(e);
  }

  let html = '';
  for (const [theme, pins] of groups) {
    html += `
      <div class="section-header">
        <div><div class="section-kicker">Argument</div><h2>${esc(theme)}</h2></div>
        <span class="mono muted">${pins.length} pins</span>
      </div>
      <div class="card-stack">
        ${pins.map((e) => `
          <article class="card">
            <div class="hit-header">
              <div>
                <span class="badge badge-blue mono">${esc(e.evidence_id)}</span>
                ${e.doc_id ? `<span class="badge badge-accent mono">${esc(e.doc_id)}</span>` : ''}
                ${roleBadge(e.role)}
                ${e.evidence_direction ? `<span class="badge">${esc(e.evidence_direction)}</span>` : ''}
              </div>
              ${e.doc_id ? `<button class="jump-btn pin-view-jump" data-doc="${esc(e.doc_id)}" data-page="${e.page_num || 1}">PDF p. ${e.page_num || 1} &rsaquo;</button>` : ''}
            </div>
            ${e.actor_or_institution ? `<div class="hit-meta" style="margin-top:6px;"><strong>${esc(e.actor_or_institution)}</strong></div>` : ''}
            ${e.archival_location ? `<div class="mono muted" style="font-size:11.5px;margin-bottom:6px;">${esc(e.archival_location)}</div>` : ''}
            ${e.quote_or_finding ? `<div class="hit-snippet">${esc(e.quote_or_finding)}</div>` : ''}
            ${e.note ? `<div class="pin-note">${esc(e.note)}</div>` : ''}
          </article>
        `).join('')}
      </div>`;
  }

  $('#pins-list').innerHTML = html || '<div class="empty-state">No pins yet.</div>';
  $$('#pins-list .pin-view-jump').forEach((b) => b.addEventListener('click', () => openReader(b.dataset.doc, Number(b.dataset.page))));
}

/* ---------- ANALYTICS OVERVIEW ---------- */
function renderBars(elId, rows, labelKey = 'name') {
  const maxVal = Math.max(1, ...rows.map((r) => r.count));
  $(elId).innerHTML = rows.slice(0, 10).map((r) => {
    const pct = Math.round((r.count / maxVal) * 100);
    return `
      <div class="bar-row">
        <div class="bar-row-top">
          <span>${esc(r[labelKey] || 'Unknown')}</span>
          <span class="mono muted">${r.count.toLocaleString()}</span>
        </div>
        <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
      </div>
    `;
  }).join('');
}

function renderAnalytics() {
  const s = state.stats;
  if (!s) return;
  $('#stats-cards').innerHTML = [
    ['Archival PDFs', s.total_docs.toLocaleString()],
    ['Total Pages', s.total_pages.toLocaleString()],
    ['Docs Read', `${s.docs_read} / ${s.total_docs}`],
    ['Avg OCR Quality', `${Math.round(s.avg_ocr_quality * 100)}%`],
    ['Flagged Low-Q Pages', s.low_quality_pages.toLocaleString()],
    ['SQLite DB Size', `${s.db_size_mb} MB`],
  ].map(([lbl, val]) => `
    <div class="stat-card">
      <div class="stat-val">${val}</div>
      <div class="stat-lbl">${lbl}</div>
    </div>
  `).join('');

  renderBars('#chart-page-types', s.page_types, 'page_type');
  renderBars('#chart-ocr-tiers', s.ocr_tiers, 'ocr_tier');
  renderBars('#chart-collections', s.facets.collections, 'name');

  api('/api/capabilities').then((caps) => {
    const b = caps.batch_ocr || {};
    const el = $('#gemini-batch-status');
    if (!el) return;
    if (!b.engine) {
      el.innerHTML = 'No Gemini batch run recorded yet.';
      return;
    }
    const badge = b.running
      ? '<span class="badge badge-ok">Running</span>'
      : (b.paused_quota_reached ? '<span class="badge badge-accent">Daily Quota Reached — Resume Tomorrow</span>' : '<span class="badge badge-muted">Idle</span>');
    el.innerHTML = `
      <div style="margin-bottom:8px;">${badge}</div>
      <div>${esc(b.message || '')}</div>
      ${b.current_doc ? `<div class="mono muted" style="font-size:12px;margin-top:6px;">Current: ${esc(b.current_doc)}</div>` : ''}
      <div class="mono muted" style="font-size:12px;margin-top:4px;">Transcribed this run: ${b.done_this_run ?? 0} · Remaining: ${b.remaining ?? '—'}</div>
    `;
  }).catch(() => {});
}

/* ---------- ENTITIES, VERIFICATION ("THE REFEREE"), MATRIX & PAIRWISE ---------- */
async function loadEntities() {
  const data = await api('/api/entities');
  state.entities = data.entities || [];
  const opts = state.entities
    .filter((e) => e.total_events > 0)
    .map((e) => `<option value="${e.id}">${esc(e.canonical_name)} (${e.doc_count} docs · ${e.total_events})</option>`)
    .join('');
  $('#ref-filter-entity').innerHTML = `<option value="">All entities (${state.entities.length})</option>` + opts;
  $('#pair-a').innerHTML = opts;
  $('#pair-b').innerHTML = opts;
  if ($('#pair-b').options.length > 1) $('#pair-b').selectedIndex = 1;
}

async function loadVerification() {
  if (!state.entities.length) await loadEntities();
  await loadVerificationCitations();
}

async function loadVerificationCitations() {
  const params = new URLSearchParams({ limit: '50' });
  const eid = $('#ref-filter-entity').value;
  const st = $('#ref-filter-status').value;
  const dep = $('#ref-filter-depth').value;
  const loc = $('#ref-filter-location').value;
  if (eid) params.set('entity_id', eid);
  if (st) params.set('referee_status', st);
  if (dep) params.set('depth', dep);
  if (loc) params.set('location', loc);

  const data = await api(`/api/citations?${params.toString()}`);
  const s = data.summary || {};
  $('#ref-summary').textContent =
    `${s.total || 0} events · ${s.verified || 0} verified · ${s.flagged || 0} flagged · ${s.rejected || 0} rejected`;

  if (!data.citations.length) {
    $('#ref-citations-list').innerHTML =
      '<div class="empty-state">No citation events yet. Click <strong>Run Extraction &amp; Referee</strong> to scan all 15,244 pages.</div>';
    return;
  }

  const depthBadge = (d) => {
    const cls = d === 'Central' ? 'badge-ok' : d === 'Substantive' ? 'badge-accent' : d === 'Supporting' ? 'badge-blue' : 'badge-muted';
    return `<span class="badge ${cls}">${esc(d)}</span>`;
  };
  const statusBadge = (st) => {
    const cls = st === 'verified' ? 'badge-ok' : st === 'flagged' ? 'badge-bad' : 'badge-muted';
    return `<span class="badge ${cls}">${esc(st)}</span>`;
  };

  $('#ref-citations-list').innerHTML = data.citations.map((c) => `
    <article class="hit-card">
      <div class="hit-header">
        <div>
          <span class="badge badge-accent mono">${esc(c.source_doc_id)}</span>
          <span class="hit-title">${esc(c.target_name)}</span>
          <span class="muted" style="font-size:12px;"> in ${esc(c.file_name)}</span>
        </div>
        <button class="jump-btn ref-jump" data-doc="${esc(c.source_doc_id)}" data-page="${c.source_page}">
          PDF p. ${c.source_page} &rsaquo;
        </button>
      </div>
      <div class="hit-meta">
        ${depthBadge(c.engagement_depth)}
        <span class="badge">${esc(c.location_type)}</span>
        <span class="badge">${esc(c.citation_mode)}</span>
        ${statusBadge(c.referee_status)}
        ${c.referee_note ? `<span class="mono muted" style="font-size:11.5px;">· ${esc(c.referee_note)}</span>` : ''}
      </div>
      <div class="hit-snippet">${esc(c.verbatim_quote)}</div>
      <div class="ref-actions">
        <button class="btn btn-ghost btn-xs ref-act" data-id="${c.id}" data-status="verified">✓ Verify</button>
        <button class="btn btn-ghost btn-xs ref-act" data-id="${c.id}" data-status="flagged">⚑ Flag</button>
        <button class="btn btn-ghost btn-xs ref-act" data-id="${c.id}" data-status="rejected">✕ Reject</button>
        <button class="btn btn-ghost btn-xs ref-explain" data-quote="${esc(c.verbatim_quote)}" data-title="${esc(c.file_name)}" data-col="${esc(c.archival_collection)}" data-page="${c.source_page}">✦ Explain (Gemini)</button>
      </div>
    </article>
  `).join('');

  $$('.ref-jump').forEach((b) => b.addEventListener('click', () => openReader(b.dataset.doc, Number(b.dataset.page))));
  $$('.ref-act').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/citations/${b.dataset.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ referee_status: b.dataset.status }),
    });
    loadVerificationCitations();
    toast(`Citation #${b.dataset.id} marked ${b.dataset.status}`);
  }));
  $$('.ref-explain').forEach((b) => b.addEventListener('click', () => {
    explainPassageModal(b.dataset.quote, b.dataset.title, b.dataset.col, Number(b.dataset.page));
  }));
}

/* =====================================================================
   COVERAGE (v2, simplified): track a few terms; see WHEN and WHERE the
   archive speaks of them; click any cell for the reading list.
   ===================================================================== */
const ARCHIVAL_ITEM_TYPES = [
  { val: 'letter', label: 'Letters' },
  { val: 'memorandum', label: 'Memoranda' },
  { val: 'report', label: 'Reports' },
  { val: 'telegram', label: 'Telegrams / cables' },
  { val: 'table_stats', label: 'Statistical tables' },
  { val: 'agreement', label: 'Agreements / grants' },
  { val: 'field_notes', label: 'Field notes' },
  { val: 'minutes', label: 'Meeting minutes' },
];
const KIND_NAME = { person: 'person', institution: 'institution', concept: 'concept', doc_type: 'item type', custom_query: 'word' };
const cv = { terms: [], view: 'time', data: null, sel: null, limit: 60 };

function shortName(fn) { return String(fn || '').replace(/\.pdf$/i, ''); }
function periodOf(y) {
  if (y == null) return 'nd';
  if (y < 1940) return 'early';
  const s = Math.floor(y / 5) * 5;
  return `${s}-${s + 4}`;
}
function periodLabel(p) {
  if (p === 'nd') return 'n.d.';
  if (p === 'early') return 'before 1940';
  const [a, b] = p.split('-');
  return `${a}–${String(b).slice(2)}`;
}
function periodRange(p) {
  if (p === 'nd') return 'nd';
  if (p === 'early') return '1000-1939';
  return p;
}
function inkLevel(n, max) {
  if (!n) return 0;
  const r = n / Math.max(1, max);
  return r > 0.75 ? 5 : r > 0.5 ? 4 : r > 0.25 ? 3 : r > 0.1 ? 2 : 1;
}

async function loadMatrixView() {
  if (!state.entities.length) await loadEntities();
  fillCoverageOptions();
  renderCoverageTerms();
  if (cv.terms.length && !cv.data) runCoverage();
  else if (!cv.terms.length) renderCoverageEmpty();
}

function fillCoverageOptions() {
  const opts = [];
  state.entities.filter((e) => e.total_events > 0).forEach((e) => opts.push(`<option value="${esc(e.canonical_name)}">${esc(KIND_NAME[e.entity_type] || e.entity_type)} · ${e.doc_count} files</option>`));
  ARCHIVAL_ITEM_TYPES.forEach((t) => opts.push(`<option value="${esc(t.label)}">item type</option>`));
  $('#cov-options').innerHTML = opts.join('');
}

function specFromInput(raw) {
  const v = raw.trim();
  if (!v) return null;
  const ent = state.entities.find((e) => e.canonical_name.toLowerCase() === v.toLowerCase());
  if (ent) return { spec: `e:${ent.id}`, label: ent.canonical_name, kind: ent.entity_type };
  const t = ARCHIVAL_ITEM_TYPES.find((x) => x.label.toLowerCase() === v.toLowerCase() || x.val === v.toLowerCase());
  if (t) return { spec: `t:${t.val}`, label: t.label, kind: 'doc_type' };
  return { spec: `q:${v}`, label: v, kind: 'custom_query' };
}

function addCoverageTerm(raw) {
  const t = specFromInput(raw);
  if (!t) return;
  if (cv.terms.some((x) => x.spec === t.spec)) return toast(`“${t.label}” is already tracked`);
  if (cv.terms.length >= 8) return toast('Track up to 8 terms at a time');
  cv.terms.push(t);
  cv.sel = null;
  renderCoverageTerms();
  runCoverage();
}

function renderCoverageTerms() {
  const tray = $('#cov-terms');
  if (!cv.terms.length) { tray.innerHTML = ''; return; }
  tray.innerHTML = cv.terms.map((t, i) => `
    <span class="term-pill"><span>${esc(t.label)}</span><em>${esc(KIND_NAME[t.kind] || '')}</em><button data-i="${i}" title="Stop tracking">✕</button></span>`).join('')
    + '<button class="btn-link" id="cov-clear-all">clear all</button>';
  tray.querySelectorAll('button[data-i]').forEach((b) => b.addEventListener('click', () => {
    cv.terms.splice(Number(b.dataset.i), 1);
    cv.sel = null;
    renderCoverageTerms();
    cv.terms.length ? runCoverage() : renderCoverageEmpty();
  }));
  $('#cov-clear-all').addEventListener('click', () => { cv.terms = []; cv.sel = null; renderCoverageTerms(); renderCoverageEmpty(); });
}

function renderCoverageEmpty() {
  cv.data = null;
  const ex = ['Norman Borlaug', 'TMO (Toprak Mahsulleri Ofisi)', 'price support', 'land reform', 'Letters'];
  $('#cov-grid').innerHTML = `
    <div class="cov-empty">
      <p>Track a person, an institution, a concept from your index, an item type, or any word or phrase.
      The table shows <em>when</em> the archive speaks of it (by five-year period) or <em>where</em> (by file);
      click any number to read the passages.</p>
      <p class="cov-try">Try: ${ex.map((x) => `<button class="chip cov-ex" data-v="${esc(x)}">${esc(x)}</button>`).join(' ')}</p>
    </div>`;
  $$('.cov-ex').forEach((b) => b.addEventListener('click', () => addCoverageTerm(b.dataset.v)));
  $('#cov-reading').innerHTML = '<div class="reading-empty">The reading list appears here.</div>';
}

async function runCoverage() {
  if (!cv.terms.length) return renderCoverageEmpty();
  $('#cov-grid').innerHTML = '<div class="empty-state">Reading the stacks…</div>';
  const params = new URLSearchParams({ terms: cv.terms.map((t) => t.spec).join('||'), collection: $('#cov-collection').value || '' });
  try {
    cv.data = await api(`/api/v2/coverage?${params}`);
    renderCoverage();
  } catch (err) {
    $('#cov-grid').innerHTML = `<div class="empty-state">Could not read coverage: ${esc(err.message)}</div>`;
  }
}

function renderCoverage() {
  if (!cv.data) return;
  cv.view === 'time' ? renderCoverageTime() : renderCoverageFiles();
  if (cv.sel) loadReadingList(); else $('#cov-reading').innerHTML = '<div class="reading-empty">Click any number in the table to list the passages behind it.</div>';
}

function coveragePeriods() {
  const present = new Set();
  cv.data.terms.forEach((t) => t.pages.forEach((p) => present.add(periodOf(p[2]))));
  const spans = [...present].filter((p) => p.includes('-')).map((p) => Number(p.split('-')[0]));
  const out = [];
  if (present.has('early')) out.push('early');
  if (spans.length) {
    for (let s = Math.min(...spans); s <= Math.max(...spans); s += 5) out.push(`${s}-${s + 4}`);
  }
  if (present.has('nd')) out.push('nd');
  return out;
}

function renderCoverageTime() {
  const periods = coveragePeriods();
  const vol = {};
  Object.entries(cv.data.volume || {}).forEach(([y, n]) => {
    const p = y === 'nd' ? 'nd' : periodOf(Number(y));
    vol[p] = (vol[p] || 0) + n;
  });
  const rows = cv.data.terms.map((t, i) => {
    const counts = {};
    t.pages.forEach((p) => { const k = periodOf(p[2]); counts[k] = (counts[k] || 0) + 1; });
    const max = Math.max(1, ...periods.filter((p) => p !== 'nd').map((p) => counts[p] || 0));
    return `
      <tr>
        <th class="term-cell"><span class="term-name">${esc(t.label)}</span><span class="term-meta">${esc(KIND_NAME[t.kind] || '')} · ${t.pages.length.toLocaleString()} ${t.kind === 'doc_type' ? 'items' : 'pages'}</span></th>
        ${periods.map((p) => {
          const n = counts[p] || 0;
          const lvl = p === 'nd' ? (n ? 1 : 0) : inkLevel(n, max);
          const on = cv.sel && cv.sel.i === i && cv.sel.period === p ? ' on' : '';
          return n ? `<td><button class="ink ink-${lvl}${on}" data-i="${i}" data-p="${p}">${n}</button></td>` : '<td><span class="ink ink-0">·</span></td>';
        }).join('')}
      </tr>`;
  }).join('');
  $('#cov-grid').innerHTML = `
    <table class="cov2">
      <thead><tr><th></th>${periods.map((p) => `<th>${periodLabel(p)}</th>`).join('')}</tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr><th class="term-cell"><span class="term-meta">all pages in the archive</span></th>${periods.map((p) => `<td>${(vol[p] || 0).toLocaleString()}</td>`).join('')}</tr></tfoot>
    </table>
    <div class="cov-note">Pages dated by their letter or memo where it carries a date, otherwise by the file’s first year. Shading runs along each row, so each term shows its own rise and fall; the bottom line shows how much of the archive survives for each period.</div>`;
  $$('#cov-grid .ink[data-i]').forEach((b) => b.addEventListener('click', () => {
    cv.sel = { i: Number(b.dataset.i), period: b.dataset.p, doc: null };
    cv.limit = 60;
    $$('#cov-grid .ink.on').forEach((x) => x.classList.remove('on'));
    b.classList.add('on');
    loadReadingList();
  }));
}

function renderCoverageFiles() {
  const terms = cv.data.terms;
  const per = {};
  terms.forEach((t, i) => t.pages.forEach((p) => {
    per[p[0]] = per[p[0]] || { total: 0, c: {}, first: {} };
    per[p[0]].total += 1;
    per[p[0]].c[i] = (per[p[0]].c[i] || 0) + 1;
    if (per[p[0]].first[i] == null || p[1] < per[p[0]].first[i]) per[p[0]].first[i] = p[1];
  }));
  const docs = Object.keys(per).sort((a, b) => per[b].total - per[a].total || a.localeCompare(b));
  const colMax = terms.map((_, i) => Math.max(1, ...docs.map((d) => per[d].c[i] || 0)));
  const meta = cv.data.docs || {};
  $('#cov-grid').innerHTML = docs.length ? `
    <table class="cov2 by-file">
      <thead><tr><th class="file-h">File</th>${terms.map((t) => `<th title="${esc(t.label)}">${esc(t.label)}</th>`).join('')}</tr></thead>
      <tbody>${docs.map((d) => {
        const m = meta[d] || {};
        const when = m.date_range || (m.year_start ? String(m.year_start) : 'n.d.');
        return `<tr>
          <th class="file-cell"><button class="file-open" data-doc="${esc(d)}" title="Open ${esc(m.file_name || d)}"><span class="callno">${esc(d)}</span> ${esc(shortName(m.file_name))}</button><span class="term-meta">${esc(when)} · ${esc(m.archival_collection || '')} · ${m.page_count || '?'} pp.</span></th>
          ${terms.map((t, i) => {
            const n = per[d].c[i] || 0;
            const on = cv.sel && cv.sel.i === i && cv.sel.doc === d ? ' on' : '';
            return n ? `<td><button class="ink ink-${inkLevel(n, colMax[i])}${on}" data-i="${i}" data-doc="${esc(d)}">${n}</button></td>` : '<td><span class="ink ink-0">·</span></td>';
          }).join('')}
        </tr>`;
      }).join('')}</tbody>
    </table>
    <div class="cov-note">${docs.length} files, most-mentioning first. Shading runs down each column. Click a file name to open it; click a number to list its passages.</div>`
    : '<div class="empty-state">No file carries these terms.</div>';
  $$('#cov-grid .ink[data-i]').forEach((b) => b.addEventListener('click', () => {
    cv.sel = { i: Number(b.dataset.i), period: null, doc: b.dataset.doc };
    cv.limit = 60;
    $$('#cov-grid .ink.on').forEach((x) => x.classList.remove('on'));
    b.classList.add('on');
    loadReadingList();
  }));
  $$('#cov-grid .file-open').forEach((b) => b.addEventListener('click', () => {
    const d = b.dataset.doc;
    const firsts = Object.values(per[d].first);
    openReader(d, firsts.length ? Math.min(...firsts) : 1);
  }));
}

async function loadReadingList() {
  const sel = cv.sel;
  if (!sel || !cv.data) return;
  const term = cv.data.terms[sel.i];
  if (!term) return;
  const params = new URLSearchParams({ term: term.spec, limit: String(cv.limit), collection: $('#cov-collection').value || '' });
  if (sel.period) params.set('period', periodRange(sel.period));
  if (sel.doc) params.set('doc', sel.doc);
  const scope = sel.doc ? `in ${esc(sel.doc)}` : (sel.period === 'nd' ? 'undated pages' : periodLabel(sel.period));
  const box = $('#cov-reading');
  box.innerHTML = `<div class="reading-head"><div class="reading-title">${esc(term.label)}</div><div class="term-meta">${scope}</div></div><div class="empty-state">Fetching passages…</div>`;
  try {
    const data = await api(`/api/v2/passages?${params}`);
    box.innerHTML = `
      <div class="reading-head">
        <div class="reading-title">${esc(term.label)}</div>
        <div class="term-meta">${scope} · ${data.total} ${term.kind === 'doc_type' ? 'items' : 'pages'}</div>
      </div>
      <ol class="reading-list">${data.passages.map((p) => `
        <li>
          <div class="rl-top">
            <span class="callno">${esc(p.doc_id)}</span>
            <span class="rl-file">${esc(shortName(p.file_name))}</span>
            <button class="jump-btn rl-open" data-doc="${esc(p.doc_id)}" data-page="${p.page_num}">p. ${p.page_num} ›</button>
          </div>
          <div class="rl-meta">${p.year ? p.year : 'n.d.'} · ${esc(p.archival_collection || '')}</div>
          <div class="rl-snip">${safeSnippet(p.snippet)}</div>
        </li>`).join('')}</ol>
      ${data.total > data.passages.length ? `<button class="btn btn-ghost btn-sm" id="rl-more" style="margin:8px 0 4px;">Show more (${data.passages.length} of ${data.total})</button>` : ''}`;
    box.querySelectorAll('.rl-open').forEach((b) => b.addEventListener('click', () => openReader(b.dataset.doc, Number(b.dataset.page))));
    $('#rl-more')?.addEventListener('click', () => { cv.limit = Math.min(200, cv.limit + 70); loadReadingList(); });
    box.scrollTop = 0;
  } catch (err) {
    box.innerHTML = `<div class="empty-state">Could not load passages: ${esc(err.message)}</div>`;
  }
}

function exportMatrixCsv() {
  if (!cv.data || !cv.data.terms.length) return toast('Nothing to export yet');
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [];
  if (cv.view === 'time') {
    const periods = coveragePeriods();
    lines.push(['term', 'kind', ...periods.map(periodLabel)].map(q).join(','));
    cv.data.terms.forEach((t) => {
      const c = {};
      t.pages.forEach((p) => { const k = periodOf(p[2]); c[k] = (c[k] || 0) + 1; });
      lines.push([t.label, t.kind, ...periods.map((p) => c[p] || 0)].map(q).join(','));
    });
  } else {
    const terms = cv.data.terms;
    lines.push(['doc_id', 'file', 'date', 'record_group', ...terms.map((t) => t.label)].map(q).join(','));
    const per = {};
    terms.forEach((t, i) => t.pages.forEach((p) => { per[p[0]] = per[p[0]] || {}; per[p[0]][i] = (per[p[0]][i] || 0) + 1; }));
    Object.keys(per).sort().forEach((d) => {
      const m = cv.data.docs[d] || {};
      lines.push([d, m.file_name, m.date_range || m.year_start || '', m.archival_collection, ...terms.map((_, i) => per[d][i] || 0)].map(q).join(','));
    });
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `coverage_${cv.view}_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* =====================================================================
   CORRESPONDENCE: who wrote to whom, and when
   Four linked views (Letters, People, Network, Over time) share one set of
   filters, one period (the timeline strip) and one focus (a person, a pair
   of correspondents, or a single letter). Every name, year, line and row
   is clickable and moves the focus; the trail above the views steps back.
   ===================================================================== */
const LT_TYPES = ['letter', 'memorandum', 'telegram'];
const lt = {
  letters: [], curated: new Set(), loaded: false, minTies: 2,
  mode: 'letters', sel: null, trail: [],
  y0: null, y1: null, types: new Set(LT_TYPES), q: '',
  sort: { key: 'date', dir: 1 }, psort: { key: 'total', dir: -1 },
  pos: new Map(), view: { k: 1, x: 0, y: 0 }, graph: null, people: null, limit: 200,
};

function ltKeyOf(l) { return `${l.doc_id}:p${l.start_page}`; }
function ltDateSort(l) {
  // year, then a best-effort month/day from date_str, so letters sort inside a year
  const m = String(l.date_str || '').match(/\b(\d{1,2})?\s*(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|Oca|Şub|Mart|Nis|Haz|Tem|Ağu|Eyl|Eki|Kas|Ara)[a-zçğıöşü]*\.?\s*(\d{1,2})?/i);
  const mon = m ? ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[2].slice(0, 3).toLowerCase()) : -1;
  const trMon = m ? ['oca', 'şub', 'mar', 'nis', 'may', 'haz', 'tem', 'ağu', 'eyl', 'eki', 'kas', 'ara'].indexOf(m[2].slice(0, 3).toLowerCase()) : -1;
  const mo = mon >= 0 ? mon : trMon >= 0 ? trMon : 0;
  const day = m ? Number(m[1] || m[3] || 0) : 0;
  return (l.year || 9999) * 10000 + mo * 100 + Math.min(31, day);
}

async function loadLettersView(rebuild = false) {
  if (lt.loaded && !rebuild) { renderLetters(); return; }
  $('#lt-pane-letters').innerHTML = '<div class="empty-state">Reading inside addresses and signatures…</div>';
  try {
    const data = await api(`/api/v2/letters${rebuild ? '?rebuild=1' : ''}`);
    lt.letters = (data.letters || []).map((l) => ({ ...l, _k: ltKeyOf(l), _s: ltDateSort(l),
      _hay: `${l.sender_name || ''} ${l.recipient_name || ''} ${l.title || ''} ${l.file_name || ''} ${l.date_str || ''} ${l.doc_id}`.toLowerCase() }));
    lt.curated = new Set(data.curated_people || []);
    lt.loaded = true;
    lt.people = null;
    const both = lt.letters.filter((l) => l.sender_key && l.recipient_key).length;
    $('#lt-dek-n').textContent = `${lt.letters.length.toLocaleString()} distinct letters, memoranda and telegrams (duplicate copies filed in two folders are counted once); sender and recipient identified in ${both.toLocaleString()}.${state.dataVersion ? ` Data version ${state.dataVersion}, the same dataset used in the articles.` : ''}`;
    if (rebuild) toast('Correspondence index rebuilt');
    renderLetters();
  } catch (err) {
    $('#lt-pane-letters').innerHTML = `<div class="empty-state">Could not build the correspondence index: ${esc(err.message)}</div>`;
  }
}

/* ---------- filters ---------- */
function ltBaseScope(ignoreYears = false) {
  const col = $('#lt-collection').value;
  const q = lt.q.trim().toLowerCase();
  return lt.letters.filter((l) => {
    if (!lt.types.has(l.doc_type)) return false;
    if (col && l.archival_collection !== col) return false;
    if (q && !q.split(/\s+/).every((w) => l._hay.includes(w))) return false;
    if (!ignoreYears) {
      if (lt.y0 && (!l.year || l.year < lt.y0)) return false;
      if (lt.y1 && (!l.year || l.year > lt.y1)) return false;
    }
    return true;
  });
}
function lettersInScope() { return ltBaseScope(false); }

function ltFocusFilter(list, sel = lt.sel) {
  if (!sel) return list;
  if (sel.type === 'node') return list.filter((l) => l.sender_key === sel.key || l.recipient_key === sel.key);
  if (sel.type === 'edge') {
    const [a, b] = sel.key.split('§');
    return list.filter((l) => (l.sender_key === a && l.recipient_key === b) || (l.sender_key === b && l.recipient_key === a));
  }
  if (sel.type === 'letter') {
    const l = lt.letters.find((x) => x._k === sel.key);
    if (!l) return list;
    if (l.sender_key && l.recipient_key) {
      const ek = [l.sender_key, l.recipient_key].sort();
      return ltFocusFilter(list, { type: 'edge', key: ek.join('§') });
    }
    return list;
  }
  return list;
}

function ltPeople(scope) {
  const people = new Map();
  const get = (k, name) => {
    if (!people.has(k)) people.set(k, { key: k, name, sent: 0, recv: 0, partners: new Map(), years: new Map() });
    return people.get(k);
  };
  scope.forEach((l) => {
    const touch = (p, partnerKey, out) => {
      if (out) p.sent += 1; else p.recv += 1;
      if (partnerKey) p.partners.set(partnerKey, (p.partners.get(partnerKey) || 0) + 1);
      if (l.year) p.years.set(l.year, (p.years.get(l.year) || 0) + 1);
    };
    if (l.sender_key) touch(get(l.sender_key, l.sender_name), l.recipient_key, true);
    if (l.recipient_key) touch(get(l.recipient_key, l.recipient_name), l.sender_key, false);
  });
  people.forEach((p) => {
    const ys = [...p.years.keys()];
    p.total = p.sent + p.recv;
    p.first = ys.length ? Math.min(...ys) : null;
    p.last = ys.length ? Math.max(...ys) : null;
  });
  return people;
}
function ltName(key) {
  const p = lt.people && lt.people.get(key);
  if (p) return p.name;
  const l = lt.letters.find((x) => x.sender_key === key || x.recipient_key === key);
  return l ? (l.sender_key === key ? l.sender_name : l.recipient_name) : key;
}

/* ---------- focus & trail ---------- */
function ltSelLabel(sel) {
  if (!sel) return 'All correspondence';
  if (sel.type === 'node') return ltName(sel.key);
  if (sel.type === 'edge') { const [a, b] = sel.key.split('§'); return `${ltName(a)} ↔ ${ltName(b)}`; }
  const l = lt.letters.find((x) => x._k === sel.key);
  return l ? `${l.sender_name || '?'} → ${l.recipient_name || '?'}, ${l.date_str || l.year || 'n.d.'}` : sel.key;
}
function ltFocus(sel, opts = {}) {
  const same = JSON.stringify(sel) === JSON.stringify(lt.sel);
  if (!same && !opts.noTrail) lt.trail.push(lt.sel);
  if (lt.trail.length > 30) lt.trail.shift();
  lt.sel = sel;
  lt.limit = 200;
  if (opts.mode) ltSetMode(opts.mode, true);
  renderLetters();
}
function ltBack() {
  if (!lt.trail.length) { if (lt.sel) ltFocus(null, { noTrail: true }); return; }
  lt.sel = lt.trail.pop();
  renderLetters();
}
function ltSetMode(m, silent = false) {
  lt.mode = m;
  $$('#lt-mode button').forEach((b) => b.classList.toggle('active', b.dataset.m === m));
  ['letters', 'people', 'network', 'timeline'].forEach((x) => $(`#lt-pane-${x}`).classList.toggle('hidden', x !== m));
  if (!silent) renderLetters();
}
function ltSetYears(y0, y1) {
  lt.y0 = y0 || null; lt.y1 = y1 || null;
  if (lt.y0 && lt.y1 && lt.y0 > lt.y1) [lt.y0, lt.y1] = [lt.y1, lt.y0];
  lt.limit = 200;
  renderLetters();
}

function renderCrumbs() {
  const host = $('#lt-crumbs');
  const parts = [];
  parts.push(`<button class="btn-link" id="lt-back" ${lt.sel || lt.trail.length ? '' : 'disabled'}>← back</button>`);
  parts.push(`<button class="crumb ${lt.sel ? '' : 'on'}" data-c="all">All correspondence</button>`);
  const sel = lt.sel;
  if (sel) {
    if (sel.type === 'edge' || sel.type === 'letter') {
      const l = sel.type === 'letter' ? lt.letters.find((x) => x._k === sel.key) : null;
      const [a, b] = sel.type === 'edge' ? sel.key.split('§') : [l?.sender_key, l?.recipient_key];
      if (a) parts.push(`<span class="crumb-sep">›</span><button class="crumb" data-c="node" data-k="${esc(a)}">${esc(ltName(a))}</button>`);
      if (a && b) parts.push(`<span class="crumb-sep">›</span><button class="crumb ${sel.type === 'edge' ? 'on' : ''}" data-c="edge" data-k="${esc([a, b].sort().join('§'))}">with ${esc(ltName(b))}</button>`);
      if (l) parts.push(`<span class="crumb-sep">›</span><span class="crumb on">${esc(l.date_str || l.year || 'n.d.')} · ${esc(l.doc_id)} p. ${l.start_page}</span>`);
    } else {
      parts.push(`<span class="crumb-sep">›</span><span class="crumb on">${esc(ltSelLabel(sel))}</span>`);
    }
  }
  const period = (lt.y0 || lt.y1 ? `<span class="crumb-period">${lt.y0 || '…'}–${lt.y1 || '…'}</span>` : '')
    + (sel && !ltFocusFilter(lettersInScope()).length ? '<span class="crumb-warn">nothing for this focus in the current period or filters</span>' : '');
  host.innerHTML = parts.join('') + period;
  $('#lt-back').addEventListener('click', ltBack);
  host.querySelectorAll('.crumb[data-c]').forEach((b) => b.addEventListener('click', () => {
    const c = b.dataset.c;
    ltFocus(c === 'all' ? null : { type: c, key: b.dataset.k });
  }));
}

/* ---------- timeline strip ---------- */
function renderTimelineStrip() {
  const base = ltBaseScope(true);
  const focus = lt.sel ? ltFocusFilter(base) : null;
  const years = base.map((l) => l.year).filter(Boolean);
  const host = $('#lt-tl');
  if (!years.length) { host.innerHTML = '<div class="empty-state">No dated letters.</div>'; return; }
  const yMin = Math.min(...years), yMax = Math.max(...years);
  const count = (list) => { const m = new Map(); list.forEach((l) => { if (l.year) m.set(l.year, (m.get(l.year) || 0) + 1); }); return m; };
  const all = count(base), foc = focus ? count(focus) : null;
  const N = yMax - yMin + 1, W = 1000, H = 92, padB = 18, bw = W / N;
  const maxV = Math.max(...all.values());
  const h = (v) => (v / maxV) * (H - padB - 6);
  const inRange = (y) => (!lt.y0 || y >= lt.y0) && (!lt.y1 || y <= lt.y1);
  let bars = '';
  for (let y = yMin; y <= yMax; y++) {
    const x = (y - yMin) * bw, v = all.get(y) || 0, f = foc ? (foc.get(y) || 0) : 0;
    bars += `<g class="tl-y ${inRange(y) ? '' : 'out'}" data-y="${y}">
      <rect class="tl-hit" x="${x.toFixed(1)}" y="0" width="${bw.toFixed(1)}" height="${H}"></rect>
      <rect class="tl-all" x="${(x + 1).toFixed(1)}" y="${(H - padB - h(v)).toFixed(1)}" width="${Math.max(1, bw - 2).toFixed(1)}" height="${h(v).toFixed(1)}"></rect>
      ${f ? `<rect class="tl-foc" x="${(x + 1).toFixed(1)}" y="${(H - padB - h(f)).toFixed(1)}" width="${Math.max(1, bw - 2).toFixed(1)}" height="${h(f).toFixed(1)}"></rect>` : ''}
      ${(y % 5 === 0 || N <= 25) && x > 14 && x < W - 14 ? `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 4}">${y}</text>` : ''}
      <title>${y}: ${v} letter${v === 1 ? '' : 's'}${foc ? ` · ${f} in focus` : ''}</title>
    </g>`;
  }
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="tl-svg">${bars}</svg>`;
  const svg = host.querySelector('svg');
  const yearAt = (ev) => {
    const r = svg.getBoundingClientRect();
    return Math.max(yMin, Math.min(yMax, yMin + Math.floor(((ev.clientX - r.left) / r.width) * N)));
  };
  let start = null;
  svg.addEventListener('mousedown', (ev) => { start = yearAt(ev); ev.preventDefault(); });
  svg.addEventListener('mousemove', (ev) => {
    if (start == null) return;
    const y = yearAt(ev), a = Math.min(start, y), b = Math.max(start, y);
    svg.querySelectorAll('.tl-y').forEach((g) => g.classList.toggle('drag', +g.dataset.y >= a && +g.dataset.y <= b));
  });
  const finish = (ev) => {
    if (start == null) return;
    const y = yearAt(ev), a = Math.min(start, y), b = Math.max(start, y);
    start = null;
    if (a === b && lt.y0 === a && lt.y1 === a) ltSetYears(null, null); else ltSetYears(a, b);
  };
  svg.addEventListener('mouseup', finish);
  svg.addEventListener('mouseleave', () => { if (start != null) { start = null; svg.querySelectorAll('.drag').forEach((g) => g.classList.remove('drag')); } });
  const lbl = lt.y0 || lt.y1 ? (lt.y0 === lt.y1 ? `${lt.y0}` : `${lt.y0 || yMin}–${lt.y1 || yMax}`) : `All years (${yMin}–${yMax})`;
  const inScope = lettersInScope();
  const nFocus = lt.sel ? ltFocusFilter(inScope).length : null;
  $('#lt-range-label').innerHTML = `${esc(lbl)} · <b>${inScope.length.toLocaleString()}</b> items${nFocus != null ? ` · <span class="tl-key-foc"></span><b>${nFocus.toLocaleString()}</b> in focus` : ''}`;
  $('#lt-range-clear').classList.toggle('hidden', !(lt.y0 || lt.y1));
}

/* ---------- Letters pane ---------- */
function ltSortList(list) {
  const { key, dir } = lt.sort;
  const val = {
    date: (l) => l._s, from: (l) => (l.sender_name || '~').toLowerCase(), to: (l) => (l.recipient_name || '~').toLowerCase(),
    type: (l) => l.doc_type, file: (l) => `${l.doc_id}:${String(l.start_page).padStart(5, '0')}`,
  }[key];
  return [...list].sort((a, b) => (val(a) < val(b) ? -1 : val(a) > val(b) ? 1 : a._s - b._s) * dir);
}
function renderLettersPane() {
  const host = $('#lt-pane-letters');
  const list = ltSortList(ltFocusFilter(lettersInScope()));
  const selKey = lt.sel?.type === 'letter' ? lt.sel.key : null;
  const th = (k, label) => `<th class="sortable ${lt.sort.key === k ? (lt.sort.dir > 0 ? 'asc' : 'desc') : ''}" data-s="${k}">${label}</th>`;
  const who = (key, name) => key ? `<button class="btn-link pk" data-k="${esc(key)}">${esc(name)}</button>` : `<span class="muted">${esc(name || 'unidentified')}</span>`;
  const shown = list.slice(0, lt.limit);
  host.innerHTML = `
    <div class="cr-list-head"><b>${list.length.toLocaleString()}</b> ${list.length === 1 ? 'item' : 'items'}${lt.sel && lt.sel.type !== 'letter' ? ` for <i>${esc(ltSelLabel(lt.sel))}</i>` : ''}${lt.y0 || lt.y1 ? ` in ${lt.y0 || '…'}–${lt.y1 || '…'}` : ''}</div>
    <div class="cr-table-wrap"><table class="cr-table">
      <thead><tr>${th('date', 'Date')}${th('from', 'From')}<th></th>${th('to', 'To')}${th('type', 'Type')}${th('file', 'Where')}</tr></thead>
      <tbody>${shown.map((l) => `
        <tr data-l="${esc(l._k)}" class="${l._k === selKey ? 'on' : ''}">
          <td class="c-date">${esc(l.date_str || (l.year ? String(l.year) : 'n.d.'))}</td>
          <td>${who(l.sender_key, l.sender_name)}</td>
          <td class="c-arrow">${l.sender_key && l.recipient_key ? `<button class="btn-link pe" title="All letters between these two" data-e="${esc([l.sender_key, l.recipient_key].sort().join('§'))}">⇄</button>` : '→'}</td>
          <td>${who(l.recipient_key, l.recipient_name)}</td>
          <td class="c-type">${l.doc_type === 'letter' ? 'letter' : l.doc_type === 'memorandum' ? 'memo' : 'telegram'}</td>
          <td class="c-file"><span class="callno">${esc(l.doc_id)}</span> p. ${l.start_page}</td>
        </tr>`).join('')}</tbody>
    </table></div>
    ${list.length > shown.length ? `<div class="cr-more"><button class="btn btn-ghost btn-sm" id="lt-more">Show ${Math.min(400, list.length - shown.length)} more (${shown.length} of ${list.length})</button></div>` : ''}
    ${!list.length ? '<div class="empty-state">Nothing matches. Clear the filter, widen the period or step back.</div>' : ''}`;
  host.querySelectorAll('th.sortable').forEach((t) => t.addEventListener('click', () => {
    const k = t.dataset.s;
    lt.sort = { key: k, dir: lt.sort.key === k ? -lt.sort.dir : 1 };
    renderLettersPane();
  }));
  host.querySelectorAll('tr[data-l]').forEach((tr) => tr.addEventListener('click', (ev) => {
    if (ev.target.closest('button')) return;
    ltFocus({ type: 'letter', key: tr.dataset.l });
  }));
  host.querySelectorAll('.pk').forEach((b) => b.addEventListener('click', () => ltFocus({ type: 'node', key: b.dataset.k })));
  host.querySelectorAll('.pe').forEach((b) => b.addEventListener('click', () => ltFocus({ type: 'edge', key: b.dataset.e })));
  $('#lt-more')?.addEventListener('click', () => { lt.limit += 400; renderLettersPane(); });
  host.querySelector('tr.on')?.scrollIntoView({ block: 'nearest' });
}

/* ---------- People pane ---------- */
function ltSpark(years, y0, y1, w = 120, h = 18) {
  if (!y0 || !y1) return '';
  const N = y1 - y0 + 1, bw = w / N;
  const mx = Math.max(1, ...years.values());
  let s = '';
  years.forEach((v, y) => { const bh = Math.max(1.5, (v / mx) * h); s += `<rect x="${((y - y0) * bw).toFixed(1)}" y="${(h - bh).toFixed(1)}" width="${Math.max(1, bw - 0.6).toFixed(1)}" height="${bh.toFixed(1)}"></rect>`; });
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">${s}</svg>`;
}
function renderPeoplePane() {
  const host = $('#lt-pane-people');
  const scope = lettersInScope();
  const people = ltPeople(scope);
  let list = [...people.values()];
  const q = lt.q.trim().toLowerCase();
  if (q) { const m = list.filter((p) => p.name.toLowerCase().includes(q)); if (m.length) list = m; }
  if (lt.sel?.type === 'node') {
    const me = people.get(lt.sel.key);
    if (me) list = list.filter((p) => p.key === me.key || me.partners.has(p.key));
  }
  const years = scope.map((l) => l.year).filter(Boolean);
  const y0 = years.length ? Math.min(...years) : null, y1 = years.length ? Math.max(...years) : null;
  const { key, dir } = lt.psort;
  const val = { name: (p) => p.name.toLowerCase(), total: (p) => p.total, sent: (p) => p.sent, recv: (p) => p.recv, partners: (p) => p.partners.size, first: (p) => p.first || 9999, last: (p) => p.last || 0 }[key];
  list.sort((a, b) => (val(a) < val(b) ? -1 : val(a) > val(b) ? 1 : b.total - a.total) * dir);
  const th = (k, label, title = '') => `<th class="sortable ${key === k ? (dir > 0 ? 'asc' : 'desc') : ''}" data-s="${k}" title="${title}">${label}</th>`;
  const shown = list.slice(0, lt.limit);
  host.innerHTML = `
    <div class="cr-list-head"><b>${list.length.toLocaleString()}</b> correspondents${lt.sel?.type === 'node' ? ` linked to <i>${esc(ltSelLabel(lt.sel))}</i>` : ''}</div>
    <div class="cr-table-wrap"><table class="cr-table cr-people">
      <thead><tr>${th('name', 'Name')}${th('total', 'Letters')}${th('sent', 'Wrote')}${th('recv', 'Received')}${th('partners', 'Corresp.', 'Number of different correspondents')}${th('first', 'From')}${th('last', 'To')}<th>Activity ${y0 || ''}–${y1 || ''}</th></tr></thead>
      <tbody>${shown.map((p) => `
        <tr data-k="${esc(p.key)}" class="${lt.sel?.type === 'node' && lt.sel.key === p.key ? 'on' : ''}">
          <td><button class="btn-link pk">${esc(p.name)}</button>${lt.curated.has(p.name) ? ' <span class="idx-mark" title="In your index">◆</span>' : ''}</td>
          <td class="num">${p.total}</td><td class="num">${p.sent || ''}</td><td class="num">${p.recv || ''}</td><td class="num">${p.partners.size}</td>
          <td class="num">${p.first || ''}</td><td class="num">${p.last || ''}</td>
          <td>${ltSpark(p.years, y0, y1)}</td>
        </tr>`).join('')}</tbody>
    </table></div>
    ${list.length > shown.length ? `<div class="cr-more"><button class="btn btn-ghost btn-sm" id="lt-more-p">Show more (${shown.length} of ${list.length})</button></div>` : ''}`;
  host.querySelectorAll('th.sortable').forEach((t) => t.addEventListener('click', () => {
    const k = t.dataset.s;
    lt.psort = { key: k, dir: lt.psort.key === k ? -lt.psort.dir : (k === 'name' || k === 'first' ? 1 : -1) };
    renderPeoplePane();
  }));
  host.querySelectorAll('tr[data-k]').forEach((tr) => tr.addEventListener('click', () => ltFocus({ type: 'node', key: tr.dataset.k })));
  $('#lt-more-p')?.addEventListener('click', () => { lt.limit += 400; renderPeoplePane(); });
}

/* ---------- Over time pane: people × years ---------- */
function renderTimelinePane() {
  const host = $('#lt-pane-timeline');
  const scope = lettersInScope();
  const people = ltPeople(scope);
  let rows;
  if (lt.sel?.type === 'node' && people.get(lt.sel.key)) {
    const me = people.get(lt.sel.key);
    rows = [me, ...[...me.partners.entries()].sort((a, b) => b[1] - a[1]).slice(0, 34).map(([k]) => people.get(k)).filter(Boolean)];
  } else if (lt.sel?.type === 'edge') {
    rows = lt.sel.key.split('§').map((k) => people.get(k)).filter(Boolean);
  } else {
    rows = [...people.values()].sort((a, b) => b.total - a.total).slice(0, 35);
  }
  const years = scope.map((l) => l.year).filter(Boolean);
  if (!rows.length || !years.length) { host.innerHTML = '<div class="empty-state">No dated correspondence in this selection.</div>'; return; }
  const y0 = Math.min(...years), y1 = Math.max(...years), N = y1 - y0 + 1;
  const rowsYears = rows.map((p) => {
    if (lt.sel?.type === 'node' && p.key !== lt.sel.key) {
      // for a partner row, count only letters exchanged with the focused person
      const m = new Map();
      ltFocusFilter(scope, { type: 'edge', key: [p.key, lt.sel.key].sort().join('§') }).forEach((l) => { if (l.year) m.set(l.year, (m.get(l.year) || 0) + 1); });
      return m;
    }
    return p.years;
  });
  const mx = Math.max(1, ...rowsYears.flatMap((m) => [...m.values()]));
  const shade = (v) => (v ? `var(--h${Math.min(6, 1 + Math.floor((Math.log(1 + v) / Math.log(1 + mx)) * 5.99))})` : 'transparent');
  const head = Array.from({ length: N }, (_, i) => y0 + i).map((y) => `<th class="hm-y ${y % 5 === 0 ? 'tick' : ''}" data-y="${y}">${y % 5 === 0 || N <= 20 ? `<span>${y}</span>` : ''}</th>`).join('');
  host.innerHTML = `
    <div class="cr-list-head">${lt.sel?.type === 'node' ? `Letters exchanged with <i>${esc(ltSelLabel(lt.sel))}</i>, year by year (top row: all of their letters)` : 'The most active correspondents, year by year'}. Click a cell for those letters; click a year to narrow the period.</div>
    <div class="cr-table-wrap"><table class="heatmap">
      <thead><tr><th class="hm-name"></th>${head}<th class="hm-tot">total</th></tr></thead>
      <tbody>${rows.map((p, i) => `<tr class="${lt.sel?.type === 'node' && p.key === lt.sel.key ? 'me' : ''}">
        <th class="hm-name"><button class="btn-link pk" data-k="${esc(p.key)}">${esc(p.name)}</button></th>
        ${Array.from({ length: N }, (_, j) => { const y = y0 + j, v = rowsYears[i].get(y) || 0; return `<td class="hm-c ${v ? 'has' : ''}" style="background:${shade(v)}" data-k="${esc(p.key)}" data-y="${y}" title="${esc(p.name)}, ${y}: ${v}">${v && N <= 22 ? v : ''}</td>`; }).join('')}
        <td class="hm-tot">${[...rowsYears[i].values()].reduce((s, v) => s + v, 0)}</td></tr>`).join('')}</tbody>
    </table></div>`;
  host.querySelectorAll('.pk').forEach((b) => b.addEventListener('click', () => ltFocus({ type: 'node', key: b.dataset.k })));
  host.querySelectorAll('th.hm-y').forEach((t) => t.addEventListener('click', () => ltSetYears(+t.dataset.y, +t.dataset.y)));
  host.querySelectorAll('td.hm-c.has').forEach((td) => td.addEventListener('click', () => {
    const k = td.dataset.k, y = +td.dataset.y;
    const sel = lt.sel?.type === 'node' && k !== lt.sel.key ? { type: 'edge', key: [k, lt.sel.key].sort().join('§') } : { type: 'node', key: k };
    lt.y0 = y; lt.y1 = y;
    ltFocus(sel, { mode: 'letters' });
  }));
}

/* ---------- Network pane ---------- */
function buildGraph() {
  const scope = lettersInScope();
  const nodes = new Map();
  const edges = new Map();
  const node = (k, name) => {
    if (!nodes.has(k)) nodes.set(k, { key: k, name, sent: 0, recv: 0, partners: new Set(), years: [] });
    return nodes.get(k);
  };
  scope.forEach((l) => {
    if (!l.sender_key || !l.recipient_key) return;
    const a = node(l.sender_key, l.sender_name);
    const b = node(l.recipient_key, l.recipient_name);
    a.sent += 1; b.recv += 1;
    a.partners.add(b.key); b.partners.add(a.key);
    if (l.year) { a.years.push(l.year); b.years.push(l.year); }
    const ek = [a.key, b.key].sort().join('§');
    if (!edges.has(ek)) edges.set(ek, { key: ek, a: [a.key, b.key].sort()[0], b: [a.key, b.key].sort()[1], n: 0 });
    edges.get(ek).n += 1;
  });
  let keptEdges = [...edges.values()].filter((e) => e.n >= lt.minTies);
  // keep the focused person's ties visible even when they are below the minimum
  const fk = lt.sel?.type === 'node' ? lt.sel.key : null;
  if (fk) keptEdges = [...edges.values()].filter((e) => e.n >= lt.minTies || e.a === fk || e.b === fk);
  const keep = new Set(keptEdges.flatMap((e) => [e.a, e.b]));
  const keptNodes = [...nodes.values()].filter((n) => keep.has(n.key));
  return { scope, allNodes: nodes, nodes: keptNodes, edges: keptEdges };
}

function hashSeed(s) { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967295; }

function frLayout(keys, edges, W, H, seedPos) {
  // Fruchterman–Reingold inside a W×H box; returns Map key -> {x, y}, fitted to the box
  const N = keys.length;
  const out = new Map();
  if (N === 1) { out.set(keys[0], { x: W / 2, y: H / 2 }); return out; }
  const idx = new Map(keys.map((k, i) => [k, i]));
  const P = keys.map((key) => {
    const old = seedPos && seedPos.get(key);
    if (old) return { x: old.x, y: old.y };
    const ang = hashSeed(key) * Math.PI * 2, rad = 0.1 + hashSeed(key + '·') * 0.4;
    return { x: W / 2 + Math.cos(ang) * rad * W, y: H / 2 + Math.sin(ang) * rad * H };
  });
  const k = Math.sqrt((W * H) / N) * 0.62;
  const E = edges.map((e) => [idx.get(e.a), idx.get(e.b), 0.7 + Math.log2(1 + e.n) * 0.3]);
  const iters = N > 250 ? 240 : 360;
  let t = Math.max(W, H) / 6;
  for (let it = 0; it < iters; it++) {
    const D = P.map(() => ({ x: 0, y: 0 }));
    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        const dx = P[i].x - P[j].x, dy = P[i].y - P[j].y;
        const d = Math.sqrt(dx * dx + dy * dy) || 0.01;
        const f = (k * k) / d;
        D[i].x += (dx / d) * f; D[i].y += (dy / d) * f;
        D[j].x -= (dx / d) * f; D[j].y -= (dy / d) * f;
      }
    }
    for (const [i, j, w] of E) {
      const dx = P[i].x - P[j].x, dy = P[i].y - P[j].y;
      const d = Math.sqrt(dx * dx + dy * dy) || 0.01;
      const f = ((d * d) / k) * w;
      D[i].x -= (dx / d) * f; D[i].y -= (dy / d) * f;
      D[j].x += (dx / d) * f; D[j].y += (dy / d) * f;
    }
    for (let i = 0; i < N; i++) {
      D[i].x += (W / 2 - P[i].x) * 0.05; D[i].y += (H / 2 - P[i].y) * 0.05;
      const d = Math.sqrt(D[i].x * D[i].x + D[i].y * D[i].y) || 0.01;
      P[i].x += (D[i].x / d) * Math.min(d, t);
      P[i].y += (D[i].y / d) * Math.min(d, t);
    }
    t = Math.max(0.3, t * 0.985);
  }
  const xs = P.map((p) => p.x), ys = P.map((p) => p.y);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const sc = Math.min(W / Math.max(1, x1 - x0), H / Math.max(1, y1 - y0));
  keys.forEach((key, i) => out.set(key, {
    x: (P[i].x - x0) * sc + (W - (x1 - x0) * sc) / 2,
    y: (P[i].y - y0) * sc + (H - (y1 - y0) * sc) / 2,
  }));
  return out;
}

function layoutGraph(g, W, H) {
  if (!g.nodes.length) return;
  // connected components
  const adj = new Map(g.nodes.map((n) => [n.key, []]));
  g.edges.forEach((e) => { adj.get(e.a).push(e.b); adj.get(e.b).push(e.a); });
  const seen = new Set(), comps = [];
  g.nodes.forEach((n) => {
    if (seen.has(n.key)) return;
    const c = [], st = [n.key]; seen.add(n.key);
    while (st.length) { const k = st.pop(); c.push(k); adj.get(k).forEach((x) => { if (!seen.has(x)) { seen.add(x); st.push(x); } }); }
    comps.push(c);
  });
  comps.sort((a, b) => b.length - a.length);
  const main = comps[0], rest = comps.slice(1);
  const m = 40;
  const sideW = rest.length ? Math.min(260, 110 + Math.ceil(rest.length / 8) * 60) : 0;
  const pos = new Map();
  const mainEdges = g.edges.filter((e) => main.includes(e.a));
  frLayout(main, mainEdges, W - sideW - 2 * m, H - 2 * m, lt.pos).forEach((p, k) => pos.set(k, { x: p.x + m, y: p.y + m }));
  if (rest.length) {
    // file the separate exchanges in a column of cells to the right
    const cols = Math.max(1, Math.round(sideW / 120));
    const cellW = (sideW - 10) / cols;
    const rows = Math.ceil(rest.length / cols);
    const cellH = Math.min(110, (H - 2 * m) / rows);
    rest.forEach((c, i) => {
      const cx = W - sideW + (i % cols) * cellW;
      const cy = m + Math.floor(i / cols) * cellH;
      const ce = g.edges.filter((e) => c.includes(e.a));
      frLayout(c, ce, cellW - 34, Math.max(12, cellH - 34), null).forEach((p, k) => pos.set(k, { x: cx + 17 + p.x, y: cy + 22 + p.y }));
    });
    lt.sideX = W - sideW - 8;
  } else lt.sideX = null;
  g.nodes.forEach((n) => { const p = pos.get(n.key); n.x = p.x; n.y = p.y; lt.pos.set(n.key, { x: n.x, y: n.y }); });
  g.mainSet = new Set(main);
}

function renderNetworkPane() {
  const g = buildGraph();
  lt.graph = g;
  const host = $('#lt-graph');
  const W = 1000, H = 680;
  if (!g.nodes.length) {
    host.innerHTML = '<div class="empty-state">No correspondence ties in this selection. Widen the period or lower the minimum.</div>';
    return;
  }
  layoutGraph(g, W, H);
  const deg = (n) => n.sent + n.recv;
  const maxDeg = Math.max(...g.nodes.map(deg));
  const r = (n) => 3 + Math.sqrt(deg(n) / maxDeg) * 16;
  const byKey = new Map(g.nodes.map((n) => [n.key, n]));
  const labelled = new Set([...g.nodes].sort((a, b) => deg(b) - deg(a)).slice(0, g.nodes.length < 45 ? 45 : 18).map((n) => n.key));
  const maxE = Math.max(...g.edges.map((e) => e.n));
  host.innerHTML = `
    <svg id="lt-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
      <g id="lt-world" transform="translate(${lt.view.x},${lt.view.y}) scale(${lt.view.k})">
        ${lt.sideX ? `<line x1="${lt.sideX}" y1="20" x2="${lt.sideX}" y2="${H - 20}" class="lt-divider"></line><text x="${lt.sideX + 12}" y="26" class="lt-side-cap">separate exchanges</text>` : ''}
        <g class="lt-edges">${g.edges.map((e) => {
          const a = byKey.get(e.a), b = byKey.get(e.b);
          return `<line data-e="${esc(e.key)}" x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke-width="${(0.7 + (e.n / maxE) * 6).toFixed(2)}"><title>${esc(a.name)} ↔ ${esc(b.name)}: ${e.n} letter${e.n === 1 ? '' : 's'}</title></line>`;
        }).join('')}</g>
        <g class="lt-nodes">${g.nodes.map((n) => `
          <g class="lt-node ${lt.curated.has(n.name) ? 'curated' : ''}" data-k="${esc(n.key)}" transform="translate(${n.x.toFixed(1)},${n.y.toFixed(1)})">
            <circle r="${r(n).toFixed(1)}"></circle>
            <text class="${labelled.has(n.key) ? '' : 'hide'}" y="${(-r(n) - 4).toFixed(1)}">${esc(n.name)}</text>
            <title>${esc(n.name)} — wrote ${n.sent}, received ${n.recv}; ${n.partners.size} correspondents</title>
          </g>`).join('')}</g>
      </g>
    </svg>`;
  wireGraph(g);
  applyGraphSelection();
  $('#lt-stats').textContent = `${g.nodes.length} people · ${g.edges.length} ties · ${g.edges.reduce((s, e) => s + e.n, 0)} letters shown`;
}

function wireGraph(g) {
  const svg = $('#lt-svg');
  const world = $('#lt-world');
  const toWorld = (ev) => {
    const pt = svg.createSVGPoint(); pt.x = ev.clientX; pt.y = ev.clientY;
    const p = pt.matrixTransform(svg.getScreenCTM().inverse());
    return { x: (p.x - lt.view.x) / lt.view.k, y: (p.y - lt.view.y) / lt.view.k, sx: p.x, sy: p.y };
  };
  const apply = () => world.setAttribute('transform', `translate(${lt.view.x},${lt.view.y}) scale(${lt.view.k})`);
  svg.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const p = toWorld(ev);
    const k2 = Math.max(0.4, Math.min(5, lt.view.k * (ev.deltaY < 0 ? 1.12 : 1 / 1.12)));
    lt.view.x = p.sx - p.x * k2; lt.view.y = p.sy - p.y * k2; lt.view.k = k2; apply();
  }, { passive: false });
  let drag = null;
  svg.addEventListener('mousedown', (ev) => {
    const nodeEl = ev.target.closest('.lt-node');
    const p = toWorld(ev);
    drag = nodeEl ? { type: 'node', key: nodeEl.dataset.k, el: nodeEl, moved: false } : { type: 'pan', sx: p.sx, sy: p.sy, vx: lt.view.x, vy: lt.view.y, moved: false };
  });
  window.onmousemove = (ev) => {
    if (!drag || !$('#lt-svg')) return;
    const p = toWorld(ev);
    drag.moved = true;
    if (drag.type === 'pan') { lt.view.x = drag.vx + (p.sx - drag.sx); lt.view.y = drag.vy + (p.sy - drag.sy); apply(); return; }
    const n = g.nodes.find((x) => x.key === drag.key);
    n.x = p.x; n.y = p.y; lt.pos.set(n.key, { x: n.x, y: n.y });
    drag.el.setAttribute('transform', `translate(${n.x},${n.y})`);
    $$(`#lt-svg line[data-e]`).forEach((ln) => {
      const [a, b] = ln.dataset.e.split('§');
      if (a === n.key) { ln.setAttribute('x1', n.x); ln.setAttribute('y1', n.y); }
      if (b === n.key) { ln.setAttribute('x2', n.x); ln.setAttribute('y2', n.y); }
    });
  };
  window.onmouseup = (ev) => {
    if (!drag) return;
    const d = drag; drag = null;
    if (d.moved) return;
    if (d.type === 'node') return ltFocus({ type: 'node', key: d.key });
    const line = ev.target.closest && ev.target.closest('line[data-e]');
    if (line) return ltFocus({ type: 'edge', key: line.dataset.e });
    if (lt.sel) ltFocus(null);
  };
  $$('#lt-svg .lt-node').forEach((el) => {
    el.addEventListener('mouseenter', () => highlightNode(el.dataset.k, true));
    el.addEventListener('mouseleave', () => applyGraphSelection());
  });
}

function highlightNode(key, hover = false) {
  const g = lt.graph;
  const nb = new Set([key]);
  g.edges.forEach((e) => { if (e.a === key) nb.add(e.b); if (e.b === key) nb.add(e.a); });
  $('#lt-svg')?.classList.add('focus');
  // label only the strongest ties so a hub's circle stays legible
  const w = new Map();
  g.edges.forEach((e) => { if (e.a === key) w.set(e.b, e.n); if (e.b === key) w.set(e.a, e.n); });
  const lab = new Set([key, ...[...w.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map((x) => x[0])]);
  $$('#lt-svg .lt-node').forEach((el) => {
    el.classList.toggle('near', nb.has(el.dataset.k));
    el.classList.toggle('lab', lab.has(el.dataset.k));
    el.classList.toggle('sel', el.dataset.k === key && !hover);
  });
  $$('#lt-svg line[data-e]').forEach((ln) => {
    const [a, b] = ln.dataset.e.split('§');
    ln.classList.toggle('near', a === key || b === key);
  });
}

function applyGraphSelection() {
  const svg = $('#lt-svg');
  if (!svg) return;
  svg.classList.remove('focus');
  $$('#lt-svg .near, #lt-svg .sel, #lt-svg .lab').forEach((el) => el.classList.remove('near', 'sel', 'lab'));
  if (!lt.sel) return;
  if (lt.sel.type === 'node') return lt.graph?.nodes.some((n) => n.key === lt.sel.key) ? highlightNode(lt.sel.key) : undefined;
  let pair = lt.sel.key;
  if (lt.sel.type === 'letter') {
    const l = lt.letters.find((x) => x._k === lt.sel.key);
    if (!l || !l.sender_key || !l.recipient_key) return;
    pair = [l.sender_key, l.recipient_key].sort().join('§');
  }
  const [a, b] = pair.split('§');
  if (!lt.graph?.edges.some((e) => e.key === pair)) return;
  svg.classList.add('focus');
  $$('#lt-svg .lt-node').forEach((el) => { const on = el.dataset.k === a || el.dataset.k === b; el.classList.toggle('near', on); el.classList.toggle('lab', on); });
  $$('#lt-svg line[data-e]').forEach((ln) => ln.classList.toggle('near', ln.dataset.e === pair));
}


/* ---------- side panel: overview, person, pair, single letter ---------- */
function ltLetterLine(l, focusKey) {
  const out = focusKey && l.sender_key === focusKey;
  const who = focusKey
    ? `<span class="dir ${out ? 'out' : 'in'}">${out ? 'to' : 'from'}</span> ${esc((out ? l.recipient_name : l.sender_name) || 'unidentified')}`
    : `${esc(l.sender_name || '?')} → ${esc(l.recipient_name || '?')}`;
  return `<li data-l="${esc(l._k)}" class="${lt.sel?.type === 'letter' && lt.sel.key === l._k ? 'on' : ''}">
    <span class="ll-date">${esc(l.date_str || (l.year ? String(l.year) : 'n.d.'))}</span>
    <span class="ll-who">${who}</span>
    <span class="ll-type">${l.doc_type === 'letter' ? '' : esc(l.doc_type)} <span class="callno">${esc(l.doc_id)}</span> p. ${l.start_page}</span>
  </li>`;
}
function ltYearBars(list, height = 46) {
  const ys = list.map((l) => l.year).filter(Boolean);
  if (!ys.length) return '';
  const y0 = Math.min(...ys), y1 = Math.max(...ys), N = y1 - y0 + 1, W = 340, bw = W / N;
  const m = new Map(); ys.forEach((y) => m.set(y, (m.get(y) || 0) + 1));
  const mx = Math.max(...m.values());
  let s = '';
  m.forEach((v, y) => { const h = Math.max(2, (v / mx) * (height - 14)); s += `<rect data-y="${y}" x="${((y - y0) * bw + 0.5).toFixed(1)}" y="${(height - 14 - h).toFixed(1)}" width="${Math.max(1.5, bw - 1).toFixed(1)}" height="${h.toFixed(1)}"><title>${y}: ${v}</title></rect>`; });
  return `<svg class="mini-bars" viewBox="0 0 ${W} ${height}" preserveAspectRatio="none">${s}<text x="0" y="${height - 2}">${y0}</text><text x="${W}" y="${height - 2}" text-anchor="end">${y1}</text></svg>`;
}
function ltWireLetterList(box) {
  box.querySelectorAll('li[data-l]').forEach((li) => li.addEventListener('click', () => ltFocus({ type: 'letter', key: li.dataset.l })));
  box.querySelectorAll('.mini-bars rect[data-y]').forEach((r) => r.addEventListener('click', () => ltSetYears(+r.dataset.y, +r.dataset.y)));
}

async function renderLetterPanel() {
  const box = $('#lt-panel');
  const scope = lettersInScope();
  lt.people = ltPeople(lt.letters);
  const sel = lt.sel;

  if (!sel) {
    const people = ltPeople(scope);
    const top = [...people.values()].sort((a, b) => b.total - a.total).slice(0, 12);
    const brokers = [...people.values()].sort((a, b) => b.partners.size - a.partners.size).slice(0, 8);
    const pairs = new Map();
    scope.forEach((l) => { if (l.sender_key && l.recipient_key) { const k = [l.sender_key, l.recipient_key].sort().join('§'); pairs.set(k, (pairs.get(k) || 0) + 1); } });
    const topPairs = [...pairs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const byType = LT_TYPES.map((t) => [t, scope.filter((l) => l.doc_type === t).length]);
    box.innerHTML = `
      <div class="panel-h">In this selection</div>
      <div class="cr-kpis">${byType.map(([t, n]) => `<div><b>${n.toLocaleString()}</b><span>${t === 'memorandum' ? 'memos' : t + 's'}</span></div>`).join('')}<div><b>${people.size.toLocaleString()}</b><span>people</span></div></div>
      ${ltYearBars(scope)}
      <div class="panel-h" style="margin-top:14px;">Most active correspondents</div>
      <table class="mini"><thead><tr><th></th><th>letters</th><th>corresp.</th></tr></thead><tbody>
        ${top.map((n) => `<tr><td><button class="btn-link pk" data-k="${esc(n.key)}">${esc(n.name)}</button>${lt.curated.has(n.name) ? ' <span class="idx-mark" title="In your index">◆</span>' : ''}</td><td>${n.total}</td><td>${n.partners.size}</td></tr>`).join('')}
      </tbody></table>
      <div class="panel-h" style="margin-top:14px;">Busiest exchanges</div>
      <table class="mini"><tbody>
        ${topPairs.map(([k, n]) => { const [a, b] = k.split('§'); return `<tr><td><button class="btn-link pe" data-e="${esc(k)}">${esc(ltName(a))} ⇄ ${esc(ltName(b))}</button></td><td>${n}</td></tr>`; }).join('')}
      </tbody></table>
      <div class="panel-h" style="margin-top:14px;">Widest circles</div>
      <div class="panel-note">People writing with the most different correspondents, the likely brokers between groups.</div>
      <div class="broker-row">${brokers.map((n) => `<button class="chip pk" data-k="${esc(n.key)}">${esc(n.name)} <span class="mono" style="opacity:.6">${n.partners.size}</span></button>`).join(' ')}</div>`;
  } else if (sel.type === 'node') {
    const people = ltPeople(scope);
    const n = people.get(sel.key) || lt.people.get(sel.key);
    if (!n) { lt.sel = null; return renderLetterPanel(); }
    const mine = ltFocusFilter(scope).sort((a, b) => a._s - b._s);
    const partners = new Map();
    mine.forEach((l) => {
      const out = l.sender_key === n.key;
      const ok = out ? l.recipient_key : l.sender_key;
      if (!ok) return;
      const p = partners.get(ok) || { key: ok, name: out ? l.recipient_name : l.sender_name, to: 0, from: 0 };
      out ? p.to++ : p.from++;
      partners.set(ok, p);
    });
    const plist = [...partners.values()].sort((a, b) => (b.to + b.from) - (a.to + a.from));
    const mx = Math.max(1, ...plist.map((p) => Math.max(p.to, p.from)));
    const ys = mine.map((l) => l.year).filter(Boolean);
    box.innerHTML = `
      <div class="person-name">${esc(n.name)}${lt.curated.has(n.name) ? ' <span class="idx-mark" title="In your index">◆</span>' : ''}</div>
      <div class="person-meta">wrote ${n.sent} · received ${n.recv} · ${partners.size} correspondents${ys.length ? ` · ${Math.min(...ys)}–${Math.max(...ys)}` : ''}</div>
      <div class="btn-row"><button class="btn btn-ghost btn-xs" data-go="letters">Their letters</button><button class="btn btn-ghost btn-xs" data-go="network">In the network</button><button class="btn btn-ghost btn-xs" data-go="timeline">Year by year</button></div>
      ${ltYearBars(mine)}
      <div class="panel-h" style="margin-top:12px;">Correspondents <span class="muted">(click for the exchange)</span></div>
      <table class="mini io"><thead><tr><th></th><th title="letters ${esc(n.name)} wrote to them">wrote to</th><th title="letters received from them">received from</th></tr></thead><tbody>
        ${plist.slice(0, 40).map((p) => `<tr><td><button class="btn-link pe" data-e="${esc([p.key, n.key].sort().join('§'))}">${esc(p.name)}</button></td>
          <td><span class="io-bar out" style="width:${(p.to / mx) * 60}px"></span>${p.to || ''}</td>
          <td><span class="io-bar in" style="width:${(p.from / mx) * 60}px"></span>${p.from || ''}</td></tr>`).join('')}
      </tbody></table>
      <div class="panel-h" style="margin-top:14px;">Letters, in date order (${mine.length})</div>
      <ol class="letter-list">${mine.slice(0, 300).map((l) => ltLetterLine(l, n.key)).join('')}</ol>`;
  } else if (sel.type === 'edge') {
    const [a, b] = sel.key.split('§');
    const list = ltFocusFilter(scope).sort((x, y) => x._s - y._s);
    box.innerHTML = `
      <div class="person-name"><button class="btn-link pk big" data-k="${esc(a)}">${esc(ltName(a))}</button> <span class="muted">and</span> <button class="btn-link pk big" data-k="${esc(b)}">${esc(ltName(b))}</button></div>
      <div class="person-meta">${list.filter((l) => l.sender_key === a).length} from ${esc(ltName(a))} · ${list.filter((l) => l.sender_key === b).length} from ${esc(ltName(b))}</div>
      ${ltYearBars(list)}
      <div class="panel-h" style="margin-top:12px;">The exchange, in date order</div>
      <ol class="letter-list thread">${list.map((l) => `<li data-l="${esc(l._k)}" class="${l.sender_key === a ? 'side-a' : 'side-b'}">
        <span class="ll-date">${esc(l.date_str || (l.year ? String(l.year) : 'n.d.'))}</span>
        <span class="ll-who">${esc(l.sender_name || '?')} → ${esc(l.recipient_name || '?')}</span>
        <span class="ll-type">${l.doc_type === 'letter' ? '' : esc(l.doc_type)} <span class="callno">${esc(l.doc_id)}</span> p. ${l.start_page}</span></li>`).join('')}</ol>`;
  } else {
    const l = lt.letters.find((x) => x._k === sel.key);
    if (!l) { lt.sel = null; return renderLetterPanel(); }
    const thread = l.sender_key && l.recipient_key ? ltFocusFilter(lt.letters, sel).sort((x, y) => x._s - y._s) : [];
    const i = thread.findIndex((x) => x._k === l._k);
    const prev = i > 0 ? thread[i - 1] : null, next = i >= 0 && i < thread.length - 1 ? thread[i + 1] : null;
    const sameFile = lt.letters.filter((x) => x.doc_id === l.doc_id && x._k !== l._k).sort((x, y) => Math.abs(x.start_page - l.start_page) - Math.abs(y.start_page - l.start_page)).slice(0, 6).sort((x, y) => x.start_page - y.start_page);
    const person = (k, name) => k ? `<button class="btn-link pk" data-k="${esc(k)}">${esc(name)}</button>` : `<span class="muted">${esc(name || 'unidentified')}</span>`;
    const img = authImgUrl(`/api/documents/${encodeURIComponent(l.doc_id)}/pages/${l.start_page}/image?dpi=60`);
    box.innerHTML = `
      <div class="ld-type">${esc(l.doc_type === 'memorandum' ? 'Memorandum' : l.doc_type === 'telegram' ? 'Telegram' : 'Letter')} · ${esc(l.date_str || (l.year ? String(l.year) : 'undated'))}</div>
      <div class="ld-parties"><span class="ld-lab">From</span> ${person(l.sender_key, l.sender_name)}<br><span class="ld-lab">To</span> ${person(l.recipient_key, l.recipient_name)}</div>
      ${l.title ? `<div class="ld-title">${esc(l.title)}</div>` : ''}
      <div class="ld-where"><span class="callno">${esc(l.doc_id)}</span> ${esc(shortName(l.file_name))} · p. ${l.start_page} · ${esc(l.archival_collection || '')}</div>
      <div class="btn-row"><button class="btn btn-primary btn-xs" id="ld-open">Open in Reader</button>${l.sender_key && l.recipient_key ? `<button class="btn btn-ghost btn-xs pe" data-e="${esc([l.sender_key, l.recipient_key].sort().join('§'))}">Whole exchange (${thread.length})</button>` : ''}</div>
      ${thread.length > 1 ? `<div class="ld-nav">
        <button class="btn btn-ghost btn-xs" ${prev ? `data-l="${esc(prev._k)}"` : 'disabled'}>‹ earlier${prev ? `: ${esc(prev.date_str || prev.year || '')}` : ''}</button>
        <span class="muted">${i + 1} of ${thread.length} in this exchange</span>
        <button class="btn btn-ghost btn-xs" ${next ? `data-l="${esc(next._k)}"` : 'disabled'}>later${next ? `: ${esc(next.date_str || next.year || '')}` : ''} ›</button></div>` : ''}
      <div class="ld-scan"><img src="${img}" alt="First page of the letter" loading="lazy" /><div class="ld-text" id="ld-text"><span class="muted">Loading transcription…</span></div></div>
      ${sameFile.length ? `<div class="panel-h" style="margin-top:14px;">Nearby in the same file</div><ol class="letter-list">${sameFile.map((x) => ltLetterLine(x, null)).join('')}</ol>` : ''}`;
    $('#ld-open').addEventListener('click', () => openReader(l.doc_id, l.start_page));
    box.querySelector('.ld-scan img').addEventListener('click', () => openReader(l.doc_id, l.start_page));
    box.querySelectorAll('.ld-nav button[data-l]').forEach((bt) => bt.addEventListener('click', () => ltFocus({ type: 'letter', key: bt.dataset.l }, { noTrail: true })));
    api(`/api/documents/${encodeURIComponent(l.doc_id)}/pages/${l.start_page}`).then((d) => {
      const el = $('#ld-text');
      if (!el || lt.sel?.key !== l._k) return;
      const t = String(d.page?.ocr_text || '').trim();
      el.textContent = t ? (t.length > 2400 ? `${t.slice(0, 2400)}…` : t) : 'No transcription for this page.';
    }).catch(() => { const el = $('#ld-text'); if (el) el.textContent = 'Transcription not available.'; });
  }
  box.querySelectorAll('.pk').forEach((b) => b.addEventListener('click', () => ltFocus({ type: 'node', key: b.dataset.k })));
  box.querySelectorAll('.pe').forEach((b) => b.addEventListener('click', () => ltFocus({ type: 'edge', key: b.dataset.e })));
  box.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => ltSetMode(b.dataset.go)));
  ltWireLetterList(box);
  box.scrollTop = 0;
}

/* ---------- render everything ---------- */
function renderLetters() {
  if (!lt.loaded) return;
  renderCrumbs();
  renderTimelineStrip();
  if (lt.mode === 'letters') renderLettersPane();
  else if (lt.mode === 'people') renderPeoplePane();
  else if (lt.mode === 'network') renderNetworkPane();
  else renderTimelinePane();
  renderLetterPanel();
}

function exportLettersCsv() {
  const scope = ltSortList(ltFocusFilter(lettersInScope()));
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['key', 'doc_id', 'page', 'type', 'date', 'year', 'sender', 'recipient', 'read_from', 'file', 'record_group'].map(q).join(',')];
  scope.forEach((l) => lines.push([l._k, l.doc_id, l.start_page, l.doc_type, l.date_str, l.year, l.sender_name, l.recipient_name, l.method, l.file_name, l.archival_collection].map(q).join(',')));
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `correspondence_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function wireLetterControls() {
  $$('#lt-mode button').forEach((b) => b.addEventListener('click', () => { lt.limit = 200; ltSetMode(b.dataset.m); }));
  $$('#lt-types button').forEach((b) => b.addEventListener('click', () => {
    const t = b.dataset.t;
    if (lt.types.has(t) && lt.types.size > 1) lt.types.delete(t); else lt.types.add(t);
    $$('#lt-types button').forEach((x) => x.classList.toggle('active', lt.types.has(x.dataset.t)));
    renderLetters();
  }));
  let qt;
  $('#lt-q').addEventListener('input', () => { clearTimeout(qt); qt = setTimeout(() => { lt.q = $('#lt-q').value; lt.limit = 200; renderLetters(); }, 200); });
  $('#lt-collection').addEventListener('change', () => renderLetters());
  $('#lt-range-clear').addEventListener('click', () => ltSetYears(null, null));
  $('#lt-min').addEventListener('change', () => { lt.minTies = Number($('#lt-min').value); renderLetters(); });
  $('#lt-find').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#lt-find').dispatchEvent(new Event('change')); });
  $('#lt-find').addEventListener('change', () => {
    const v = $('#lt-find').value.trim().toLowerCase();
    if (!v) return;
    const all = [...ltPeople(lt.letters).values()];
    const last = v.split(/\s+/).pop();
    all.sort((a, b) => b.total - a.total);
    const n = all.find((x) => x.name.toLowerCase() === v) || all.find((x) => x.name.toLowerCase().includes(v))
      || all.find((x) => x.key.toLowerCase() === last && x.name.toLowerCase().split(/\s+/)[0] === v.split(/\s+/)[0]);
    if (!n) return toast('No correspondent of that name');
    $('#lt-find').value = '';
    ltFocus({ type: 'node', key: n.key });
  });
  $('#lt-rebuild').addEventListener('click', () => loadLettersView(true));
  $('#lt-csv').addEventListener('click', exportLettersCsv);
  $('#lt-reset').addEventListener('click', () => { lt.view = { k: 1, x: 0, y: 0 }; lt.pos.clear(); renderLetters(); });
  window.addEventListener('keydown', (e) => {
    if (!$('#view-letters')?.classList.contains('active')) return;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (e.key === 'Escape' || e.key === 'Backspace') { e.preventDefault(); ltBack(); }
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && lt.sel?.type === 'letter') {
      const btn = $$('.ld-nav button')[e.key === 'ArrowLeft' ? 0 : 1];
      if (btn && !btn.disabled) btn.click();
    }
  });
}

async function runPairwise() {
  const customA = ($('#pair-a-custom')?.value || '').trim();
  const customB = ($('#pair-b-custom')?.value || '').trim();
  const specA = customA ? `q:${customA}` : `e:${$('#pair-a').value}`;
  const specB = customB ? `q:${customB}` : `e:${$('#pair-b').value}`;
  if (!specA || !specB || specA === specB) return toast('Pick two different entities or custom terms');

  const params = new URLSearchParams({ spec_a: specA, spec_b: specB });
  const data = await api(`/api/analytics/pairwise?${params.toString()}`);
  if (!data.shared_docs.length) {
    $('#pairwise-results').innerHTML = `<div class="empty-state">No shared archival documents found between <strong>${esc(data.entity_a.canonical_name)}</strong> (${data.entity_a.doc_count} docs) and <strong>${esc(data.entity_b.canonical_name)}</strong> (${data.entity_b.doc_count} docs).</div>`;
    return;
  }
  $('#pairwise-results').innerHTML = `
    <div class="muted" style="font-size:12px;margin-bottom:8px;">
      <strong>${data.shared_count}</strong> shared PDFs between <strong>${esc(data.entity_a.canonical_name)}</strong> (${data.entity_a.doc_count} docs) and <strong>${esc(data.entity_b.canonical_name)}</strong> (${data.entity_b.doc_count} docs)
    </div>
    <table class="data-table">
      <thead>
        <tr>
          <th>Document</th>
          <th>${esc(data.entity_a.canonical_name)}</th>
          <th>${esc(data.entity_b.canonical_name)}</th>
        </tr>
      </thead>
      <tbody>
        ${data.shared_docs.map((d) => `
          <tr>
            <td>
              <span class="badge badge-accent mono">${esc(d.doc_id)}</span>
              <strong>${esc(d.file_name)}</strong>
              <div class="doc-sub">${esc(d.date_range || '—')}</div>
            </td>
            <td>
              <button class="jump-btn pair-jump" data-doc="${esc(d.doc_id)}" data-page="${d.page_a}">${d.hits_a}p · first p.${d.page_a} &rsaquo;</button>
            </td>
            <td>
              <button class="jump-btn pair-jump" data-doc="${esc(d.doc_id)}" data-page="${d.page_b}">${d.hits_b}p · first p.${d.page_b} &rsaquo;</button>
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  $$('.pair-jump').forEach((b) => b.addEventListener('click', () => openReader(b.dataset.doc, Number(b.dataset.page))));
}

/* ---------- MODALS ---------- */
function openModal(title, html, onMount) {
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = html;
  $('#modal-backdrop').classList.remove('hidden');
  if (onMount) onMount();
}
function closeModal() {
  $('#modal-backdrop').classList.add('hidden');
}

async function explainPassageModal(quote, docTitle, collection, pageNum) {
  openModal(`✦ Gemini Analysis — ${docTitle} (p. ${pageNum})`, `
    <div class="hit-snippet" style="margin-bottom:12px;">${esc(quote.slice(0, 500))}${quote.length > 500 ? '…' : ''}</div>
    <div id="explain-out" class="muted">Analyzing archival passage with Gemini 2.5 Flash…</div>
  `);
  try {
    const res = await api('/api/explain', {
      method: 'POST',
      body: JSON.stringify({ quote, doc_title: docTitle, collection, page_num: pageNum }),
    });
    $('#explain-out').innerHTML = `<div style="white-space:pre-wrap;color:var(--text);line-height:1.65;font-style:normal;">${esc(res.explanation)}</div>`;
  } catch (err) {
    $('#explain-out').innerHTML = `<div style="color:var(--bad);">Error: ${esc(err.message)}</div>`;
  }
}

function showAuthGate(errMsg = '') {
  $('#auth-gate')?.classList.remove('hidden');
  if (errMsg) {
    const el = $('#auth-login-error');
    if (el) { el.textContent = errMsg; el.classList.remove('hidden'); }
  }
}

function hideAuthGate(user, webReadonly) {
  $('#auth-gate')?.classList.add('hidden');
  document.body.classList.toggle('is-reader', Boolean(webReadonly));
  if (user) {
    $('#auth-user-bar')?.classList.remove('hidden');
    $('#auth-user-name').textContent = `${user.name || user.email}${user.role === 'admin' ? ' (admin)' : ''}`;
  } else {
    $('#auth-user-bar')?.classList.add('hidden');
  }
}

function wireAuthGate() {
  $$('[data-auth-tab]').forEach((tab) => tab.addEventListener('click', () => {
    const mode = tab.dataset.authTab;
    $$('[data-auth-tab]').forEach((t) => t.classList.toggle('active', t === tab));
    $('#auth-login-form').classList.toggle('hidden', mode !== 'login');
    $('#auth-register-form').classList.toggle('hidden', mode !== 'register');
    $('#auth-login-error').classList.add('hidden');
    $('#auth-reg-error').classList.add('hidden');
  }));

  $('#auth-login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#auth-login-error');
    const btn = $('#auth-login-btn');
    errEl.classList.add('hidden');
    btn.disabled = true;
    try {
      const res = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: $('#auth-login-email').value.trim(),
          password: $('#auth-login-password').value,
        }),
      });
      if (!res.token) throw new Error('The server did not return a sign-in token. Please try again.');
      setAuthToken(res.token);
      const st = await api('/api/auth/status');
      if (!st.authenticated) {
        throw new Error(getAuthToken()
          ? 'Signed in, but the server did not accept the new session. Please wait a minute and try again.'
          : 'Your browser blocked storing the sign-in. Allow site data for osmandemirbag.com and try again.');
      }
      hideAuthGate(st.user || res.user, st.web_readonly);
      bootData();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });

  $('#auth-register-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#auth-reg-error');
    const btn = $('#auth-reg-btn');
    errEl.classList.add('hidden');
    btn.disabled = true;
    try {
      const res = await api('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          name: $('#auth-reg-name').value.trim(),
          email: $('#auth-reg-email').value.trim(),
          password: $('#auth-reg-pass').value,
          password_repeat: $('#auth-reg-pass2').value,
          project_code: $('#auth-reg-code').value.trim(),
        }),
      });
      if (!res.token) throw new Error('The server did not return a sign-in token. Please try again.');
      setAuthToken(res.token);
      const st = await api('/api/auth/status');
      if (!st.authenticated) {
        throw new Error(getAuthToken()
          ? 'Signed in, but the server did not accept the new session. Please wait a minute and try again.'
          : 'Your browser blocked storing the sign-in. Allow site data for osmandemirbag.com and try again.');
      }
      hideAuthGate(st.user || res.user, st.web_readonly);
      bootData();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });

  $('#btn-logout')?.addEventListener('click', async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
    clearAuthToken();
    location.reload();
  });
}

let _dataBooted = false;
function bootData() {
  if (_dataBooted) return;
  _dataBooted = true;
  api('/api/health').then((h) => { state.dataVersion = h.data_version?.version || ''; }).catch(() => {});
  loadStats().catch((err) => toast(`Could not load stats: ${err.message}`));
  loadSavedSearches().catch(() => {});
}

/* ---------- WIRE EVENTS ---------- */
function init() {
  wireAuthGate();
  $$('.nav-tab').forEach((t) => t.addEventListener('click', () => switchView(t.dataset.view)));
  $('#brand-home').addEventListener('click', () => switchView('search'));

  $('#search-form').addEventListener('submit', (e) => { e.preventDefault(); runSearch(true); });
  ['#filter-collection', '#filter-category', '#filter-orientation', '#filter-page-type'].forEach((id) => {
    $(id).addEventListener('change', () => { if ($('#search-input').value.trim()) runSearch(true); });
  });
  $('#btn-clear-filters').addEventListener('click', () => {
    ['#filter-collection', '#filter-category', '#filter-orientation', '#filter-page-type'].forEach((id) => $(id).value = '');
    if ($('#search-input').value.trim()) runSearch(true);
  });
  $$('#quick-probes .chip').forEach((c) => c.addEventListener('click', () => {
    $('#search-input').value = c.dataset.q;
    runSearch(true);
  }));
  $('#btn-prev-page').addEventListener('click', () => {
    state.searchOffset = Math.max(0, state.searchOffset - state.searchLimit);
    runSearch(false);
  });
  $('#btn-next-page').addEventListener('click', () => {
    state.searchOffset += state.searchLimit;
    runSearch(false);
  });
  $('#btn-save-search').addEventListener('click', async () => {
    const q = $('#search-input').value.trim();
    if (!q) return toast('Enter a search query first');
    await api('/api/saved-searches', { method: 'POST', body: JSON.stringify({ name: q, query: q }) });
    loadSavedSearches();
    toast('Saved search');
  });

  // Corpus filters
  let corpusTimer;
  $('#corpus-filter-q').addEventListener('input', () => {
    clearTimeout(corpusTimer);
    corpusTimer = setTimeout(loadCorpus, 180);
  });
  $('#corpus-filter-read').addEventListener('change', loadCorpus);
  $('#corpus-sort').addEventListener('change', loadCorpus);

  // Reader controls
  $('#reader-prev').addEventListener('click', () => loadReaderPage(state.currentPageNum - 1));
  $('#reader-next').addEventListener('click', () => loadReaderPage(state.currentPageNum + 1));
  $('#reader-page-input').addEventListener('change', () => loadReaderPage(Number($('#reader-page-input').value)));
  $('#reader-dpi').addEventListener('change', () => {
    state.currentDpi = Number($('#reader-dpi').value);
    loadReaderPage(state.currentPageNum);
  });
  $('#btn-split-subdoc').addEventListener('click', () => {
    if (!state.currentDoc) return toast('Open a PDF first');
    openSubdocModal(null);
  });
  $$('.rail-tab').forEach((t) => t.addEventListener('click', () => {
    $$('.rail-tab').forEach((x) => x.classList.toggle('active', x === t));
    const showItems = t.dataset.rail === 'items';
    $('#rail-items-list').classList.toggle('hidden', !showItems);
    $('#rail-pages-list').classList.toggle('hidden', showItems);
  }));
  $('#reader-read-status').addEventListener('change', async () => {
    if (!state.currentDoc) return;
    await api(`/api/documents/${encodeURIComponent(state.currentDoc.doc_id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ read_status: $('#reader-read-status').value }),
    });
    loadStats();
    toast('Reading status updated');
  });
  $('#btn-save-ocr').addEventListener('click', async () => {
    if (!state.currentDoc) return;
    await api(`/api/documents/${encodeURIComponent(state.currentDoc.doc_id)}/pages/${state.currentPageNum}`, {
      method: 'PATCH',
      body: JSON.stringify({ ocr_text: $('#reader-ocr-text').value }),
    });
    toast(`Saved corrected OCR for ${state.currentDoc.doc_id} p.${state.currentPageNum}`);
  });

  async function runPageReocr(btnEl, engine = 'gemini') {
    if (!state.currentDoc) return;
    const isDeepSeek = engine === 'deepseek';
    const label = isDeepSeek ? 'DeepSeek Flash' : 'Gemini Vision';
    const orig = btnEl.textContent;
    btnEl.disabled = true;
    btnEl.textContent = `Running ${label} OCR…`;
    try {
      const data = await api(
        `/api/documents/${encodeURIComponent(state.currentDoc.doc_id)}/pages/${state.currentPageNum}/reocr`,
        { method: 'POST', body: JSON.stringify({ engine }) },
      );
      const pg = data.page;
      $('#reader-ocr-text').value = pg.ocr_text || '';
      renderReaderTables();
      $('#reader-meta-strip').innerHTML = `
        ${pageTypeBadge(pg.page_type)}
        ${qualityBadge(pg.ocr_quality)}
        <span class="badge mono">Tier: ${esc(pg.ocr_tier)}</span>
        <span class="badge mono">${pg.word_count} words</span>
      `;
      $('#reader-unpaginated-banner').classList.add('hidden');
      toast(`Transcribed p.${state.currentPageNum} via ${label} (OCR ${Math.round(pg.ocr_quality * 100)}%)`);
      loadStats();
    } catch (err) {
      toast(`${label} OCR error: ${err.message}`);
    } finally {
      btnEl.disabled = false;
      btnEl.textContent = orig;
    }
  }
  $('#btn-reocr-gemini').addEventListener('click', () => runPageReocr($('#btn-reocr-gemini'), 'gemini'));
  $('#btn-reocr-deepseek').addEventListener('click', () => runPageReocr($('#btn-reocr-deepseek'), 'deepseek'));
  $('#btn-explain-page').addEventListener('click', () => {
    if (!state.currentDoc) return;
    const editor = $('#reader-ocr-text');
    const selected = editor.value.substring(editor.selectionStart, editor.selectionEnd).trim() || editor.value.slice(0, 1800).trim();
    if (!selected) return toast('No text on this page yet — run Re-OCR first');
    explainPassageModal(selected, state.currentDoc.file_name, state.currentDoc.archival_collection, state.currentPageNum);
  });

  // Verification / Referee controls
  ['#ref-filter-entity', '#ref-filter-status', '#ref-filter-depth', '#ref-filter-location'].forEach((id) => {
    $(id).addEventListener('change', loadVerificationCitations);
  });
  $('#btn-run-referee').addEventListener('click', async () => {
    const btn = $('#btn-run-referee');
    btn.disabled = true;
    btn.textContent = 'Running Extraction & Referee…';
    try {
      const res = await api('/api/extract/run', { method: 'POST' });
      toast(`Extracted ${res.extraction.citations_extracted} events · Verified ${res.referee.citations_verified}, Flagged ${res.referee.citations_flagged}`);
      await loadEntities();
      await loadVerificationCitations();
    } catch (err) {
      toast(`Referee error: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Run Extraction & Referee';
    }
  });
  $('#btn-run-pairwise').addEventListener('click', runPairwise);

  // Coverage controls
  $('#cov-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('#cov-input').value;
    $('#cov-input').value = '';
    addCoverageTerm(v);
  });
  $$('#cov-view button').forEach((b) => b.addEventListener('click', () => {
    $$('#cov-view button').forEach((x) => x.classList.toggle('active', x === b));
    cv.view = b.dataset.v;
    cv.sel = null;
    renderCoverage();
  }));
  $('#cov-collection').addEventListener('change', () => { cv.sel = null; runCoverage(); });
  $('#btn-matrix-csv').addEventListener('click', exportMatrixCsv);

  // Tables & Maps controls
  $$('#vz-kind button').forEach((b) => b.addEventListener('click', () => {
    $$('#vz-kind button').forEach((x) => x.classList.toggle('active', x === b));
    vz.kind = b.dataset.k; vz.sel = null;
    $('#vz-structured-wrap').classList.toggle('hidden', vz.kind !== 'table');
    $('#vz-detail').innerHTML = '<div class="reading-empty">Choose a table, map or figure.</div>';
    loadVisualsView();
  }));
  $('#vz-q').addEventListener('input', () => { clearTimeout(vz.timer); vz.timer = setTimeout(() => loadVisualsView(), 300); });
  ['#vz-collection', '#vz-structured'].forEach((id) => $(id).addEventListener('change', () => loadVisualsView()));
  $$('#reader-view-seg button').forEach((b) => b.addEventListener('click', () => { readerView = b.dataset.v; renderReaderTables(); }));
  $('#reader-ocr-text').addEventListener('input', () => { if (readerView === 'table') renderReaderTables(); });

  // Correspondence controls
  wireLetterControls();
  $('#btn-pin-evidence').addEventListener('click', () => {
    if (!state.currentDoc) return;
    const editor = $('#reader-ocr-text');
    const selected = editor.value.substring(editor.selectionStart, editor.selectionEnd).trim() || editor.value.slice(0, 320).trim();
    openModal('Pin Verbatim Evidence', `
      <form id="pin-form" class="modal-form">
        <label class="field-label">Actor / Institution <input type="text" id="pin-actor" placeholder="e.g. Norman Borlaug / TMO" /></label>
        <label class="field-label">Theme Cluster <input type="text" id="pin-theme" placeholder="e.g. Price Supports & TMO" /></label>
        <label class="field-label">Direction
          <select id="pin-dir">
            <option value="Supporting">Supporting</option>
            <option value="Contradicting">Contradicting</option>
            <option value="Contextual">Contextual</option>
          </select>
        </label>
        <label class="field-label">Verbatim Quote / Finding <textarea id="pin-quote" rows="5">${esc(selected)}</textarea></label>
        <button type="submit" class="btn btn-primary">Save to Evidence Ledger</button>
      </form>
    `, () => {
      $('#pin-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        await api('/api/evidence', {
          method: 'POST',
          body: JSON.stringify({
            doc_id: state.currentDoc.doc_id,
            source_file: state.currentDoc.file_name,
            archival_location: `${state.currentDoc.archival_collection}, PDF p. ${state.currentPageNum}`,
            page_num: state.currentPageNum,
            date_str: state.currentDoc.date_range || '',
            actor_or_institution: $('#pin-actor').value.trim(),
            theme_cluster: $('#pin-theme').value.trim(),
            evidence_direction: $('#pin-dir').value,
            quote_or_finding: $('#pin-quote').value.trim(),
          }),
        });
        closeModal();
        toast('Pinned evidence to ledger');
      });
    });
  });

  $('#btn-new-hypothesis').addEventListener('click', () => {
    openModal('New Hypothesis / Revision', `
      <form id="hyp-form" class="modal-form">
        <label class="field-label">Hypothesis / Claim <textarea id="hyp-claim" rows="3" required></textarea></label>
        <label class="field-label">Archival Evidence / Counter-Evidence <textarea id="hyp-ev" rows="3"></textarea></label>
        <label class="field-label">Primary Citations <input type="text" id="hyp-cit" placeholder="e.g. RAC-020 p. 110; RAC-031 p. 36" /></label>
        <label class="field-label">Status
          <select id="hyp-status">
            <option value="active">Active</option>
            <option value="supported">Supported</option>
            <option value="challenged">Challenged</option>
            <option value="revised">Revised</option>
            <option value="rejected">Rejected</option>
          </select>
        </label>
        <button type="submit" class="btn btn-primary">Save Hypothesis</button>
      </form>
    `, () => {
      $('#hyp-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        await api('/api/hypotheses', {
          method: 'POST',
          body: JSON.stringify({
            initial_claim: $('#hyp-claim').value.trim(),
            contradictory_evidence: $('#hyp-ev').value.trim(),
            primary_citations: $('#hyp-cit').value.trim(),
            status: $('#hyp-status').value,
          }),
        });
        closeModal();
        loadBrief();
        toast('Hypothesis added');
      });
    });
  });

  $('#modal-close').addEventListener('click', closeModal);
  $('#modal-backdrop').addEventListener('click', (e) => { if (e.target.id === 'modal-backdrop') closeModal(); });

  // Keyboard page navigation in Reader
  window.addEventListener('keydown', (e) => {
    if (!$('#view-reader').classList.contains('active')) return;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (e.key === 'ArrowLeft') loadReaderPage(state.currentPageNum - 1);
    if (e.key === 'ArrowRight') loadReaderPage(state.currentPageNum + 1);
  });

  api('/api/auth/status')
    .then((st) => {
      if (st.auth_required && !st.authenticated) {
        showAuthGate();
        return;
      }
      hideAuthGate(st.user, st.web_readonly);
      bootData();
      // Optional URL query deep-linking (?view=search&q=Borlaug | ?view=reader&doc=ARCH-001&page=1 | ?view=matrix etc.)
      const qp = new URLSearchParams(window.location.search);
      const v = qp.get('view');
      if (v === 'reader' && qp.get('doc')) {
        openReader(qp.get('doc'), Number(qp.get('page') || 1));
      } else if (v === 'search' && qp.get('q')) {
        $('#search-input').value = qp.get('q');
        runSearch(true);
      } else if (v && ['corpus', 'verification', 'matrix', 'letters', 'visuals', 'brief', 'pins', 'analytics'].includes(v)) {
        switchView(v);
      }
    })
    .catch((err) => {
      showAuthGate(`The archive server did not respond (${err.message}). Please refresh the page in a minute.`);
    });
}


function fillLetterFind() {
  if (!lt.loaded) return;
  $('#lt-people').innerHTML = [...ltPeople(lt.letters).values()].sort((a, b) => b.total - a.total).map((n) => `<option value="${esc(n.name)}">`).join('');
}

/* =====================================================================
   TABLES & MAPS — a register of every table, map and figure
   ===================================================================== */
function mdCells(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.replace(/<br\s*\/?>/gi, ' / ').replace(/<[^>]{1,200}>/g, '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim());
}
function parseMarkdownTables(text) {
  const lines = String(text || '').split('\n');
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (isRow(lines[i]) && i + 1 < lines.length && (isSep(lines[i + 1]) || isRow(lines[i + 1]))) {
      const start = i; const block = [];
      while (i < lines.length && (isRow(lines[i]) || isSep(lines[i]))) { block.push(lines[i]); i += 1; }
      let rows = block.filter((b) => !isSep(b)).map(mdCells);
      if (rows.length >= 2) {
        const w = Math.max(...rows.map((r) => r.length));
        rows = rows.map((r) => r.concat(Array(w - r.length).fill('')));
        let title = '';
        for (let j = start - 1; j >= Math.max(0, start - 4); j -= 1) {
          const t = lines[j].trim();
          if (t && !t.startsWith('[')) { title = t.replace(/<[^>]{1,200}>|\*\*|__/g, ' ').replace(/\s+/g, ' ').trim(); break; }
        }
        out.push({ title, header: rows[0], rows: rows.slice(1) });
      }
    } else i += 1;
  }
  return out;
}
function tableHtml(t, idx, label) {
  const num = (v) => /^[-+(]?[\d.,]+%?\)?$/.test(v.replace(/\s/g, ''));
  return `
    <figure class="data-tbl">
      <figcaption><span>${esc(t.title || `Table ${idx + 1}`)}</span>
        <button class="btn btn-ghost btn-xs tbl-csv" data-i="${idx}" title="Download this table as CSV">CSV</button></figcaption>
      <div class="data-tbl-scroll"><table>
        <thead><tr>${t.header.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${t.rows.map((r) => `<tr>${r.map((c) => `<td class="${num(c) ? 'num' : ''}">${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table></div>
      <div class="tbl-note">${t.rows.length} rows × ${t.header.length} columns${label ? ' · ' + esc(label) : ''}</div>
    </figure>`;
}
function downloadTableCsv(t, name) {
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [t.header, ...t.rows].map((r) => r.map(q).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = name.replace(/[^\w.\- ]+/g, '_') + '.csv';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function wireTableCsv(root, tables, base) {
  root.querySelectorAll('.tbl-csv').forEach((b) => b.addEventListener('click', () => {
    const t = tables[Number(b.dataset.i)];
    downloadTableCsv(t, `${base}_table${Number(b.dataset.i) + 1}`);
  }));
}

/* Reader: show a page's tables as tables */
let readerView = 'table';
function renderReaderTables() {
  const text = $('#reader-ocr-text').value;
  const tables = parseMarkdownTables(text);
  const has = tables.length > 0;
  $('#reader-view-seg').classList.toggle('hidden', !has);
  const showTables = has && readerView === 'table';
  $('#reader-table-view').classList.toggle('hidden', !showTables);
  $('#reader-ocr-text').classList.toggle('hidden', showTables);
  $$('#reader-view-seg button').forEach((b) => b.classList.toggle('active', b.dataset.v === (has ? readerView : 'text')));
  if (showTables) {
    const base = `${state.currentDoc?.doc_id || 'page'}_p${state.currentPageNum}`;
    $('#reader-table-view').innerHTML = tables.map((t, i) => tableHtml(t, i)).join('');
    wireTableCsv($('#reader-table-view'), tables, base);
  }
}

const vz = { kind: 'table', offset: 0, items: [], sel: null, timer: null };

async function loadVisualsView(append = false) {
  if (!append) { vz.offset = 0; vz.items = []; }
  const params = new URLSearchParams({
    kind: vz.kind, q: $('#vz-q').value.trim(), collection: $('#vz-collection').value,
    structured: $('#vz-structured').checked && vz.kind === 'table' ? '1' : '', offset: String(vz.offset), limit: vz.kind === 'table' ? '80' : '48',
  });
  if (!append) $('#vz-list').innerHTML = '<div class="empty-state">Gathering the register…</div>';
  try {
    const data = await api(`/api/v2/visuals?${params}`);
    Object.entries(data.counts).forEach(([k, n]) => { const el = $(`.vz-n[data-n="${k}"]`); if (el) el.textContent = n.toLocaleString(); });
    vz.items = vz.items.concat(data.items);
    vz.offset = vz.items.length;
    $('#vz-count').textContent = `${data.total.toLocaleString()} ${vz.kind === 'table' ? 'table pages' : vz.kind === 'map' ? 'maps' : 'figures and images'}${$('#vz-q').value.trim() ? ' matching' : ''}`;
    renderVisualList();
    $('#vz-more').innerHTML = data.total > vz.items.length ? `<button class="btn btn-ghost btn-sm" id="vz-more-btn">Show more (${vz.items.length} of ${data.total})</button>` : '';
    $('#vz-more-btn')?.addEventListener('click', () => loadVisualsView(true));
  } catch (err) {
    $('#vz-list').innerHTML = `<div class="empty-state">Could not load the register: ${esc(err.message)}</div>`;
  }
}

function renderVisualList() {
  const img = (v, dpi) => authImgUrl(`/api/documents/${encodeURIComponent(v.doc_id)}/pages/${v.page_num}/image?dpi=${dpi}`);
  const key = (v) => `${v.doc_id}:${v.page_num}`;
  if (!vz.items.length) { $('#vz-list').innerHTML = '<div class="empty-state">Nothing matches.</div>'; return; }
  if (vz.kind === 'table') {
    $('#vz-list').className = 'vz-list vz-rows';
    $('#vz-list').innerHTML = vz.items.map((v) => `
      <button class="vz-row ${vz.sel === key(v) ? 'on' : ''}" data-k="${key(v)}">
        <span class="callno">${esc(v.doc_id)}</span>
        <span class="vz-title">${esc(v.title || 'Untitled table')}</span>
        <span class="vz-meta">p. ${v.page_num} · ${v.year || 'n.d.'} · ${esc(shortName(v.file_name))}</span>
        <span class="vz-flag ${v.structured ? 'ok' : ''}">${v.structured ? 'rows & columns' : v.has_text ? 'text only' : 'scan only'}</span>
      </button>`).join('');
  } else {
    $('#vz-list').className = 'vz-list vz-grid';
    $('#vz-list').innerHTML = vz.items.map((v) => `
      <button class="vz-card ${vz.sel === key(v) ? 'on' : ''}" data-k="${key(v)}">
        <img loading="lazy" src="${img(v, 40)}" alt="" />
        <span class="vz-card-title">${esc(v.title || (v.has_text ? 'Figure' : 'Untranscribed image page'))}</span>
        <span class="vz-meta"><span class="callno">${esc(v.doc_id)}</span> p. ${v.page_num} · ${v.year || 'n.d.'}</span>
      </button>`).join('');
  }
  $$('#vz-list [data-k]').forEach((b) => b.addEventListener('click', () => {
    vz.sel = b.dataset.k;
    $$('#vz-list [data-k]').forEach((x) => x.classList.toggle('on', x === b));
    const [d, p] = b.dataset.k.split(':');
    showVisual(vz.items.find((v) => v.doc_id === d && v.page_num === Number(p)));
  }));
}

async function showVisual(v) {
  if (!v) return;
  const box = $('#vz-detail');
  const img = authImgUrl(`/api/documents/${encodeURIComponent(v.doc_id)}/pages/${v.page_num}/image?dpi=110`);
  const head = `
    <div class="reading-head">
      <div class="reading-title">${esc(v.title || (vz.kind === 'map' ? 'Map' : vz.kind === 'table' ? 'Table' : 'Figure'))}</div>
      <div class="term-meta"><span class="callno">${esc(v.doc_id)}</span> ${esc(shortName(v.file_name))} · p. ${v.page_num} · ${v.year || 'n.d.'} · ${esc(v.archival_collection || '')}</div>
      <div class="btn-row" style="margin-top:8px;">
        <button class="btn btn-primary btn-xs" id="vz-open">Open in Reader</button>
        ${vz.kind === 'table' && !v.structured ? '<button class="btn btn-ghost btn-xs" id="vz-reocr" title="Transcribe this page now with Gemini so the table can be read as rows and columns">Read as table (Gemini)</button>' : ''}
      </div>
    </div>`;
  box.innerHTML = head + '<div class="empty-state">Loading…</div>';
  $('#vz-open').addEventListener('click', () => openReader(v.doc_id, v.page_num));
  if (vz.kind === 'table') {
    const data = await api(`/api/v2/tables/${encodeURIComponent(v.doc_id)}/${v.page_num}`);
    const tables = data.tables || [];
    box.innerHTML = head + (tables.length
      ? tables.map((t, i) => tableHtml(t, i)).join('') + `<details class="vz-scan"><summary>Show the scan</summary><img src="${img}" alt="scan" /></details>`
      : `<div class="panel-note" style="margin:6px 0 10px;">This table has not yet been read as rows and columns: its page carries ${v.has_text ? 'older OCR text' : 'no text'}. Re-transcribing it (the nightly Gemini batch, or the button above) turns it into a table.</div><img class="vz-big" src="${img}" alt="scan" />`);
    $('#vz-open').addEventListener('click', () => openReader(v.doc_id, v.page_num));
    wireTableCsv(box, tables, `${v.doc_id}_p${v.page_num}`);
    $('#vz-reocr')?.addEventListener('click', async (ev) => {
      ev.target.disabled = true; ev.target.textContent = 'Transcribing…';
      try {
        await api(`/api/documents/${encodeURIComponent(v.doc_id)}/pages/${v.page_num}/reocr`, { method: 'POST', body: JSON.stringify({ engine: 'gemini' }) });
        const fresh = await api(`/api/v2/tables/${encodeURIComponent(v.doc_id)}/${v.page_num}`);
        v.structured = (fresh.tables || []).length > 0;
        toast(v.structured ? 'Read as a table' : 'Transcribed, but no table structure was found');
        showVisual(v);
      } catch (err) { toast(`Gemini: ${err.message}`); ev.target.disabled = false; ev.target.textContent = 'Read as table (Gemini)'; }
    });
  } else {
    box.innerHTML = head + `<img class="vz-big" src="${img}" alt="scan" />`;
    $('#vz-open').addEventListener('click', () => openReader(v.doc_id, v.page_num));
  }
  box.scrollTop = 0;
}

init();
