(function (global) {
  'use strict';

  function formatCompact(v) {
    const n = Number(v) || 0;
    const abs = Math.abs(n);
    if (abs >= 1e9) return (n / 1e9).toFixed(abs >= 1e10 ? 0 : 1).replace(/\.0$/, '') + 'B';
    if (abs >= 1e6) return (n / 1e6).toFixed(abs >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
    if (abs >= 1e3) return (n / 1e3).toFixed(abs >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K';
    return String(Math.round(n));
  }

  function niceMax(v) {
    if (!(v > 0)) return 1;
    const exp = Math.pow(10, Math.floor(Math.log10(v)));
    const f = v / exp;
    const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
    return nice * exp;
  }

  class MiniLineChart {
    constructor(canvas, options) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.options = options || {};
      this.labels = [];
      this.series = [];
      this.emptyText = '';
      this.dpr = 1;
      this._onResize = () => this.draw();
      if (typeof ResizeObserver !== 'undefined') {
        this.observer = new ResizeObserver(this._onResize);
        this.observer.observe(canvas.parentElement || canvas);
      } else {
        window.addEventListener('resize', this._onResize);
      }
    }

    setData(data) {
      if (!data) return;
      if (Array.isArray(data.labels)) this.labels = data.labels;
      if (Array.isArray(data.series)) this.series = data.series;
      if (typeof data.emptyText === 'string') this.emptyText = data.emptyText;
      this.draw();
    }

    _fit() {
      const rect = this.canvas.getBoundingClientRect();
      const w = Math.max(0, Math.floor(rect.width));
      const h = Math.max(0, Math.floor(rect.height));
      if (!w || !h) return null;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
      }
      this.dpr = dpr;
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return { w, h };
    }

    draw() {
      const size = this._fit();
      if (!size) return;
      const { w, h } = size;
      const ctx = this.ctx;
      ctx.clearRect(0, 0, w, h);

      const visible = this.series.filter((s) => !s.hidden);
      const hasData = visible.some((s) => Array.isArray(s.values) && s.values.some((v) => Number(v) > 0));
      const len = this.labels.length;

      if (!len || !visible.length || !hasData) {
        ctx.fillStyle = '#64748b';
        ctx.font = '12px ui-sans-serif, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(this.emptyText || '', w / 2, h / 2);
        return;
      }

      const padL = 52;
      const padR = 52;
      const padT = 12;
      const padB = 22;
      const plotW = Math.max(10, w - padL - padR);
      const plotH = Math.max(10, h - padT - padB);

      const leftSeries = visible.filter((s) => s.axis !== 'right');
      const rightSeries = visible.filter((s) => s.axis === 'right');
      const maxOf = (arr) => arr.reduce((m, s) => Math.max(m, ...(s.values || []).map((v) => Number(v) || 0)), 0);
      const yLeftMax = niceMax(maxOf(leftSeries));
      const yRightMax = niceMax(maxOf(rightSeries));

      const xOf = (i) => padL + (len === 1 ? plotW / 2 : (plotW * i) / (len - 1));
      const yOf = (v, max) => padT + plotH - (Math.min(max, Math.max(0, Number(v) || 0)) / max) * plotH;

      // grid + y labels
      const gridColor = 'rgba(148,163,184,0.12)';
      ctx.lineWidth = 1;
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textBaseline = 'middle';
      for (let i = 0; i <= 4; i++) {
        const y = padT + (plotH * i) / 4;
        ctx.strokeStyle = gridColor;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
        const frac = 1 - i / 4;
        if (leftSeries.length) {
          ctx.fillStyle = leftSeries[0].color || '#22d3ee';
          ctx.textAlign = 'right';
          ctx.fillText(formatCompact(yLeftMax * frac), padL - 6, y);
        }
        if (rightSeries.length) {
          ctx.fillStyle = rightSeries[0].color || '#fbbf24';
          ctx.textAlign = 'left';
          ctx.fillText(formatCompact(yRightMax * frac), padL + plotW + 6, y);
        }
      }

      // x labels
      ctx.fillStyle = '#64748b';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      const ticks = Math.min(5, len);
      for (let i = 0; i < ticks; i++) {
        const idx = ticks === 1 ? 0 : Math.round((i * (len - 1)) / (ticks - 1));
        ctx.fillText(String(this.labels[idx] || ''), xOf(idx), padT + plotH + 6);
      }

      // lines
      for (const s of visible) {
        const max = s.axis === 'right' ? yRightMax : yLeftMax;
        ctx.strokeStyle = s.color || '#22d3ee';
        ctx.lineWidth = 2;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.beginPath();
        (s.values || []).forEach((v, i) => {
          const x = xOf(i);
          const y = yOf(v, max);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();

        // last point dot
        if (s.values && s.values.length) {
          const last = s.values[s.values.length - 1];
          const lx = xOf(s.values.length - 1);
          const ly = yOf(last, max);
          ctx.fillStyle = s.color || '#22d3ee';
          ctx.beginPath();
          ctx.arc(lx, ly, 2.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  }

  const api = { MiniLineChart, formatCompact, nextReconnectDelay: null };
  global.TrackStatChart = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
