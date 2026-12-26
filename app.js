(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const I18N = window.TrackStatI18N;
  const { MiniLineChart } = window.TrackStatChart;
  const { ReconnectController } = window.TrackStatReconnect;

  const CFG_KEY = 'sean_trackstat_cfg_v3';
  const OLD_CFG_KEY = 'sean_trackstat_cfg_v2';
  const LOCALE = () => (lang === 'en' ? 'en-US' : 'vi-VN');

  let lang = 'vi';
  try {
    lang = localStorage.getItem('track_lang') || 'vi';
  } catch {}
  if (!I18N.langs.includes(lang)) lang = 'vi';

  const t = (key, vars) => I18N.t(lang, key, vars);

  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&#38;',
      '<': '&#60;',
      '>': '&#62;',
      '"': '&#34;',
      "'": '&#39;',
    }[c]));

  const state = {
    accounts: new Map(),
    history: [],
    events: [],
    offset: 0,
    view: 'overview',
    wsAuthed: false,
    debugOn: false,
    debugData: null,
    debugRtt: null,
    serverVersion: '',
    loaderVersion: '',
  };

  let cfg = { wsUrl: '', httpUrl: '', apiKey: '' };
  try {
    const raw = localStorage.getItem(CFG_KEY) || localStorage.getItem(OLD_CFG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') cfg = parsed;
    }
  } catch {}
  const origin = location.protocol.startsWith('http') ? location.origin : '';
  if (!cfg.httpUrl) cfg.httpUrl = origin;
  if (!cfg.wsUrl) cfg.wsUrl = origin ? origin.replace(/^http/, 'ws') + '/ws' : '';
  if (!cfg.apiKey) cfg.apiKey = '';

  const chart = new MiniLineChart($('farmChart'), {});

  function fmt(n) {
    return Math.round(Number(n) || 0).toLocaleString(LOCALE());
  }

  function gameName(g) {
    return g === 'ps99' ? t('game.ps99') : t('game.bloxfruits');
  }

  function rateOf(a, key) {
    const k = key || (a.game === 'ps99' ? 'gems' : 'beli');
    return (a.ratePerHour && a.ratePerHour[k]) || 0;
  }

  function ago(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    if (s < 60) return t('time.sec', { n: s });
    if (s < 3600) return t('time.min', { n: Math.floor(s / 60) });
    return t('time.hour', { n: Math.floor(s / 3600) });
  }

  function clockNow() {
    return Date.now() + state.offset;
  }

  // ---------- UI helpers ----------
  let toastSeq = 0;
  function toast(text) {
    const host = $('toastHost');
    if (!host) return;
    const el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('role', 'alert');
    el.dataset.toastId = String(++toastSeq);
    el.textContent = text;
    host.appendChild(el);
    setTimeout(() => el.remove(), 8000);
    while (host.children.length > 4) host.firstElementChild.remove();
  }

  function setWsStatus(kind, vars) {
    const el = $('wsStatus');
    if (!el) return;
    const map = {
      connecting: 'conn.connecting',
      authing: 'conn.authing',
      authed: 'conn.authed',
      offline: 'conn.offline',
      unconfigured: 'conn.unconfigured',
      badkey: 'conn.badkey',
      badurl: 'conn.badurl',
      retry: 'conn.retry',
    };
    el.textContent = t(map[kind] || 'conn.offline', vars || { s: 1 });
    const cls = kind === 'authed' ? 'status-ok' : kind === 'badkey' || kind === 'badurl' ? 'status-bad' : kind === 'unconfigured' || kind === 'offline' ? 'status-off' : 'status-warn';
    el.className = `mono ${cls}`;
  }

  // ---------- render ----------
  let renderQueued = false;
  function requestRender() {
    if (renderQueued) return;
    renderQueued = true;
    const run = () => {
      renderQueued = false;
      renderAll();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 0);
  }

  function updateTitle() {
    $('pageTitle').textContent = t('top.' + (state.view === 'bloxfruits' ? 'bloxfruits' : state.view === 'ps99' ? 'ps99' : state.view === 'guide' ? 'guide' : 'overview'));
  }

  function renderHeader() {
    let lost = 0;
    for (const a of state.accounts.values()) if (a.status === 'disconnect') lost++;
    $('discAlertBadge').classList.toggle('hidden', !lost);
    $('discCountText').textContent = `${lost} Disconnect`;
    document.title = `${lost ? `(${lost}) ` : ''}sean TrackStat`;
  }

  function renderKpis() {
    const all = [...state.accounts.values()];
    const bf = all.filter((a) => a.game === 'bloxfruits');
    const ps = all.filter((a) => a.game === 'ps99');
    const scoped = state.view === 'bloxfruits' ? bf : state.view === 'ps99' ? ps : all;

    $('badgeAll').textContent = all.length;
    $('badgeBF').textContent = bf.length;
    $('badgePS99').textContent = ps.length;
    $('kpiOnline').textContent = fmt(scoped.filter((a) => a.status === 'online').length);
    $('kpiDisc').textContent = fmt(scoped.filter((a) => a.status === 'disconnect').length);

    let bfRate = 0;
    let psRate = 0;
    for (const a of bf) bfRate += rateOf(a, 'beli');
    for (const a of ps) psRate += rateOf(a, 'gems');
    $('kpiRate1').textContent = fmt(bfRate);
    $('kpiRate2').textContent = fmt(psRate);
    $('kpiRate1Card').classList.toggle('hidden', state.view === 'ps99');
    $('kpiRate2Card').classList.toggle('hidden', state.view === 'bloxfruits');
  }

  function renderChart() {
    const labels = state.history.map((p) => new Date(p.t).toLocaleTimeString(LOCALE(), { hour: '2-digit', minute: '2-digit' }));
    chart.setData({
      labels,
      emptyText: t('chart.empty'),
      series: [
        {
          label: t('chart.beli'),
          color: '#22d3ee',
          values: state.history.map((p) => p.bf),
          hidden: state.view === 'ps99' || state.view === 'guide',
          axis: 'left',
        },
        {
          label: t('chart.gems'),
          color: '#fbbf24',
          values: state.history.map((p) => p.ps99),
          hidden: state.view === 'bloxfruits' || state.view === 'guide',
          axis: 'right',
        },
      ],
    });
  }

  function renderFeed() {
    const host = $('eventFeed');
    $('dropCount').textContent = state.events.length;
    if (!state.events.length) {
      host.innerHTML = `<div class="empty">${esc(t('feed.empty'))}</div>`;
      return;
    }
    const html = state.events
      .slice(0, 20)
      .map((ev) => {
        const kind = ['drop', 'disconnect', 'online', 'delete'].includes(ev.type) ? ev.type : '';
        let title = ev.type;
        if (ev.type === 'drop') title = `${gameName(ev.game)}: ${ev.detail || t('event.drop')}`;
        else if (ev.type === 'disconnect') title = t('event.disconnect');
        else if (ev.type === 'online') title = t('event.online');
        else if (ev.type === 'delete') title = t('event.delete');
        const time = new Date(ev.ts || Date.now()).toLocaleTimeString(LOCALE());
        return `<div class="feed-item ${kind}">
          <div class="title">${esc(title)}</div>
          <div class="line"><span>${esc(ev.username || '')}</span><span>${esc(time)}</span></div>
        </div>`;
      })
      .join('');
    host.innerHTML = html;
  }

  function renderTable() {
    const all = [...state.accounts.values()];
    const scoped = state.view === 'bloxfruits' ? all.filter((a) => a.game === 'bloxfruits') : state.view === 'ps99' ? all.filter((a) => a.game === 'ps99') : all;
    const q = ($('searchInput').value || '').trim().toLowerCase();
    const st = $('statusFilter').value;
    const sortKey = $('sortSelect').value;

    const sorters = {
      rate: (a, b) => rateOf(b) - rateOf(a),
      beli: (a, b) => rateOf(b, 'beli') - rateOf(a, 'beli'),
      gems: (a, b) => rateOf(b, 'gems') - rateOf(a, 'gems'),
      fps: (a, b) => (Number(b.fps) || 0) - (Number(a.fps) || 0),
      ping: (a, b) => (Number(a.ping) || 1e9) - (Number(b.ping) || 1e9),
      lastSeen: (a, b) => (Number(b.lastSeen) || 0) - (Number(a.lastSeen) || 0),
    };
    const sorter = sorters[sortKey] || sorters.rate;

    const rows = scoped
      .filter((a) => st === 'all' || a.status === st)
      .filter((a) => !q || `${a.username} ${a.jobId || ''}`.toLowerCase().includes(q))
      .sort((a, b) => sorter(a, b) || String(a.username).localeCompare(String(b.username)));

    const body = $('accTableBody');
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="7" class="table-empty">${esc(t('row.none'))}</td></tr>`;
      return;
    }

    const now = clockNow();
    const html = rows
      .map((a) => {
        const off = a.status === 'disconnect';
        const psg = a.game === 'ps99';
        const balance = psg ? a.data && a.data.gems : a.data && a.data.beli;
        const secs = Math.max(0, Math.floor((now - (Number(a.lastSeen) || 0)) / 1000));
        const job = a.jobId || '';
        const titleAttr = off ? ` title="${esc(t('row.delHint'))}"` : '';
        return `<tr data-name="${esc(a.username)}"${off ? ' data-disconnect="1"' : ''}${titleAttr}>
          <td><span class="cell-user">${esc(a.username)}</span><div class="sub-cell">${esc(t('row.uptime', { v: ago(a.uptime || 0) }))}</div></td>
          <td class="${psg ? 'amber-text' : 'cyan-text'}">${esc(gameName(a.game))}</td>
          <td><span class="pill ${off ? 'pill-rose' : 'pill-green'}">${esc(t(off ? 'status.disconnect' : 'status.online'))}</span></td>
          <td class="ta-r"><span class="mono">${fmt(rateOf(a))} ${psg ? 'Gems/h' : 'Beli/h'}</span><div class="sub-cell">${balance == null ? '-' : esc(t('row.has', { v: fmt(balance) }))}</div></td>
          <td class="ta-r mono">${fmt(a.fps)} / ${fmt(a.ping)}ms</td>
          <td class="job mono">${esc(job) || '-'}</td>
          <td class="ta-r ${off ? 'rose-text' : 'muted'}">${esc(ago(secs))} ${esc(t('time.ago'))}</td>
        </tr>`;
      })
      .join('');
    body.innerHTML = html;
  }

  function renderAll() {
    updateTitle();
    renderHeader();
    renderKpis();
    renderChart();
    renderFeed();
    renderTable();
    if (state.debugOn) renderDebug();
  }

  // ---------- debug ----------
  function fmtAgoMs(ts) {
    if (!ts) return t('debug.never');
    const sec = Math.max(0, Math.round((clockNow() - ts) / 1000));
    return `${sec}s`;
  }

  function renderDebug() {
    const panel = $('debugPanel');
    const grid = $('debugGrid');
    const off = $('debugOff');
    panel.classList.toggle('hidden', !state.debugOn);
    if (!state.debugOn) {
      off.classList.remove('hidden');
      grid.classList.add('hidden');
      return;
    }
    off.classList.add('hidden');
    grid.classList.remove('hidden');

    const d = state.debugData;
    if (!d) {
      grid.innerHTML = `<div class="debug-cell"><h3>${esc(t('debug.title'))}</h3><div class="val">…</div></div>`;
      return;
    }
    if (d.error) {
      grid.innerHTML = `<div class="debug-cell"><h3>${esc(t('debug.title'))}</h3><div class="val">${esc(String(d.error))}</div></div>`;
      return;
    }

    const cells = [];
    const cell = (titleKey, val) => {
      cells.push(`<div class="debug-cell"><h3>${esc(t(titleKey))}</h3><div class="val">${val}</div></div>`);
    };

    const hb = d.lastHeartbeatAgoMs == null ? t('debug.never') : `${Math.round(d.lastHeartbeatAgoMs / 1000)}s`;
    cell(
      'debug.heartbeat',
      `${esc(hb)} · hb ${esc(d.heartbeats)}\nBlox Fruits: ${esc(fmtAgoMs(d.lastHeartbeatByGame && d.lastHeartbeatByGame.bloxfruits))} · PS99: ${esc(fmtAgoMs(d.lastHeartbeatByGame && d.lastHeartbeatByGame.ps99))}`
    );

    const rt = d.responseTime || {};
    cell(
      'debug.latency',
      `avg ${esc(rt.avgMs)}ms · last ${esc(rt.lastMs)}ms · max ${esc(rt.maxMs)}ms\nclient ${esc(state.debugRtt == null ? '—' : Math.round(state.debugRtt) + 'ms')}`
    );

    const rej = Object.entries(d.rejections || {});
    let rejText = rej.length ? rej.map(([k, v]) => `${k}: ${v}`).join('\n') : t('debug.noReject');
    if (Array.isArray(d.rejectionRecent) && d.rejectionRecent.length) {
      rejText += '\n' + d.rejectionRecent
        .slice(-5)
        .map((x) => `${new Date(x.t).toLocaleTimeString(LOCALE())} ${x.reason}${x.u ? ' (' + x.u + ')' : ''}`)
        .join('\n');
    }
    cell('debug.reject', esc(rejText));

    const wh = d.webhook || {};
    cell(
      'debug.webhook',
      wh.configured
        ? `pending ${esc(wh.pending)} · sent ${esc(wh.sent)} · failed ${esc(wh.failed)} · retries ${esc(wh.retries)}`
        : esc(t('debug.noReject'))
    );

    const dd = d.dedupe || {};
    cell('debug.dedupe', `deduped ${esc(dd.dedupedDrops)} · seen ${esc(dd.seenEntries)}`);

    const rs = d.readStatus || {};
    const rsLines = [];
    for (const g of ['bloxfruits', 'ps99']) {
      const fields = rs[g] || {};
      const parts = Object.entries(fields).map(([k, v]) => `${k} ${v.ok}/${v.fail}`);
      rsLines.push(`${g}: ${parts.join(' · ')}`);
    }
    cell('debug.readStatus', esc(rsLines.join('\n')));

    const lv = Object.entries(d.loaderVersions || {});
    cell(
      'debug.versions',
      `server ${esc(d.version)}\nloader expected ${esc(d.loaderVersion)}\nseen: ${esc(lv.length ? lv.map(([k, v]) => `${k}×${v}`).join(', ') : '—')}`
    );

    const acc = d.accounts || {};
    const thumb = d.thumbnail || {};
    cell(
      'debug.runtime',
      `online ${esc(acc.online)} · disconnect ${esc(acc.disconnect)} · total ${esc(acc.total)}\nws ${esc(d.wsClients)} · wsTotal ${esc(d.wsConnections)}\nrateLimit ${esc(d.rateLimitHits)} · spike ${esc(d.spikeFiltered)}\nthumb ok ${esc(thumb.ok)} · timeout ${esc(thumb.timeout)} · cached ${esc(thumb.cached)}\nmem ${esc(d.memoryMb)}MB · up ${esc(Math.round((d.uptimeMs || 0) / 1000))}s`
    );

    grid.innerHTML = cells.join('');
  }

  async function fetchDebug() {
    if (!state.debugOn) return;
    if (!cfg.httpUrl || !cfg.apiKey) {
      state.debugData = { error: 'not_configured' };
      renderDebug();
      return;
    }
    const started = performance.now();
    try {
      const r = await fetch(`${cfg.httpUrl.replace(/\/$/, '')}/api/debug`, {
        headers: { 'x-api-key': cfg.apiKey },
        cache: 'no-store',
      });
      state.debugRtt = performance.now() - started;
      if (r.status === 403) {
        state.debugData = { error: 'debug_disabled' };
        renderDebug();
        return;
      }
      if (!r.ok) {
        state.debugData = { error: `HTTP ${r.status}` };
        renderDebug();
        return;
      }
      state.debugData = await r.json();
    } catch {
      state.debugRtt = null;
      state.debugData = { error: 'network' };
    }
    renderDebug();
  }

  function setDebug(on) {
    state.debugOn = !!on;
    try {
      localStorage.setItem('track_debug', state.debugOn ? '1' : '0');
    } catch {}
    $('toggleDebug').classList.toggle('active', state.debugOn);
    $('debugBadge').classList.toggle('hidden', !state.debugOn);
    $('debugPanel').classList.toggle('hidden', !state.debugOn);
    if (state.debugOn) fetchDebug();
    else state.debugData = null;
    renderDebug();
  }

  // ---------- data handling ----------
  function applySnapshot(m, viaWs) {
    state.accounts.clear();
    (Array.isArray(m.accounts) ? m.accounts : []).forEach((a) => {
      if (a && typeof a.username === 'string') state.accounts.set(a.username, a);
    });
    state.history = Array.isArray(m.history) ? m.history.slice(-720) : [];
    state.events = Array.isArray(m.events) ? m.events.slice(0, 100) : [];
    if (typeof m.version === 'string') state.serverVersion = m.version;
    if (typeof m.loaderVersion === 'string') state.loaderVersion = m.loaderVersion;
    const srvNow = typeof m.serverTime === 'number' ? m.serverTime : typeof m.now === 'number' ? m.now : Date.now();
    state.offset = srvNow - Date.now();
    if (viaWs) {
      state.wsAuthed = true;
      reconnect.reset();
      setWsStatus('authed');
    }
    renderAll();
  }

  function handle(m) {
    if (!m || typeof m !== 'object') return;
    if (typeof m.now === 'number' && m.type !== 'snapshot') state.offset = m.now - Date.now();
    switch (m.type) {
      case 'snapshot':
        applySnapshot(m, true);
        break;
      case 'updates':
        if (Array.isArray(m.accounts)) {
          for (const a of m.accounts) {
            if (a && typeof a.username === 'string') state.accounts.set(a.username, a);
          }
          requestRender();
        }
        break;
      case 'update':
        if (m.account && typeof m.account.username === 'string') {
          state.accounts.set(m.account.username, m.account);
          requestRender();
        }
        break;
      case 'delete':
        if (typeof m.username === 'string') {
          state.accounts.delete(m.username);
          requestRender();
        }
        break;
      case 'history':
        if (m.point) {
          state.history.push(m.point);
          if (state.history.length > 720) state.history.splice(0, state.history.length - 720);
          requestRender();
        }
        break;
      case 'event':
        if (m.event && !state.events.some((e) => e.id === m.event.id)) {
          state.events.unshift(m.event);
          if (state.events.length > 100) state.events.length = 100;
          requestRender();
        }
        break;
      case 'disconnect':
        if (Array.isArray(m.names) && m.names.length) {
          toast(t('toast.disc', { n: m.names.length, names: m.names.slice(0, 5).join(', ') }));
        }
        requestRender();
        break;
      default:
        break;
    }
  }

  // ---------- websocket + fallback poll ----------
  let ws = null;

  function normalizeWsUrl(u) {
    try {
      const url = new URL(u);
      if (!url.pathname || url.pathname === '/') url.pathname = '/ws';
      return url.toString();
    } catch {
      return '';
    }
  }

  const reconnect = new ReconnectController(() => connect(), { baseMs: 1000, maxMs: 30000, jitterMs: 500 });

  function connect() {
    reconnect.cancel();
    if (ws) {
      ws.onopen = ws.onclose = ws.onmessage = ws.onerror = null;
      try {
        ws.close();
      } catch {}
      ws = null;
    }
    state.wsAuthed = false;
    if (!cfg.wsUrl || !cfg.apiKey) {
      setWsStatus('unconfigured');
      return;
    }
    const url = normalizeWsUrl(cfg.wsUrl);
    if (!url) {
      setWsStatus('badurl');
      return;
    }
    setWsStatus('connecting');
    try {
      ws = new WebSocket(url);
    } catch {
      setWsStatus('badurl');
      return;
    }
    ws.onopen = () => {
      setWsStatus('authing');
      try {
        ws.send(JSON.stringify({ type: 'auth', key: cfg.apiKey }));
      } catch {}
    };
    ws.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      handle(m);
    };
    ws.onclose = (ev) => {
      state.wsAuthed = false;
      if (ev && ev.code === 1008) {
        setWsStatus('badkey');
        return;
      }
      const delay = reconnect.schedule();
      setWsStatus('retry', { s: Math.max(1, Math.round(delay / 1000)) });
    };
    ws.onerror = () => {};
  }

  async function pollState() {
    if (state.wsAuthed || !cfg.httpUrl || !cfg.apiKey) return;
    try {
      const r = await fetch(`${cfg.httpUrl.replace(/\/$/, '')}/api/state`, {
        headers: { 'x-api-key': cfg.apiKey },
        cache: 'no-store',
      });
      if (!r.ok) return;
      const m = await r.json();
      if (m && m.type === 'snapshot') applySnapshot(m, false);
    } catch {}
  }

  // ---------- one-line connect (Termux / loadstring) ----------
  let connectInfo = null;

  async function refreshConnect() {
    const termuxEl = $('termuxCmd');
    const luaEl = $('luaCmd');
    const hintEl = $('cmdHint');
    if (!termuxEl || !luaEl || !hintEl) return;
    if (!cfg.httpUrl || !cfg.apiKey) {
      hintEl.textContent = t('guide.needCfg');
      return;
    }
    hintEl.textContent = t('guide.loading');
    try {
      const r = await fetch(`${cfg.httpUrl.replace(/\/$/, '')}/api/connect`, {
        headers: { 'x-api-key': cfg.apiKey },
        cache: 'no-store',
      });
      if (!r.ok) throw new Error('http ' + r.status);
      connectInfo = await r.json();
      termuxEl.textContent = connectInfo.termuxCommand || '—';
      luaEl.textContent = connectInfo.loadstring || '—';
      hintEl.textContent = t('guide.ready', { url: connectInfo.baseUrl || '' });
    } catch {
      connectInfo = null;
      termuxEl.textContent = '—';
      luaEl.textContent = '—';
      hintEl.textContent = t('guide.connectErr');
    }
  }

  async function copyText(text, okKey, failKey) {
    if (!text || text === '—') return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        toast(t(okKey));
        return;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'clip-helper';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      toast(t(ok ? okKey : failKey));
    } catch {
      toast(t(failKey));
    }
  }

  // ---------- config modal ----------
  function showModal(show) {
    $('cfgModal').classList.toggle('hidden', !show);
  }

  function saveConfig() {
    cfg = {
      wsUrl: $('cfgWs').value.trim(),
      httpUrl: $('cfgHttp').value.trim().replace(/\/$/, ''),
      apiKey: $('cfgKey').value.trim(),
    };
    try {
      localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
    } catch {}
    showModal(false);
    reconnect.reset();
    connect();
    if (state.debugOn) fetchDebug();
    refreshConnect();
  }

  async function testWebhook() {
    const base = $('cfgHttp').value.trim().replace(/\/$/, '');
    const key = $('cfgKey').value.trim();
    try {
      const r = await fetch(`${base}/api/test-webhook`, {
        method: 'POST',
        headers: { 'x-api-key': key },
      });
      if (r.ok) toast(t('cfg.testOk'));
      else toast(t('cfg.testFail', { status: r.status }));
    } catch {
      toast(t('cfg.testNet'));
    }
  }

  // ---------- language ----------
  function setLanguage(v) {
    lang = I18N.langs.includes(v) ? v : 'vi';
    try {
      localStorage.setItem('track_lang', lang);
    } catch {}
    document.documentElement.lang = lang;
    const sel = $('language');
    if (sel) sel.value = lang;
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      el.placeholder = t(el.dataset.i18nPlaceholder);
    });
    renderAll();
    if (state.debugOn) renderDebug();
  }

  // ---------- bindings ----------
  function init() {
    const langSel = $('language');
    langSel.value = lang;
    langSel.addEventListener('change', (e) => setLanguage(e.target.value));

    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.view = btn.dataset.view || 'overview';
        document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
        $('viewDashboard').classList.toggle('hidden', state.view === 'guide');
        $('viewGuide').classList.toggle('hidden', state.view !== 'guide');
        $('sidebar').classList.remove('open');
        renderAll();
        if (state.view === 'guide') refreshConnect();
      });
    });

    $('openSidebar').addEventListener('click', () => $('sidebar').classList.add('open'));
    $('closeSidebar').addEventListener('click', () => $('sidebar').classList.remove('open'));

    $('openCfg').addEventListener('click', () => {
      $('cfgWs').value = cfg.wsUrl || '';
      $('cfgHttp').value = cfg.httpUrl || '';
      $('cfgKey').value = cfg.apiKey || '';
      showModal(true);
    });
    $('closeCfg').addEventListener('click', () => showModal(false));
    $('saveCfg').addEventListener('click', saveConfig);
    $('testHook').addEventListener('click', testWebhook);
    $('cfgModal').addEventListener('click', (e) => {
      if (e.target === $('cfgModal')) showModal(false);
    });

    $('toggleDebug').addEventListener('click', () => setDebug(!state.debugOn));
    $('closeDebug').addEventListener('click', () => setDebug(false));
    $('copyTermux').addEventListener('click', () =>
      copyText($('termuxCmd').textContent, 'guide.copiedTermux', 'guide.copyFail')
    );
    $('copyLua').addEventListener('click', () =>
      copyText($('luaCmd').textContent, 'guide.copiedLua', 'guide.copyFail')
    );

    ['searchInput', 'statusFilter', 'sortSelect'].forEach((id) => {
      $(id).addEventListener('input', requestRender);
      $(id).addEventListener('change', requestRender);
    });

    $('accTableBody').addEventListener('contextmenu', async (e) => {
      const row = e.target.closest('tr[data-name]');
      if (!row) return;
      const acc = state.accounts.get(row.dataset.name);
      if (!acc || acc.status !== 'disconnect') return;
      e.preventDefault();
      if (!window.confirm(t('row.deleteConfirm'))) return;
      try {
        const r = await fetch(`${cfg.httpUrl.replace(/\/$/, '')}/api/accounts/${encodeURIComponent(acc.username)}`, {
          method: 'DELETE',
          headers: { 'x-api-key': cfg.apiKey },
        });
        if (!r.ok) toast(t('row.deleteFail', { status: r.status }));
      } catch {
        toast(t('cfg.testNet'));
      }
    });

    window.addEventListener('online', () => {
      reconnect.reset();
      connect();
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) renderAll();
    });

    try {
      state.debugOn = localStorage.getItem('track_debug') === '1';
    } catch {}

    setLanguage(lang);
    setDebug(state.debugOn);
    connect();

    setInterval(() => renderAll(), 1000);
    setInterval(() => {
      if (state.debugOn) fetchDebug();
    }, 2000);
    setInterval(pollState, 3000);
  }

  init();
})();
