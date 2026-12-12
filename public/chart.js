// 波形绘图包（懒加载）：单机解谱页打开后才动态 import。
// 纯 canvas 2D，支持六轨叠绘 + 逐格指针检索（peek）。
// 绘图包本身不持有原始采样序列的引用，只接收精简谱数据与展示拷贝。

export class SpectrumChart {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.series = []; // [{ch, label, magDb, df, color, visible}]
    this.peak = null; // {freqHz, amp, db}
    this.hover = null; // {x, y, freq, vals:[{label,db}]}
    this._raf = null;
    this._bindHover();
    this._resize();
    this._onResize = () => this._resize();
    window.addEventListener('resize', this._onResize);
  }

  _resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = this.canvas.getBoundingClientRect();
    const cssW = Math.max(320, rect.width || 920);
    const cssH = 340;
    this.canvas.width = Math.floor(cssW * dpr);
    this.canvas.height = Math.floor(cssH * dpr);
    this.canvas.style.height = cssH + 'px';
    this.dpr = dpr;
    this.cssW = cssW;
    this.cssH = cssH;
    this.pad = { l: 48, r: 14, t: 18, b: 30 };
    this.draw();
  }

  setSeries(series) {
    this.series = series;
    this.draw();
  }

  setPeak(peak) {
    this.peak = peak;
    this.draw();
  }

  _bindHover() {
    const move = (ev) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = (ev.clientX - rect.left);
      const y = (ev.clientY - rect.top);
      this._updateHover(x, y);
    };
    this.canvas.addEventListener('mousemove', move);
    this.canvas.addEventListener('mouseleave', () => { this.hover = null; this.draw(); });
  }

  // 逐格指针检索：在 x 位置查各轨 dB 值
  _updateHover(x, y) {
    const { pad } = this;
    const plotW = this.cssW - pad.l - pad.r;
    const plotH = this.cssH - pad.t - pad.b;
    if (x < pad.l || x > pad.l + plotW || !this.series.length) {
      this.hover = null;
      this.draw();
      return;
    }
    const maxFreq = this.series[0].df * (this.series[0].magDb.length - 1);
    const freq = ((x - pad.l) / plotW) * maxFreq;
    const vals = this.series.map((s) => {
      const k = Math.max(0, Math.min(s.magDb.length - 1, Math.round(freq / s.df)));
      return { label: s.label, db: s.magDb[k], color: s.color };
    });
    this.hover = { x, y, freq, vals };
    this.draw();
  }

  draw() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      this._render();
    });
  }

  _render() {
    const ctx = this.ctx;
    const dpr = this.dpr || 1;
    const { pad } = this;
    const W = this.cssW, H = this.cssH;
    const plotW = W - pad.l - pad.r;
    const plotH = H - pad.t - pad.b;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, W, H);

    // 背景
    ctx.fillStyle = '#0e1520';
    ctx.fillRect(pad.l, pad.t, plotW, plotH);

    if (this.series.length) {
      const first = this.series[0];
      const maxFreq = first.df * (first.magDb.length - 1);
      // 只显示到 Nyquist 的一个关注段（0..maxFreq）
      const yMin = -100, yMax = 3;
      const xOf = (f) => pad.l + (f / maxFreq) * plotW;
      const yOf = (db) => pad.t + (1 - (db - yMin) / (yMax - yMin)) * plotH;

      // 网格
      ctx.strokeStyle = 'rgba(36,48,63,.8)';
      ctx.lineWidth = 1;
      ctx.fillStyle = '#5b6f88';
      ctx.font = '11px ui-monospace, monospace';
      for (let db = 0; db >= -100; db -= 20) {
        const y = yOf(db);
        ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + plotW, y); ctx.stroke();
        ctx.fillText(`${db}`, 8, y + 4);
      }
      const fStep = maxFreq > 600 ? 200 : maxFreq > 200 ? 100 : 50;
      for (let f = 0; f <= maxFreq; f += fStep) {
        const x = xOf(f);
        ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + plotH); ctx.stroke();
        ctx.fillText(`${f}`, x - 10, H - 10);
      }
      ctx.fillStyle = '#8194ab';
      ctx.fillText('Hz', pad.l + plotW - 10, H - 10);
      ctx.fillText('dB', 8, pad.t - 6);

      // 六轨叠绘
      for (const s of this.series) {
        ctx.beginPath();
        ctx.strokeStyle = s.color;
        ctx.lineWidth = s.emphasis ? 2 : 1;
        ctx.globalAlpha = s.emphasis ? 1 : 0.75;
        const n = s.magDb.length;
        for (let k = 0; k < n; k++) {
          const x = xOf(k * s.df);
          const y = yOf(s.magDb[k]);
          if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      // 主峰标线
      if (this.peak && this.peak.freqHz) {
        const px = xOf(this.peak.freqHz);
        ctx.strokeStyle = '#38d39f';
        ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(px, pad.t); ctx.lineTo(px, pad.t + plotH); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#38d39f';
        ctx.font = '600 12px ui-monospace, monospace';
        ctx.fillText(`主峰 ${this.peak.freqHz.toFixed(2)} Hz`, Math.min(px + 6, pad.l + plotW - 120), pad.t + 14);
      }
    } else {
      ctx.fillStyle = '#5b6f88';
      ctx.font = '13px system-ui';
      ctx.fillText('等待解谱数据…', pad.l + 16, pad.t + 24);
    }

    // 逐格指针检索
    if (this.hover) {
      const { x, y, freq, vals } = this.hover;
      ctx.strokeStyle = 'rgba(90,169,255,.5)';
      ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + plotH); ctx.stroke();
      const bw = 150, bh = 20 + vals.length * 16;
      let bx = x + 12, by = Math.max(pad.t + 6, y - bh / 2);
      if (bx + bw > pad.l + plotW) bx = x - bw - 12;
      ctx.fillStyle = 'rgba(19,26,36,.95)';
      ctx.strokeStyle = '#24303f';
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 6);
      ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#dce6f2';
      ctx.font = '11px ui-monospace, monospace';
      ctx.fillText(`f=${freq.toFixed(1)} Hz`, bx + 8, by + 14);
      vals.forEach((v, i) => {
        ctx.fillStyle = v.color;
        ctx.fillText(`${v.label} ${v.db.toFixed(1)} dB`, bx + 8, by + 30 + i * 16);
      });
    }

    ctx.restore();
  }

  destroy() {
    window.removeEventListener('resize', this._onResize);
    if (this._raf) cancelAnimationFrame(this._raf);
  }
}
