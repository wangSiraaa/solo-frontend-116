// 纯频域核心（可在后台 Worker 中运行；不依赖 DOM）。
// 由前端 Worker 与 QA harness 共用，保证「真实浏览器」与「Node 抽查」同一套代码。
//
// 两套合规搬运做法：
//  - 所有权移交（transfer）：把底层字节缓冲控制权直接转交对端，零整块复制；
//    转手后原缓冲作废（length=0），前台只能用精简展示拷贝查点。
//  - 深拷贝保留（clone）：结构化复制传回数据，界面端保留不可变原始序列，
//    多路叠绘 + 逐格指针检索最便利，代价是复制耗时与双份内存。
//
// 竞态治理：每趟任务携带「单调序号」，只有序号最新的结果允许落到界面；
// 迟到的旧算结果一律丢弃（防旧算回盖）。

export const CORE_VERSION = 'hydr-spectrum-core/1';

// ---------- Hann 窗 ----------
const hannCache = new Map();
export function makeHann(n) {
  let w = hannCache.get(n);
  if (w) return w;
  w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  hannCache.set(n, w);
  return w;
}

// ---------- 迭代式基-2 FFT ----------
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

// ---------- Welch 单通道谱 ----------
// 返回精简的展开谱（magDb 数组，长度 half+1，Float32 便于传输）
export function channelSpectrum(samples, sampleRate, binSize) {
  const n = samples.length;
  if (binSize > n) binSize = 1 << Math.floor(Math.log2(n));
  const win = makeHann(binSize);
  const half = binSize >> 1;
  const hop = half;
  const frames = Math.max(1, Math.floor((n - binSize) / hop) + 1);

  let mean = 0;
  for (let i = 0; i < n; i++) mean += samples[i];
  mean /= n;

  let sumW = 0;
  for (let i = 0; i < binSize; i++) sumW += win[i];
  const ampScale = 2 / (sumW * frames);

  const acc = new Float64Array(half + 1);
  const re = new Float64Array(binSize);
  const im = new Float64Array(binSize);
  for (let f = 0; f < frames; f++) {
    const off = f * hop;
    for (let i = 0; i < binSize; i++) {
      re[i] = (samples[off + i] - mean) * win[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k <= half; k++) acc[k] += re[k] * re[k] + im[k] * im[k];
  }

  const amp = new Float64Array(half + 1);
  let maxAmp = 0;
  for (let k = 1; k <= half; k++) {
    const a = Math.sqrt(acc[k]) * ampScale;
    amp[k] = a;
    if (a > maxAmp) maxAmp = a;
  }
  const peakRef = maxAmp > 0 ? maxAmp : 1e-12;
  const magDb = new Float32Array(half + 1);
  const minDb = -100;
  for (let k = 0; k <= half; k++) {
    const db = 20 * Math.log10(Math.max(amp[k], peakRef * 1e-6) / peakRef);
    magDb[k] = db < minDb ? minDb : db;
  }
  return { amp, magDb, binSize, half, sampleRate, frames, df: sampleRate / binSize };
}

// ---------- 主峰标定（关注频带 + 三点抛物线插值） ----------
export function calibratePeak(spec, fLo, fHi) {
  const { amp, half, sampleRate, binSize } = spec;
  const df = sampleRate / binSize;
  const hiF = fHi == null ? sampleRate / 2 : fHi;
  const kLo = Math.max(1, Math.ceil(fLo / df));
  const kHi = Math.min(half - 1, Math.floor(hiF / df));
  let best = -1, bestAmp = -1;
  for (let k = kLo; k <= kHi; k++) {
    if (amp[k] > bestAmp) { bestAmp = amp[k]; best = k; }
  }
  if (best < 1) return { freqHz: 0, amp: 0, db: -Infinity, bin: 0, df };

  const y0 = Math.log(Math.max(amp[best - 1], 1e-18));
  const y1 = Math.log(Math.max(amp[best], 1e-18));
  const y2 = Math.log(Math.max(amp[best + 1], 1e-18));
  const denom = y0 - 2 * y1 + y2;
  let delta = denom !== 0 ? (0.5 * (y0 - y2)) / denom : 0;
  if (delta > 0.5) delta = 0.5;
  if (delta < -0.5) delta = -0.5;
  const freqHz = (best + delta) * df;
  const db = 20 * Math.log10(Math.max(bestAmp, 1e-18));
  return { freqHz, amp: bestAmp, db, bin: best, df };
}

// 一整套解谱：六通道谱 + 单通道主峰（主峰取特征通道）
export function solveBlock(signal, charChannel, fLo = 1.0, fHi = null, binSize = 2048) {
  const spectra = [];
  for (let ch = 0; ch < signal.data.length; ch++) {
    const spec = channelSpectrum(signal.data[ch], signal.sampleRate, binSize);
    const peak = ch === charChannel ? calibratePeak(spec, fLo, fHi) : null;
    spectra.push({ ch, magDb: spec.magDb, half: spec.half, df: spec.df, peak });
  }
  return { unitId: signal.unitId, spectra, charChannel };
}

export function solvePass(samples, sampleRate, fLo, fHi, binSize = 2048) {
  const spec = channelSpectrum(samples, sampleRate, binSize);
  const peak = calibratePeak(spec, fLo, fHi);
  return { spec, peak };
}
