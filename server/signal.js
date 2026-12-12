// 开服即用的高频水压信号合成（固定公式，可复现，无随机状态的隐式依赖）。
// 每个通道 = 恒压偏置 + 涡带低频主峰 + 二阶谐波 + 叶片通过高频 + 双频噪声。
// 全部采用确定性公式；seed 仅用于噪声相位偏置，保证多机组之间波形可区分。

import { SAMPLE_RATE, POINTS, CHANNELS } from './units.js';

function seededUnit(seed) {
  // 纯函数：返回 [0,1) 的确定性伪随机序列
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function channelProfile(unit, chIndex) {
  // 各通道对主峰的增益/相位偏置，制造真实的六轨差异
  const gain = [1.0, 0.78, 0.62, 0.55, 1.25, 0.9][chIndex];
  const phase = (chIndex * 0.7) + (unit.id * 0.31);
  return { gain, phase };
}

// 合成单台机组六通道 Float64 波形（POINTS × 6）
export function synthesizeUnit(unit) {
  const n = POINTS;
  const rate = SAMPLE_RATE;
  const f0 = unit.f0Hz;
  const blade = 18 * f0 + 4.0; // 叶片通过频率（导叶数×涡带）附近的复合高频
  const rnd = seededUnit(unit.seed);

  // 预生成两个低频噪声分量频率与相位（确定性）
  const noise1 = { f: 0.37 + (unit.id * 0.013), p: rnd() * Math.PI * 2, a: 0.06 };
  const noise2 = { f: 1.91 + (unit.id * 0.007), p: rnd() * Math.PI * 2, a: 0.045 };

  const data = [];
  for (let ch = 0; ch < CHANNELS.length; ch++) {
    const { gain, phase } = channelProfile(unit, ch);
    const arr = new Float64Array(n);
    const bias = 100 + ch * 3.5; // 恒压偏置（相对脉动幅值很小，避免直流淹没交流）
    const f0amp = 5.0 * gain;
    const f1amp = 1.8 * gain;
    const bladeAmp = 0.9 * gain;
    const bladeF = blade + ch * 11.0;
    for (let i = 0; i < n; i++) {
      const t = i / rate;
      const v =
        bias +
        f0amp * Math.sin(2 * Math.PI * f0 * t + phase) +
        f1amp * Math.sin(2 * Math.PI * (2 * f0) * t + phase * 1.7) +
        bladeAmp * Math.sin(2 * Math.PI * bladeF * t + phase * 0.5) +
        noise1.a * Math.sin(2 * Math.PI * noise1.f * t + noise1.p) +
        noise2.a * Math.sin(2 * Math.PI * noise2.f * t + noise2.p);
      arr[i] = v;
    }
    data.push(arr);
  }
  return {
    unitId: unit.id,
    sampleRate: rate,
    points: n,
    channelCount: CHANNELS.length,
    f0Hz: f0,
    data,
  };
}

// 精简展示拷贝：降采样波形。所有权移交后原缓冲作废，前台据此查点。
export const DISPLAY_POINTS = 512;

export function buildDisplayCopy(signal) {
  const { data, points } = signal;
  const dp = DISPLAY_POINTS;
  const stride = points / dp;
  const out = [];
  for (let ch = 0; ch < data.length; ch++) {
    const src = data[ch];
    const tmp = new Float32Array(dp);
    for (let i = 0; i < dp; i++) {
      const start = Math.floor(i * stride);
      const end = Math.min(points, Math.floor((i + 1) * stride));
      let s = 0;
      for (let j = start; j < end; j++) s += src[j];
      tmp[i] = s / Math.max(1, end - start);
    }
    out.push(tmp);
  }
  return out;
}
