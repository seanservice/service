(function (global) {
  'use strict';

  function nextReconnectDelay(attempt, opts) {
    const o = opts || {};
    const baseMs = Number.isFinite(o.baseMs) ? o.baseMs : 1000;
    const maxMs = Number.isFinite(o.maxMs) ? o.maxMs : 30000;
    const jitterMs = Number.isFinite(o.jitterMs) ? o.jitterMs : 500;
    const n = Math.max(0, Number(attempt) || 0);
    const exp = Math.min(maxMs, baseMs * 2 ** Math.min(n, 12));
    return Math.round(exp + Math.random() * jitterMs);
  }

  class ReconnectController {
    constructor(connectFn, opts) {
      this.connectFn = connectFn;
      this.opts = { baseMs: 1000, maxMs: 30000, jitterMs: 500, ...(opts || {}) };
      this.attempt = 0;
      this.timer = null;
      this.stopped = false;
    }
    schedule() {
      this.cancel();
      if (this.stopped) return 0;
      const delay = nextReconnectDelay(this.attempt, this.opts);
      this.attempt++;
      this.timer = setTimeout(() => {
        this.timer = null;
        if (!this.stopped) this.connectFn();
      }, delay);
      return delay;
    }
    reset() {
      this.attempt = 0;
    }
    cancel() {
      clearTimeout(this.timer);
      this.timer = null;
    }
    stop() {
      this.stopped = true;
      this.cancel();
    }
  }

  const api = { nextReconnectDelay, ReconnectController };
  global.TrackStatReconnect = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
