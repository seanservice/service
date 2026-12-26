'use strict';

/**
 * sean TrackStat v3 — server
 * Node 18+ | express + ws + dotenv
 *
 * Nhận heartbeat / drop từ loader Roblox, tổng hợp trạng thái acc,
 * đẩy realtime xuống dashboard (WebSocket), gửi Discord webhook,
 * lưu snapshot và cung cấp DEBUG không lộ secret.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const VERSION = '3.0.0';
const LOADER_VERSION = '3.0.0';

const GAMES = ['bloxfruits', 'ps99'];
const DATA_KEYS = {
  bloxfruits: ['beli', 'fragments', 'level'],
  ps99: ['gems'],
};
const READ_KEYS = {
  bloxfruits: ['beli', 'fragments', 'level'],
  ps99: ['gems', 'events'],
};
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const INGEST_PATHS = new Set(['/ingest', '/drop', '/hop']);
const MAX_EVENTS = 100;

function envNum(name, def, min = 0) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return def;
  return n;
}

function envBool(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  return !['0', 'false', 'no', 'off'].includes(String(raw).trim().toLowerCase());
}

function loadConfig(overrides = {}) {
  const e = process.env;

  return {
    port: envNum('PORT', 3000),
    ingestKey: e.INGEST_KEY || '',
    viewKey: e.VIEW_KEY || '',
    discordWebhook: e.DISCORD_WEBHOOK || '',
    debugEnabled: envBool('DEBUG_ENABLED', true),
    disconnectTimeoutMs: envNum('DISCONNECT_TIMEOUT_MS', 15000, 50),
    hopGraceMs: envNum('HOP_GRACE_MS', 90000, 0),
    checkIntervalMs: envNum('CHECK_INTERVAL_MS', 1000, 20),
    disconnectFlushMs: envNum('DISCONNECT_FLUSH_MS', 3000, 0),
    broadcastMs: envNum('BROADCAST_MS', 1000, 20),
    historyIntervalMs: envNum('HISTORY_INTERVAL_MS', 5000, 50),
    historyPoints: envNum('HISTORY_POINTS', 720, 10),
    rateWindowMs: envNum('RATE_WINDOW_MS', 60000, 1000),
    rateMinSpanMs: envNum('RATE_MIN_SPAN_MS', 15000, 100),
    spikeAbsMin: envNum('SPIKE_ABS_MIN', 10000, 0),
    spikeRatio: envNum('SPIKE_RATIO', 0.01, 0),
    seenTtlMs: envNum('DEDUPE_TTL_MS', 24 * 3600 * 1000, 1000),
    seenMax: envNum('SEEN_MAX', 200000, 100),
    thumbnailBaseUrl: (e.THUMBNAIL_BASE_URL || 'https://thumbnails.roblox.com').replace(/\/+$/, ''),
    thumbnailTimeoutMs: envNum('THUMBNAIL_TIMEOUT_MS', 5000, 10),
    thumbnailCacheTtlMs: envNum('THUMBNAIL_CACHE_TTL_MS', 3600000, 0),
    thumbnailCacheMax: envNum('THUMBNAIL_CACHE_MAX', 500, 1),
    webhookMaxAttempts: envNum('WEBHOOK_MAX_ATTEMPTS', 5, 1),
    webhookQueueMax: envNum('WEBHOOK_QUEUE_MAX', 200, 1),
    webhookMinIntervalMs: envNum('WEBHOOK_MIN_INTERVAL_MS', 600, 0),
    webhookTimeoutMs: envNum('WEBHOOK_TIMEOUT_MS', 10000, 50),
    webhookMaxRetryAfterMs: envNum('WEBHOOK_MAX_RETRY_AFTER_MS', 60000, 100),
    rateLimitWindowMs: envNum('RATE_LIMIT_WINDOW_MS', 10000, 500),
    ingestRateLimit: envNum('INGEST_RATE_LIMIT', 6000, 0),
    apiRateLimit: envNum('API_RATE_LIMIT', 3000, 0),
    trustProxy: envBool('TRUST_PROXY', false),
    corsOrigin: e.CORS_ORIGIN || '',
    publicUrl: (e.PUBLIC_URL || '').replace(/\/+$/, ''),
    snapshotFile: e.SNAPSHOT_FILE || path.join(__dirname, 'snapshot.json'),
    snapshotDebounceMs: envNum('SNAPSHOT_DEBOUNCE_MS', 500, 0),
    saveSnapshot: envBool('SAVE_SNAPSHOT', true),
    maxBodyBytes: envNum('MAX_BODY_BYTES', 16384, 512),
    ...overrides,
  };
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;

  const A = Buffer.from(a, 'utf8');
  const B = Buffer.from(b, 'utf8');

  if (A.length === 0 || A.length !== B.length) return false;

  return crypto.timingSafeEqual(A, B);
}

function clampInt(v, min, max, def = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampFloat(v, min, max, def = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function sanitizeNumber(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1e15) {
    return null;
  }
  return v;
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createTracker(overrides = {}) {
  const cfg = loadConfig(overrides);

  if (!cfg.ingestKey || !cfg.viewKey || cfg.ingestKey === cfg.viewKey) {
    throw new Error('Thiếu INGEST_KEY / VIEW_KEY (hoặc hai key trùng nhau)');
  }

  const bootAt = Date.now();
  const timers = [];

  const accounts = new Map();
  const samples = new Map();
  const seen = new Map();
  const inflight = new Set();
  const queue = [];
  const thumbCache = new Map();
  const dirty = new Map();
  const pendingDisconnect = new Map();

  let history = [];
  let events = [];
  let eventSeq = 0;
  let flushTimer = null;
  let sending = false;
  let saveTimer = null;
  let saving = false;
  let saveAgain = false;
  let wsPingTimer = null;

  let wss;

  const diag = {
    rejections: Object.create(null),
    rejectionRecent: [],
    dedupedDrops: 0,
    webhooksSent: 0,
    webhooksFailed: 0,
    webhookRetries: 0,
    webhookQueueDropped: 0,
    responseTime: { count: 0, total: 0, last: 0, max: 0 },
    requestCount: 0,
    rateLimitHits: 0,
    thumbnail: { ok: 0, cached: 0, timeout: 0, failed: 0 },
    lastIngestAt: 0,
    lastIngestByGame: { bloxfruits: 0, ps99: 0 },
    heartbeats: 0,
    loaderVersions: Object.create(null),
    readStatus: {
      bloxfruits: {
        beli: { ok: 0, fail: 0 },
        fragments: { ok: 0, fail: 0 },
        level: { ok: 0, fail: 0 },
      },
      ps99: {
        gems: { ok: 0, fail: 0 },
        events: { ok: 0, fail: 0 },
      },
    },
    spikeFiltered: 0,
    dropAccepted: 0,
    hopCount: 0,
    wsConnections: 0,
    wsAuthFails: 0,
  };

  function recordReject(reason, extra) {
    diag.rejections[reason] = (diag.rejections[reason] || 0) + 1;

    const item = { t: Date.now(), reason };

    if (extra && extra.username) {
      item.u = String(extra.username).slice(0, 40);
    }

    diag.rejectionRecent.push(item);

    if (diag.rejectionRecent.length > 50) {
      diag.rejectionRecent.splice(0, diag.rejectionRecent.length - 50);
    }
  }

  function bad(res, status, reason, extra) {
    recordReject(reason, extra);
    return res.status(status).json({ error: reason });
  }

  // ---------- snapshot ----------

  function serializeSnapshot() {
    const now = Date.now();

    for (const [k, exp] of seen) {
      if (exp <= now) seen.delete(k);
    }

    return JSON.stringify({
      version: VERSION,
      savedAt: now,
      accounts: [...accounts.values()],
      seen: [...seen.entries()],
      queue,
      history,
      events,
    });
  }

  function loadSnapshot() {
    try {
      const raw = fs.readFileSync(cfg.snapshotFile, 'utf8');
      const s = JSON.parse(raw);

      if (Array.isArray(s.accounts)) {
        for (const a of s.accounts) {
          if (a && typeof a.username === 'string' && GAMES.includes(a.game)) {
            accounts.set(a.username, a);
          }
        }
      }

      if (Array.isArray(s.seen)) {
        for (const pair of s.seen) {
          if (
            Array.isArray(pair) &&
            typeof pair[0] === 'string' &&
            Number.isFinite(Number(pair[1]))
          ) {
            seen.set(pair[0], Number(pair[1]));
          }
        }
      }

      if (Array.isArray(s.queue)) {
        for (const item of s.queue) {
          if (item && item.embed && queue.length < cfg.webhookQueueMax) {
            queue.push(item);
          }
        }
      }

      if (Array.isArray(s.history)) {
        history = s.history.slice(-cfg.historyPoints);
      }

      if (Array.isArray(s.events)) {
        events = s.events.slice(0, MAX_EVENTS);
        eventSeq = events.reduce((m, e) => Math.max(m, Number(e.id) || 0), 0);
      }

      for (const a of accounts.values()) {
        const oldRead = a.read || {};

        for (const k of READ_KEYS[a.game] || []) {
          if (oldRead[k] === true) diag.readStatus[a.game][k].ok++;
          else if (oldRead[k] === false) diag.readStatus[a.game][k].fail++;
        }

        if (a.loaderVersion) {
          diag.loaderVersions[a.loaderVersion] =
            (diag.loaderVersions[a.loaderVersion] || 0) + 1;
        }
      }
    } catch (e) {
      if (e.code !== 'ENOENT') {
        console.error('[snapshot] load failed:', e.code || e.message);
      }
    }
  }

  function scheduleSave(delay = cfg.snapshotDebounceMs) {
    if (!cfg.saveSnapshot || saveTimer) return;

    saveTimer = setTimeout(() => {
      saveTimer = null;
      writeSnapshotAsync();
    }, delay);

    if (saveTimer.unref) saveTimer.unref();
  }

  async function writeSnapshotAsync() {
    if (!cfg.saveSnapshot) return;

    if (saving) {
      saveAgain = true;
      return;
    }

    saving = true;

    try {
      const data = serializeSnapshot();
      const tmpFile = `${cfg.snapshotFile}.${process.pid}.${Date.now()}.tmp`;

      await fsp.writeFile(tmpFile, data);
      await fsp.rename(tmpFile, cfg.snapshotFile);
    } catch (e) {
      console.error('[snapshot] save failed:', e.code || e.message);
    } finally {
      saving = false;

      if (saveAgain) {
        saveAgain = false;
        scheduleSave();
      }
    }
  }

  function saveSnapshotSync() {
    if (!cfg.saveSnapshot) return;

    try {
      const tmpFile = `${cfg.snapshotFile}.${process.pid}.sync.tmp`;

      fs.writeFileSync(tmpFile, serializeSnapshot());
      fs.renameSync(tmpFile, cfg.snapshotFile);
    } catch (e) {
      console.error('[snapshot] sync save failed:', e.code || e.message);
    }
  }

  // ---------- WebSocket broadcast ----------

  function sendJson(ws, obj) {
    if (ws.readyState !== 1) return;
    if (ws.bufferedAmount > 1000000) return;

    try {
      ws.send(JSON.stringify({ ...obj, now: Date.now() }));
    } catch {}
  }

  function broadcast(obj) {
    if (!wss) return;

    for (const ws of wss.clients) {
      if (ws.authed) sendJson(ws, obj);
    }
  }

  // ---------- events ----------

  function pushEvent(ev) {
    const full = { id: ++eventSeq, ts: Date.now(), ...ev };

    events.unshift(full);

    if (events.length > MAX_EVENTS) {
      events.length = MAX_EVENTS;
    }

    broadcast({ type: 'event', event: full });

    return full;
  }

  // ---------- farm rate ----------

  function computeFarmRate(username, game, jobId, data, now) {
    let s = samples.get(username);

    if (!s || s.game !== game) {
      s = { game, jobId, first: now, last: {}, gains: [] };

      for (const [k, v] of Object.entries(data)) {
        s.last[k] = v;
      }

      s.gains.push({ ts: now, gain: {} });
      samples.set(username, s);

      return Object.fromEntries(Object.keys(data).map((k) => [k, 0]));
    }

    if (s.jobId !== jobId) {
      s.jobId = jobId;
      s.last = {};
      s.gains = [];
      s.first = now;

      for (const [k, v] of Object.entries(data)) {
        s.last[k] = v;
      }

      s.gains.push({ ts: now, gain: {} });

      return Object.fromEntries(Object.keys(data).map((k) => [k, 0]));
    }

    const gain = {};

    for (const [k, v] of Object.entries(data)) {
      const prev = s.last[k];

      if (prev === undefined) {
        s.last[k] = v;
        continue;
      }

      if (v > prev) {
        const delta = v - prev;
        const limit = Math.max(cfg.spikeAbsMin, Math.abs(prev) * cfg.spikeRatio);

        if (delta <= limit) gain[k] = delta;
        else diag.spikeFiltered++;
      }

      s.last[k] = v;
    }

    s.gains.push({ ts: now, gain });
    s.gains = s.gains.filter((g) => g.ts > now - cfg.rateWindowMs);

    const span = Math.max(
      cfg.rateMinSpanMs,
      Math.min(cfg.rateWindowMs, now - s.first)
    );

    const out = {};

    for (const k of Object.keys(data)) {
      const total = s.gains.reduce((t, g) => t + (g.gain[k] || 0), 0);
      out[k] = Math.round((total * 3600000) / span);
    }

    return out;
  }

  // ---------- read status ----------

  function applyReadStatus(acc, newRead) {
    if (!acc.game || !READ_KEYS[acc.game]) return;

    const old = acc.read || {};

    for (const k of READ_KEYS[acc.game]) {
      const o = old[k];
      const n = newRead[k];

      if (o === n) continue;

      const b = diag.readStatus[acc.game][k];

      if (o === true) b.ok = Math.max(0, b.ok - 1);
      else if (o === false) b.fail = Math.max(0, b.fail - 1);

      if (n === true) b.ok++;
      else if (n === false) b.fail++;
    }

    acc.read = newRead;
  }

  function removeAccountStats(acc) {
    if (!acc) return;

    const old = acc.read || {};

    for (const k of READ_KEYS[acc.game] || []) {
      const b = diag.readStatus[acc.game][k];

      if (old[k] === true) b.ok = Math.max(0, b.ok - 1);
      else if (old[k] === false) b.fail = Math.max(0, b.fail - 1);
    }

    if (acc.loaderVersion) {
      diag.loaderVersions[acc.loaderVersion] =
        Math.max(0, (diag.loaderVersions[acc.loaderVersion] || 1) - 1);
    }

    samples.delete(acc.username);
  }

  function applyLoaderVersion(oldVer, newVer) {
    if (oldVer === newVer) return;

    if (oldVer) {
      diag.loaderVersions[oldVer] =
        Math.max(0, (diag.loaderVersions[oldVer] || 1) - 1);
    }

    if (newVer) {
      diag.loaderVersions[newVer] =
        (diag.loaderVersions[newVer] || 0) + 1;
    }
  }

  // ---------- thumbnail ----------

  async function resolveThumbnail(image) {
    if (typeof image !== 'string' || !image) return undefined;

    let id = null;

    const m =
      /^rbxassetid:\/\/(\d{1,20})/.exec(image) ||
      /^(\d{1,20})$/.exec(image);

    if (m) id = m[1];

    if (!id) {
      if (/^https:\/\//i.test(image) && image.length <= 500) return image;
      return undefined;
    }

    const now = Date.now();
    const cached = thumbCache.get(id);

    if (cached && cached.exp > now) {
      diag.thumbnail.cached++;
      return cached.url;
    }

    try {
      const r = await fetch(
        `${cfg.thumbnailBaseUrl}/v1/assets?assetIds=${id}&size=150x150&format=Png`,
        {
          signal: AbortSignal.timeout(cfg.thumbnailTimeoutMs),
          headers: { accept: 'application/json' },
        }
      );

      if (!r.ok) {
        diag.thumbnail.failed++;
        return undefined;
      }

      const j = await r.json();
      const url = j && j.data && j.data[0] && j.data[0].imageUrl;

      if (typeof url === 'string' && /^https:\/\//i.test(url)) {
        diag.thumbnail.ok++;

        thumbCache.set(id, {
          url,
          exp: now + cfg.thumbnailCacheTtlMs,
        });

        if (thumbCache.size > cfg.thumbnailCacheMax) {
          const oldest = thumbCache.keys().next().value;
          thumbCache.delete(oldest);
        }

        return url;
      }

      diag.thumbnail.failed++;
      return undefined;
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        diag.thumbnail.timeout++;
      } else {
        diag.thumbnail.failed++;
      }

      return undefined;
    }
  }

  // ---------- Discord webhook ----------

  function notify(embed) {
    if (!cfg.discordWebhook) return false;

    if (queue.length >= cfg.webhookQueueMax) {
      queue.shift();
      diag.webhookQueueDropped++;
      diag.webhooksFailed++;
    }

    queue.push({ embed, attempts: 0 });

    scheduleSave();
    drain();

    return true;
  }

  async function drain() {
    if (sending || !cfg.discordWebhook) return;

    sending = true;

    try {
      while (queue.length) {
        const item = queue[0];
        let wait = 0;
        let done = false;

        try {
          const r = await fetch(cfg.discordWebhook, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              embeds: [item.embed],
              allowed_mentions: { parse: [] },
            }),
            signal: AbortSignal.timeout(cfg.webhookTimeoutMs),
          });

          if (r.status === 429) {
            item.attempts++;
            diag.webhookRetries++;

            let retryAfter = 5;

            try {
              const j = await r.json();

              if (Number.isFinite(Number(j.retry_after))) {
                retryAfter = Number(j.retry_after);
              }
            } catch {}

            wait = Math.min(
              cfg.webhookMaxRetryAfterMs,
              Math.max(100, retryAfter * 1000 + 250)
            );
          } else if (r.status >= 500) {
            item.attempts++;
            diag.webhookRetries++;

            wait = Math.min(30000, 1000 * 2 ** (item.attempts - 1));
          } else if (!r.ok) {
            console.error('[webhook] rejected with HTTP', r.status);
            done = true;
            diag.webhooksFailed++;
          } else {
            done = true;
            diag.webhooksSent++;
          }
        } catch {
          item.attempts++;
          diag.webhookRetries++;

          wait = Math.min(30000, 1000 * 2 ** (item.attempts - 1));
        }

        if (done || item.attempts >= cfg.webhookMaxAttempts) {
          if (!done) diag.webhooksFailed++;

          queue.shift();
          scheduleSave();

          if (queue.length) {
            await sleep(cfg.webhookMinIntervalMs);
          }

          continue;
        }

        scheduleSave();
        await sleep(wait);
      }
    } finally {
      sending = false;
    }
  }

  function flushDisconnects() {
    flushTimer = null;

    const list = [...pendingDisconnect.values()].filter(
      (a) =>
        accounts.get(a.username) &&
        accounts.get(a.username).status === 'disconnect'
    );

    pendingDisconnect.clear();

    for (let i = 0; i < list.length; i += 50) {
      const chunk = list.slice(i, i + 50);

      notify({
        title: `⚠️ Disconnect: ${chunk.length} acc`,
        color: 0xf43f5e,
        description: chunk
          .map(
            (a) =>
              `• \`${a.username}\` (${a.game === 'ps99' ? 'PS99' : 'Blox Fruits'})`
          )
          .join('\n'),
        timestamp: new Date().toISOString(),
      });
    }

    scheduleSave();
  }

  function scheduleDisconnectFlush() {
    if (flushTimer) return;

    flushTimer = setTimeout(flushDisconnects, cfg.disconnectFlushMs);
  }

  // ---------- drop embed ----------

  function normalizeDrop(d) {
    const ps = d.game === 'ps99';

    const str = (v, n) =>
      typeof v === 'string' ? v.slice(0, n) : '';

    const numOrNull = (v) => {
      if (typeof v === 'number' && Number.isFinite(v)) return v;

      if (
        typeof v === 'string' &&
        v.trim() !== '' &&
        Number.isFinite(Number(v))
      ) {
        return Number(v);
      }

      return null;
    };

    const out = {
      game: d.game,
      username: d.username,
      timestamp: numOrNull(d.timestamp),
      image: str(d.image, 500),
    };

    if (ps) {
      out.tier = str(d.tier, 30) || 'Pet';
      out.petName = str(d.petName, 120) || 'Unknown';
      out.rarity = str(d.rarity, 80);
      out.rap = numOrNull(d.rap);
      out.exist = numOrNull(d.exist);
      out.gemsLeft = numOrNull(d.gemsLeft);
    } else {
      out.fruitName = str(d.fruitName, 120) || 'Unknown';
    }

    return out;
  }

  async function buildDropEmbed(d, now) {
    const ps = d.game === 'ps99';

    const num = (v) =>
      v === null || v === undefined
        ? 'N/A'
        : Number(v).toLocaleString('vi-VN');

    const field = (name, value, inline = true) => ({
      name,
      value: String(
        value === null || value === undefined || value === ''
          ? 'N/A'
          : value
      ).slice(0, 200),
      inline,
    });

    const url = await resolveThumbnail(d.image);
    const ts = d.timestamp ? d.timestamp * 1000 : now;

    const time = new Date(ts).toLocaleString('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
    });

    return {
      title: ps
        ? `🎉 ${d.tier} - Pet Simulator 99`
        : '🍎 Trái Mythical - Blox Fruits',
      color: ps ? 0xf1c40f : 0x06b6d4,
      thumbnail: url ? { url } : undefined,
      fields: [
        field('Tên acc', d.username),
        ...(ps
          ? [
              field('Pet', d.petName),
              field('Độ hiếm', d.rarity),
              field('RAP', num(d.rap)),
              field('Gems còn lại', num(d.gemsLeft)),
              field('Exist', num(d.exist)),
            ]
          : [field('Trái', d.fruitName)]),
        field('Ngày giờ', time, false),
      ],
      footer: { text: 'sean TrackStat v3' },
    };
  }

  // ---------- HTTP app ----------

  const app = express();

  app.disable('x-powered-by');

  if (cfg.trustProxy) {
    app.set('trust proxy', 1);
  }

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');

    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: https:; connect-src 'self' ws: wss:; script-src 'self'; style-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    );

    next();
  });

  app.use(
    express.json({
      limit: cfg.maxBodyBytes,
      strict: true,
    })
  );

  // ---------- CORS ----------

  if (cfg.corsOrigin) {
    const allowed = cfg.corsOrigin
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    app.use('/api', (req, res, next) => {
      const origin = req.get('origin');

      if (origin && (allowed.includes('*') || allowed.includes(origin))) {
        res.setHeader(
          'Access-Control-Allow-Origin',
          allowed.includes('*') ? '*' : origin
        );

        res.setHeader('Vary', 'Origin');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, x-api-key'
        );
        res.setHeader(
          'Access-Control-Allow-Methods',
          'GET, POST, DELETE, OPTIONS'
        );
      }

      if (req.method === 'OPTIONS') {
        return res.sendStatus(204);
      }

      next();
    });
  }

  // ---------- request tracking ----------

  app.use('/api', (req, res, next) => {
    diag.requestCount++;

    const t0 = process.hrtime.bigint();

    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      const rt = diag.responseTime;

      rt.count++;
      rt.total += ms;
      rt.last = ms;

      if (ms > rt.max) {
        rt.max = ms;
      }
    });

    next();
  });

  // ---------- rate limit ----------

  function makeLimiter(max, windowMs) {
    const buckets = new Map();

    const cleanup = setInterval(() => {
      const now = Date.now();

      for (const [k, v] of buckets) {
        if (now - v.t > windowMs * 6) {
          buckets.delete(k);
        }
      }
    }, 60000);

    if (cleanup.unref) cleanup.unref();

    timers.push(cleanup);

    return (req, res, next) => {
      if (!max) return next();

      const key = req.ip || 'unknown';
      const now = Date.now();

      let b = buckets.get(key);

      if (!b || now - b.t > windowMs) {
        b = { t: now, n: 0 };
        buckets.set(key, b);
      }

      b.n++;

      if (b.n > max) {
        diag.rateLimitHits++;
        recordReject('rate_limited');

        res.setHeader(
          'Retry-After',
          String(Math.ceil(windowMs / 1000))
        );

        return res.status(429).json({
          error: 'rate_limited',
        });
      }

      next();
    };
  }

  const ingestLimiter = makeLimiter(
    cfg.ingestRateLimit,
    cfg.rateLimitWindowMs
  );

  const apiLimiter = makeLimiter(
    cfg.apiRateLimit,
    cfg.rateLimitWindowMs
  );

  function apiPath(req) {
    const full = (req.originalUrl || req.url || '/').split('?')[0];

    return full.startsWith('/api')
      ? full.slice(4)
      : full;
  }

  app.use('/api', (req, res, next) => {
    if (INGEST_PATHS.has(apiPath(req))) {
      return ingestLimiter(req, res, next);
    }

    return apiLimiter(req, res, next);
  });

  // ---------- health ----------

  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      version: VERSION,
      loaderVersion: LOADER_VERSION,
      time: Date.now(),
    });
  });

  // ---------- authentication ----------

  app.use('/api', (req, res, next) => {
    const key = req.get('x-api-key');

    const expected = INGEST_PATHS.has(apiPath(req))
      ? cfg.ingestKey
      : cfg.viewKey;

    if (!safeEqual(key, expected)) {
      recordReject('unauthorized');
      return res.status(401).json({ error: 'unauthorized' });
    }

    next();
  });

  // ---------- loader connection ----------

  const loaderToken = crypto
    .createHash('sha256')
    .update('sean-trackstat-loader:' + cfg.ingestKey)
    .digest('hex')
    .slice(0, 24);

  function loaderTokenOk(v) {
    return typeof v === 'string' && safeEqual(v, loaderToken);
  }

  function publicBase(req) {
    if (cfg.publicUrl) return cfg.publicUrl;

    const proto = String(
      req.get('x-forwarded-proto') || req.protocol || 'http'
    )
      .split(',')[0]
      .trim() || 'http';

    const host = req.get('host') || 'localhost';

    return `${proto}://${host}`;
  }

  function renderLoader(base) {
    const src = fs.readFileSync(
      path.join(__dirname, 'loader.lua'),
      'utf8'
    );

    const safeBase = String(base)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"');

    const safeKey = String(cfg.ingestKey)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"');

    return src
      .replace(
        /^local BASE_URL = .*$/m,
        `local BASE_URL = "${safeBase}"`
      )
      .replace(
        /^local INGEST_KEY = .*$/m,
        `local INGEST_KEY = "${safeKey}"`
      );
  }

  function renderTermux(base) {
    const luaUrl = `${base}/loader.lua?t=${loaderToken}`;

    return [
      '#!/data/data/com.termux/files/usr/bin/bash',
      '# sean TrackStat — cai loader tu dong (Termux).',
      'set -u',
      `LUA_URL="${luaUrl}"`,
      'OUT="/sdcard/sean-trackstat"',
      'FILE="sean_trackstat.lua"',
      'echo "sean TrackStat — dang cai loader..."',
      'if ! mkdir -p "$OUT" 2>/dev/null; then',
      '  echo "Khong ghi duoc vao /sdcard. Chay termux-setup-storage roi chay lai."',
      '  exit 1',
      'fi',
      'if ! curl -fsSL "$LUA_URL" -o "$OUT/loader.lua"; then',
      '  echo "Khong tai duoc loader tu server: $LUA_URL"',
      '  exit 1',
      'fi',
      'copied=0',
      'if command -v find >/dev/null 2>&1; then',
      '  for d in $(find /storage/emulated/0 -maxdepth 4 -type d -iname "autoexec*" 2>/dev/null); do',
      '    if cp "$OUT/loader.lua" "$d/$FILE" 2>/dev/null; then',
      '      copied=$((copied + 1))',
      '      echo "  ✓ $d/$FILE"',
      '    fi',
      '  done',
      'fi',
      'for d in /sdcard/Delta/AutoExecute /storage/emulated/0/Delta/AutoExecute; do',
      '  if [ -d "$d" ] && [ ! -f "$d/$FILE" ]; then',
      '    if cp "$OUT/loader.lua" "$d/$FILE" 2>/dev/null; then',
      '      copied=$((copied + 1))',
      '      echo "  ✓ $d/$FILE"',
      '    fi',
      '  fi',
      'done',
      'echo ""',
      'if [ "$copied" -gt 0 ]; then',
      '  echo "Da cai loader vao $copied thu muc autoexec."',
      'else',
      '  echo "Khong thay thu muc autoexec."',
      '  echo "Loader da luu tai: $OUT/loader.lua"',
      `  echo "loadstring(game:HttpGet(\\"${luaUrl}\\"))()"`,
      'fi',
      '',
    ].join('\n');
  }

  // ---------- public loader endpoints ----------

  app.get('/loader.lua', (req, res) => {
    if (
      !loaderTokenOk(req.query.t) &&
      !safeEqual(req.query.key, cfg.ingestKey)
    ) {
      return res
        .status(403)
        .type('text/plain; charset=utf-8')
        .send('-- forbidden');
    }

    try {
      res.setHeader('Cache-Control', 'no-store');

      return res
        .type('text/plain; charset=utf-8')
        .send(renderLoader(publicBase(req)));
    } catch (e) {
      console.error('[loader] failed:', e.code || e.message);

      return res.status(500).type('text/plain; charset=utf-8')
        .send('-- loader unavailable');
    }
  });

  app.get('/termux.sh', (req, res) => {
    if (
      !loaderTokenOk(req.query.t) &&
      !safeEqual(req.query.key, cfg.ingestKey)
    ) {
      return res
        .status(403)
        .type('text/plain; charset=utf-8')
        .send('echo forbidden');
    }

    res.setHeader('Cache-Control', 'no-store');

    return res
      .type('text/plain; charset=utf-8')
      .send(renderTermux(publicBase(req)));
  });

  // ---------- connect information ----------

  app.get('/api/connect', (req, res) => {
    const base = publicBase(req);
    const luaUrl = `${base}/loader.lua?t=${loaderToken}`;
    const termuxUrl = `${base}/termux.sh?t=${loaderToken}`;

    res.json({
      baseUrl: base,
      loaderUrl: luaUrl,
      loadstring: `loadstring(game:HttpGet("${luaUrl}"))()`,
      termuxUrl,
      termuxCommand: `curl -fsSL "${termuxUrl}" | bash`,
      autoexecFile: 'sean_trackstat.lua',
    });
  });

  // ---------- snapshot response ----------

  function buildSnapshot() {
    return {
      type: 'snapshot',
      version: VERSION,
      loaderVersion: LOADER_VERSION,
      accounts: [...accounts.values()],
      history,
      events,
      serverTime: Date.now(),
    };
  }

  // ---------- API: state ----------

  app.get('/api/state', (req, res) => {
    res.json(buildSnapshot());
  });

  app.get('/api/accounts', (req, res) => {
    res.json([...accounts.values()]);
  });

  // ---------- API: ingest ----------

  app.post('/api/ingest', (req, res) => {
    const body = req.body;
    const now = Date.now();

    if (!isPlainObject(body)) {
      return bad(res, 400, 'invalid_body');
    }

    const username =
      typeof body.username === 'string'
        ? body.username
        : '';

    if (!username) {
      return bad(res, 400, 'missing_username');
    }

    if (!USERNAME_RE.test(username)) {
      return bad(res, 400, 'invalid_username', { username });
    }

    const game = body.game;

    if (typeof game !== 'string' || !GAMES.includes(game)) {
      return bad(res, 400, 'unsupported_game', { username });
    }

    if (!isPlainObject(body.data)) {
      return bad(res, 400, 'invalid_data', { username });
    }

    const data = {};

    for (const k of DATA_KEYS[game]) {
      const v = sanitizeNumber(body.data[k]);

      if (v !== null) {
        data[k] = v;
      }
    }

    const prev = accounts.get(username);

    const newRead = {
      ...((prev && prev.game === game && prev.read) || {}),
    };

    if (isPlainObject(body.readStatus)) {
      for (const k of READ_KEYS[game]) {
        if (typeof body.readStatus[k] === 'boolean') {
          newRead[k] = body.readStatus[k];
        }
      }
    }

    for (const k of DATA_KEYS[game]) {
      if (newRead[k] === undefined) {
        newRead[k] = data[k] !== undefined;
      }
    }

    const jobId =
      typeof body.jobId === 'string'
        ? body.jobId.slice(0, 100)
        : '';

    const ratePerHour = computeFarmRate(
      username,
      game,
      jobId,
      data,
      now
    );

    const graceMs = clampInt(
      body.hopGraceMs,
      0,
      cfg.hopGraceMs,
      0
    );

    const loaderVersion =
      typeof body.loaderVersion === 'string'
        ? body.loaderVersion.slice(0, 20)
        : '';

    const acc = {
      username,
      game,
      jobId,
      status: 'online',
      lastSeen: now,
      firstSeen: prev && prev.firstSeen ? prev.firstSeen : now,
      fps: clampInt(body.fps, 0, 1000, 0),
      ping: clampInt(body.ping, 0, 600000, 0),
      uptime: clampInt(body.uptime, 0, 1e9, 0),
      data,
      ratePerHour,
      read: prev && prev.game === game ? prev.read || {} : {},
      loaderVersion,
      seq: clampInt(body.seq, 0, 1e12, 0),
      graceUntil: now + graceMs,
    };

    applyReadStatus(acc, newRead);
    applyLoaderVersion(
      prev ? prev.loaderVersion : '',
      loaderVersion
    );

    accounts.set(username, acc);
    dirty.set(username, acc);

    diag.heartbeats++;
    diag.lastIngestAt = now;
    diag.lastIngestByGame[game] = now;

    if (!prev || prev.status !== 'online') {
      pushEvent({
        type: 'online',
        username,
        game,
      });
    }

    scheduleSave();

    res.json({
      ok: true,
      serverTime: now,
      version: VERSION,
    });
  });

  // ---------- API: hop ----------

  app.post('/api/hop', (req, res) => {
    const body = req.body;

    if (!isPlainObject(body)) {
      return bad(res, 400, 'invalid_body');
    }

    const username =
      typeof body.username === 'string'
        ? body.username
        : '';

    if (!USERNAME_RE.test(username)) {
      return bad(res, 400, 'invalid_username', { username });
    }

    if (!GAMES.includes(body.game)) {
      return bad(res, 400, 'unsupported_game', { username });
    }

    const a = accounts.get(username);

    if (!a || a.game !== body.game) {
      return bad(res, 404, 'account_not_found', { username });
    }

    const hopGrace = clampInt(
      body.hopGraceMs,
      0,
      cfg.hopGraceMs,
      cfg.hopGraceMs
    );

    a.graceUntil = Date.now() + hopGrace;

    diag.hopCount++;

    dirty.set(a.username, a);
    scheduleSave();

    res.json({
      ok: true,
      graceMs: hopGrace,
    });
  });

  // ---------- API: drop ----------

  app.post('/api/drop', async (req, res) => {
    const d = req.body;
    const now = Date.now();

    if (!isPlainObject(d)) {
      return bad(res, 400, 'invalid_body');
    }

    const id =
      typeof d.uniqueId === 'string'
        ? d.uniqueId
        : '';

    if (!id || id.length < 3 || id.length > 200) {
      return bad(res, 400, 'invalid_drop_id');
    }

    if (
      typeof d.username !== 'string' ||
      !USERNAME_RE.test(d.username)
    ) {
      return bad(res, 400, 'invalid_username', {
        username: d.username,
      });
    }

    if (!GAMES.includes(d.game)) {
      return bad(res, 400, 'unsupported_game', {
        username: d.username,
      });
    }

    if (
      d.game === 'ps99' &&
      !(typeof d.petName === 'string' && d.petName.trim())
    ) {
      return bad(res, 400, 'invalid_drop_content', {
        username: d.username,
      });
    }

    if (
      d.game === 'bloxfruits' &&
      !(typeof d.fruitName === 'string' && d.fruitName.trim())
    ) {
      return bad(res, 400, 'invalid_drop_content', {
        username: d.username,
      });
    }

    const exp = seen.get(id);

    if (exp && exp > now) {
      diag.dedupedDrops++;
      scheduleSave();

      return res.json({
        ok: true,
        deduped: true,
      });
    }

    if (inflight.has(id)) {
      return bad(res, 409, 'drop_in_progress');
    }

    inflight.add(id);

    try {
      const drop = normalizeDrop(d);
      const embed = await buildDropEmbed(drop, now);

      seen.set(id, now + cfg.seenTtlMs);

      if (seen.size > cfg.seenMax) {
        const overflow = seen.size - cfg.seenMax;
        let i = 0;

        for (const k of seen.keys()) {
          seen.delete(k);

          if (++i >= overflow) break;
        }
      }

      diag.dropAccepted++;

      pushEvent({
        type: 'drop',
        username: drop.username,
        game: drop.game,
        detail:
          drop.game === 'ps99'
            ? drop.petName
            : drop.fruitName,
        tier: drop.game === 'ps99' ? drop.tier : '',
      });

      notify(embed);
      broadcast({ type: 'drop', drop });

      scheduleSave();

      res.json({ ok: true });
    } catch (e) {
      console.error(
        '[drop] failed:',
        e && e.name ? e.name : 'error'
      );

      if (!res.headersSent) {
        res.status(500).json({ error: 'server_error' });
      }
    } finally {
      inflight.delete(id);
    }
  });

  // ---------- API: delete account ----------

  app.delete('/api/accounts/:name', (req, res) => {
    const name = req.params.name;

    if (!USERNAME_RE.test(name)) {
      return bad(res, 400, 'invalid_username');
    }

    const a = accounts.get(name);

    if (!a) {
      return bad(res, 404, 'account_not_found');
    }

    if (a.status !== 'disconnect') {
      return bad(res, 409, 'account_online');
    }

    accounts.delete(name);
    removeAccountStats(a);
    dirty.delete(name);
    pendingDisconnect.delete(name);

    pushEvent({
      type: 'delete',
      username: name,
      game: a.game,
    });

    broadcast({
      type: 'delete',
      username: name,
    });

    scheduleSave();

    res.json({ ok: true });
  });

  // ---------- API: test webhook ----------

  app.post('/api/test-webhook', (req, res) => {
    if (!cfg.discordWebhook) {
      return bad(res, 400, 'webhook_not_configured');
    }

    notify({
      title: '✅ sean TrackStat: webhook hoạt động',
    });

    res.json({ ok: true });
  });

  // ---------- API: debug ----------

  app.get('/api/debug', (req, res) => {
    if (!cfg.debugEnabled) {
      return res.status(403).json({
        error: 'debug_disabled',
      });
    }

    const rt = diag.responseTime;
    const now = Date.now();

    let online = 0;

    for (const a of accounts.values()) {
      if (a.status === 'online') online++;
    }

    const readStatus = {};

    for (const g of GAMES) {
      readStatus[g] = {};

      for (const k of READ_KEYS[g]) {
        readStatus[g][k] = {
          ...diag.readStatus[g][k],
        };
      }
    }

    res.json({
      version: VERSION,
      loaderVersion: LOADER_VERSION,
      now,
      uptimeMs: now - bootAt,

      accounts: {
        total: accounts.size,
        online,
        disconnect: accounts.size - online,
      },

      lastHeartbeatAt: diag.lastIngestAt,

      lastHeartbeatAgoMs: diag.lastIngestAt
        ? now - diag.lastIngestAt
        : null,

      heartbeats: diag.heartbeats,

      lastHeartbeatByGame: {
        ...diag.lastIngestByGame,
      },

      responseTime: {
        count: rt.count,
        avgMs: rt.count
          ? Number((rt.total / rt.count).toFixed(2))
          : 0,
        lastMs: Number(rt.last.toFixed(2)),
        maxMs: Number(rt.max.toFixed(2)),
      },

      rejections: {
        ...diag.rejections,
      },

      rejectionRecent: diag.rejectionRecent.slice(-20),

      webhook: {
        configured: !!cfg.discordWebhook,
        pending: queue.length,
        sending,
        sent: diag.webhooksSent,
        failed: diag.webhooksFailed,
        retries: diag.webhookRetries,
        dropped: diag.webhookQueueDropped,
      },

      dedupe: {
        dedupedDrops: diag.dedupedDrops,
        seenEntries: seen.size,
      },

      readStatus,

      loaderVersions: {
        ...diag.loaderVersions,
      },

      wsClients: wss ? wss.clients.size : 0,
      wsConnections: diag.wsConnections,
      wsAuthFails: diag.wsAuthFails,
      rateLimitHits: diag.rateLimitHits,
      spikeFiltered: diag.spikeFiltered,
      dropAccepted: diag.dropAccepted,
      hopCount: diag.hopCount,

      thumbnail: {
        ...diag.thumbnail,
      },

      memoryMb: Number(
        (process.memoryUsage().rss / 1048576).toFixed(1)
      ),
    });
  });

  // ---------- API 404 ----------

  app.use('/api', (req, res) => {
    res.status(404).json({
      error: 'not_found',
    });
  });

  // ==========================================
  // STATIC DASHBOARD — FRONTEND Ở THƯ MỤC GỐC
  // ==========================================

  const frontendDir = __dirname;

  // Chỉ cho phép truy cập các file giao diện.
  // Không public toàn bộ thư mục gốc để tránh lộ file server,
  // loader, package, snapshot hoặc file cấu hình.
  const frontendFiles = {
    '/app.js': 'app.js',
    '/chart.js': 'chart.js',
    '/i18n.js': 'i18n.js',
    '/reconnect.js': 'reconnect.js',
    '/styles.css': 'styles.css',
    '/favicon.svg': 'favicon.svg',
  };

  // Trang dashboard chính.
  app.get('/', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-cache');

    res.sendFile(
      path.join(frontendDir, 'index.html'),
      (err) => {
        if (err) next(err);
      }
    );
  });

  // Các tài nguyên frontend được cho phép.
  for (const [route, filename] of Object.entries(frontendFiles)) {
    app.get(route, (req, res, next) => {
      res.sendFile(
        path.join(frontendDir, filename),
        (err) => {
          if (err) next(err);
        }
      );
    });
  }

  // ---------- 404 cho các đường dẫn khác ----------

  app.use((req, res) => {
    res.status(404).json({
      error: 'not_found',
    });
  });

  // ---------- HTTP error handler ----------

  app.use((err, req, res, next) => {
    if (!err) return next();

    if (err.type === 'entity.too.large') {
      recordReject('payload_too_large');

      return res.status(413).json({
        error: 'payload_too_large',
      });
    }

    if (
      err.type === 'entity.parse.failed' ||
      err instanceof SyntaxError
    ) {
      recordReject('invalid_json');

      return res.status(400).json({
        error: 'invalid_json',
      });
    }

    // Ghi thông tin lỗi để tìm nguyên nhân,
    // không ghi request body hoặc API key.
    console.error('[http] error:', {
      name: err.name || 'Error',
      code: err.code || '',
      message: err.message || '',
      path: req.path,
    });

    if (!res.headersSent) {
      res.status(500).json({
        error: 'server_error',
      });
    }
  });

  // ---------- WebSocket ----------

  const server = http.createServer(app);

  wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024,
  });

  server.on('upgrade', (req, socket, head) => {
    const pathname = (req.url || '/').split('?')[0];

    if (pathname !== '/' && pathname !== '/ws') {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    diag.wsConnections++;

    ws.authed = false;
    ws.isAlive = true;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('error', () => {});

    let fails = 0;

    ws.on('message', (raw) => {
      if (ws.authed) return;

      let m;

      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }

      if (m && m.type === 'auth' && safeEqual(m.key, cfg.viewKey)) {
        ws.authed = true;
        sendJson(ws, buildSnapshot());
      } else {
        diag.wsAuthFails++;
        fails++;

        if (fails >= 3) {
          try {
            ws.close(1008, 'Unauthorized');
          } catch {}
        }
      }
    });

    const authTimer = setTimeout(() => {
      if (!ws.authed) {
        try {
          ws.close(1008, 'Unauthorized');
        } catch {}
      }
    }, 5000);

    ws.on('close', () => {
      clearTimeout(authTimer);
    });
  });

  wsPingTimer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        try {
          ws.terminate();
        } catch {}

        continue;
      }

      ws.isAlive = false;

      try {
        ws.ping();
      } catch {}
    }
  }, 30000);

  if (wsPingTimer.unref) {
    wsPingTimer.unref();
  }

  // ---------- periodic loops ----------

  const tCheck = setInterval(() => {
    const now = Date.now();
    const lost = [];

    for (const a of accounts.values()) {
      if (
        a.status === 'online' &&
        now > (a.graceUntil || 0) &&
        now - Math.max(a.lastSeen, bootAt) > cfg.disconnectTimeoutMs
      ) {
        a.status = 'disconnect';
        a.ratePerHour = {};

        samples.delete(a.username);
        dirty.set(a.username, a);
        lost.push(a.username);

        pendingDisconnect.set(a.username, a);

        pushEvent({
          type: 'disconnect',
          username: a.username,
          game: a.game,
        });
      }
    }

    if (!lost.length) return;

    broadcast({
      type: 'disconnect',
      names: lost,
    });

    scheduleDisconnectFlush();
    scheduleSave();
  }, cfg.checkIntervalMs);

  const tBroadcast = setInterval(() => {
    if (!dirty.size) return;

    const list = [...dirty.values()];

    dirty.clear();

    broadcast({
      type: 'updates',
      accounts: list,
    });
  }, cfg.broadcastMs);

  const tHistory = setInterval(() => {
    const sum = (game, key) => {
      let total = 0;

      for (const a of accounts.values()) {
        if (a.game === game && a.status === 'online') {
          total += (a.ratePerHour && a.ratePerHour[key]) || 0;
        }
      }

      return total;
    };

    const point = {
      t: Date.now(),
      bf: sum('bloxfruits', 'beli'),
      ps99: sum('ps99', 'gems'),
    };

    history.push(point);

    if (history.length > cfg.historyPoints) {
      history.splice(0, history.length - cfg.historyPoints);
    }

    broadcast({
      type: 'history',
      point,
    });
  }, cfg.historyIntervalMs);

  const tClean = setInterval(() => {
    const now = Date.now();

    for (const [k, exp] of seen) {
      if (exp <= now) seen.delete(k);
    }

    if (seen.size > cfg.seenMax) {
      const overflow = seen.size - cfg.seenMax;
      let i = 0;

      for (const k of seen.keys()) {
        seen.delete(k);

        if (++i >= overflow) break;
      }
    }

    for (const [id, c] of thumbCache) {
      if (c.exp <= now) thumbCache.delete(id);
    }
  }, 60000);

  if (tClean.unref) {
    tClean.unref();
  }

  timers.push(
    tCheck,
    tBroadcast,
    tHistory,
    tClean
  );

  // Load snapshot sau khi khởi tạo các thành phần cần thiết.
  loadSnapshot();

  // ---------- lifecycle ----------

  function listen(port = cfg.port) {
    return new Promise((resolve, reject) => {
      const onError = (e) => reject(e);

      server.once('error', onError);

      server.listen(port, '0.0.0.0', () => {
        server.removeListener('error', onError);

        const addr = server.address();

        resolve({
          port: addr.port,
          url: `http://127.0.0.1:${addr.port}`,
        });
      });
    });
  }

  let stopped = false;

  async function stop() {
    if (stopped) return;

    stopped = true;

    for (const t of timers) {
      clearInterval(t);
    }

    clearInterval(wsPingTimer);
    clearTimeout(flushTimer);
    clearTimeout(saveTimer);

    for (const ws of wss.clients) {
      try {
        ws.terminate();
      } catch {}
    }

    await new Promise((resolve) => {
      try {
        wss.close(() => resolve());
      } catch {
        resolve();
      }
    });

    await new Promise((resolve) => {
      server.close(() => resolve());

      if (server.closeAllConnections) {
        server.closeAllConnections();
      }
    });

    saveSnapshotSync();
  }

  return {
    app,
    server,
    wss,
    cfg,
    diag,

    state: {
      accounts,
      samples,
      seen,
      queue,
      history,
      events,
      dirty,
    },

    listen,
    stop,
    buildSnapshot,
    serializeSnapshot,
  };
}

// ---------- startup ----------

if (require.main === module) {
  require('dotenv').config();

  const cfg = loadConfig();

  if (
    !cfg.ingestKey ||
    !cfg.viewKey ||
    cfg.ingestKey === cfg.viewKey
  ) {
    console.error(
      'Thiếu INGEST_KEY / VIEW_KEY trong .env (hai key phải khác nhau).'
    );

    process.exit(1);
  }

  if (
    cfg.ingestKey.length < 16 ||
    cfg.viewKey.length < 16
  ) {
    console.warn(
      '[security] Nên dùng key dài từ 16 ký tự trở lên.'
    );
  }

  const tracker = createTracker(cfg);

  tracker
    .listen()
    .then(({ port }) => {
      console.log(
        `sean TrackStat v${VERSION} chạy ở cổng ${port}`
      );
    })
    .catch((e) => {
      console.error(
        'Không khởi động được server:',
        e.code || e.message
      );

      process.exit(1);
    });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      tracker
        .stop()
        .catch(() => {})
        .finally(() => process.exit(0));
    });
  }
}

module.exports = {
  createTracker,
  loadConfig,
  VERSION,
  LOADER_VERSION,
  GAMES,
  safeEqual,
};
