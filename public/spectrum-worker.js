// 解谱线程：每台机组在后台线程持续完成六轨高频水压块的频域求解与主峰标定。
// 与界面主线彻底解耦：加窗频域变换不占用渲染线程。
//
// 消息协议（主线程 → 线程）：
//   { type:'load', unitId, rawBuffer, layout:'channel-major', sampleRate, points, channelCount }
//     - 所有权移交：rawBuffer(ArrayBuffer) 随消息转移，本线程独占持有；原主线程缓冲作废。
//   { type:'solve', jobId, unitId, mode:'transfer'|'clone', charChannel, binSize, passes, signal? }
//     - transfer：用本线程已独占的原始缓冲求解；把谱结果 Float32 缓冲转移回主线程（零复制）。
//     - clone：signal.channels 为结构化克隆而来的原始序列副本；结果结构化复制回主线程。
//   { type:'dispose', unitId }
//
// 消息协议（线程 → 主线程）：
//   { type:'ready' } / { type:'loaded', unitId }
//   { type:'result', jobId, unitId, mode, spectra, computeMs, transferred:bool }
//   { type:'error', jobId, message }

import { solveBlock, CORE_VERSION } from './spectrum-core.js';

// unitId -> { raw:Float64Array, channelCount, points, sampleRate }
const store = new Map();
let solved = 0;

function unitSignal(unitId) {
  const rec = store.get(unitId);
  if (!rec) return null;
  const { raw, channelCount, points, sampleRate } = rec;
  const data = [];
  for (let c = 0; c < channelCount; c++) {
    data.push(raw.subarray(c * points, (c + 1) * points));
  }
  return { unitId, sampleRate, points, data };
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'load') {
    const raw = new Float64Array(msg.rawBuffer);
    store.set(msg.unitId, {
      raw,
      channelCount: msg.channelCount,
      points: msg.points,
      sampleRate: msg.sampleRate,
    });
    self.postMessage({ type: 'loaded', unitId: msg.unitId });
    return;
  }

  if (msg.type === 'dispose') {
    store.delete(msg.unitId);
    return;
  }

  if (msg.type !== 'solve') return;

  const { jobId, unitId, mode, charChannel, binSize, passes } = msg;
  try {
    const t0 = performance.now();
    let signal;
    if (mode === 'transfer') {
      signal = unitSignal(unitId);
      if (!signal) throw new Error(`机组 ${unitId} 原始缓冲尚未移交到解谱线程`);
    } else {
      // 深拷贝：主线程结构化复制来的通道序列
      const points = msg.signal.points;
      const channels = msg.signal.channels.map((c) =>
        c instanceof Float64Array ? c : new Float64Array(c)
      );
      signal = { unitId, sampleRate: msg.signal.sampleRate, points, data: channels };
    }

    // 复现旧版「耗时偏长算谱任务」：同一任务重复解算 passes 遍。
    // 新版常规 passes=1；仅竞态复现场景 >1。
    const passCount = Math.max(1, passes || 1);
    let block = null;
    for (let i = 0; i < passCount; i++) {
      block = solveBlock(signal, charChannel, 1.0, null, binSize || 2048);
    }
    const computeMs = performance.now() - t0;
    solved += 1;

    const spectra = block.spectra.map((s) => ({
      ch: s.ch,
      half: s.half,
      df: s.df,
      peak: s.peak,
      magDb: s.magDb, // Float32Array
    }));

    if (mode === 'transfer') {
      // 所有权移交：把谱结果底层缓冲转移回主线程；原始信号缓冲仍留在本线程供续算
      const transfer = spectra.map((s) => s.magDb.buffer);
      self.postMessage(
        {
          type: 'result',
          jobId,
          unitId,
          mode,
          spectra,
          computeMs,
          solved,
          transferred: true,
          coreVersion: CORE_VERSION,
        },
        transfer
      );
    } else {
      // 深拷贝：结构化复制回主线程
      self.postMessage({
        type: 'result',
        jobId,
        unitId,
        mode,
        spectra,
        computeMs,
        solved,
        transferred: false,
        coreVersion: CORE_VERSION,
      });
    }
  } catch (err) {
    self.postMessage({ type: 'error', jobId, message: String(err && err.message ? err.message : err) });
  }
};

self.postMessage({ type: 'ready', coreVersion: CORE_VERSION });
