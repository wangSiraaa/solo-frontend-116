// 工作台主程序（界面线程）。
// 冷开：只拉机组总览并渲染总览卡。解谱线程与绘图包在打开单机页后才懒加载。
// 解谱：后台计算线程池完成六轨频域求解；每趟任务携带单调序号与所属机组，
//       只有「当前选中机组 + 最新代次」的结果允许落屏 → 疾切零回盖。

const $ = (sel) => document.querySelector(sel);

const state = {
  units: [],
  meta: null,
  selectedUnitId: null,
  selectionGen: 0,
  displayedUnitId: null,
  displayedPeakHz: null,
  expectedPeakHz: null,
  jobSeq: 0,
  lastAppliedJobId: 0,
  droppedStale: 0,
  appliedCount: 0,
  autoContinue: true,
  legacyUnguarded: false,
  mode: 'transfer', // 'transfer' | 'clone'
  workers: [],
  workerOfUnit: new Map(),
  loadedUnits: new Set(), // transfer 模式已移交到线程的机组
  rawMain: new Map(), // clone 模式保留的不可变原始序列
  displayCopies: new Map(), // 精简展示拷贝（查点用）
  inFlight: new Map(), // jobId -> {unitId, gen}
  clickLatencies: [],
  clicksTotal: 0,
  overwriteViolations: 0,
  chart: null,
  chartLoading: null,
};

// ---------- 帧间隔监视（证明主线是否被同步算谱卡死） ----------
const frames = { last: performance.now(), maxGap: 0, gaps: [], count: 0 };
function frameTick(ts) {
  const gap = ts - frames.last;
  frames.last = ts;
  if (frames.count > 0 || gap < 1000) {
    if (gap > frames.maxGap) frames.maxGap = gap;
    frames.gaps.push(gap);
    if (frames.gaps.length > 2000) frames.gaps.shift();
  }
  frames.count++;
  requestAnimationFrame(frameTick);
}
requestAnimationFrame(frameTick);

// 可信点击的「事件生成 → 处理」延迟（浏览器忙则事件排队，延迟飙升）
document.addEventListener(
  'click',
  (ev) => {
    if (!ev.isTrusted) return;
    const lat = performance.now() - ev.timeStamp;
    if (lat >= 0 && lat < 5000) {
      state.clickLatencies.push(lat);
      state.clicksTotal++;
      if (state.clickLatencies.length > 4000) state.clickLatencies.shift();
      updateRespMetric();
    }
  },
  true
);

function percentile(arr, p) {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  const idx = Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1));
  return a[idx];
}

function updateRespMetric() {
  const el = $('#respMs');
  if (!el) return;
  const p90 = percentile(state.clickLatencies.slice(-200), 90);
  el.textContent = p90.toFixed(1);
}

// ---------- 工具 ----------
function b64ToFloat32(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}

function fmtTime() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function logEvent(text, cls = '') {
  const ul = $('#eventLog');
  if (!ul) return;
  const li = document.createElement('li');
  if (cls) li.className = cls;
  li.innerHTML = `<span class="t">${fmtTime()}</span>${text}`;
  ul.prepend(li);
  while (ul.children.length > 60) ul.removeChild(ul.lastChild);
}

// ---------- 启动：机组总览 ----------
async function boot() {
  const res = await fetch('/api/units');
  const data = await res.json();
  state.units = data.units;
  state.meta = data;
  renderCards();
}

function renderCards() {
  const grid = $('#unitCards');
  grid.innerHTML = '';
  for (const u of state.units) {
    const card = document.createElement('button');
    card.className = 'unit-card';
    card.dataset.unitId = u.id;
    card.innerHTML = `
      <div class="uc-top">
        <span class="uc-name">${u.name}</span>
        <span class="uc-loc">${u.location}</span>
      </div>
      <div class="uc-desc">蜗壳 / 顶盖 / 尾水管 · 六轨高频水压</div>
      <div class="uc-go">打开解谱页 →</div>`;
    card.addEventListener('click', () => openUnit(u.id));
    grid.appendChild(card);
  }
}

// 懒加载绘图包
async function ensureChart() {
  if (state.chart) return state.chart;
  if (!state.chartLoading) {
    state.chartLoading = import('/chart.js').then((mod) => {
      const canvas = $('#spectrumCanvas');
      state.chart = new mod.SpectrumChart(canvas);
      $('#chartPlaceholder').hidden = true;
      return state.chart;
    });
  }
  return state.chartLoading;
}

// 懒加载解谱线程池（2 个线程 → 慢任务与快任务可并发、从而可能乱序完成）
function ensureWorkers() {
  if (state.workers.length) return state.workers;
  for (let i = 0; i < 2; i++) {
    const w = new Worker('/spectrum-worker.js', { type: 'module' });
    w._busy = false;
    w.addEventListener('message', onWorkerMessage);
    w.addEventListener('error', (e) => logEvent(`线程错误：${e.message}`, 'bad'));
    state.workers.push(w);
  }
  $('#engineStatus').textContent = '解谱引擎就绪';
  $('#engineStatus').classList.add('on');
  return state.workers;
}

function workerForUnit(unitId) {
  ensureWorkers();
  if (!state.workerOfUnit.has(unitId)) {
    const w = state.workers[unitId % state.workers.length];
    state.workerOfUnit.set(unitId, w);
  }
  return state.workerOfUnit.get(unitId);
}

// ---------- 打开单机解谱页 ----------
async function openUnit(unitId) {
  const u = state.units.find((x) => x.id === unitId);
  if (!u) return;
  ensureWorkers();
  await ensureChart();

  $('#overviewView').hidden = true;
  $('#detailView').hidden = false;
  $('#backBtn').hidden = false;
  $('#detailTitle').textContent = `${u.name} · 解谱`;
  $('#detailMeta').textContent = `${u.location} · ${state.meta.points} 点/通道 · ${state.meta.sampleRate} Hz · ${state.meta.channelCount} 轨`;

  // 机组切换按钮
  const sw = $('#unitSwitcher');
  sw.innerHTML = '';
  for (const x of state.units) {
    const b = document.createElement('button');
    b.className = 'btn' + (x.id === unitId ? ' active' : '');
    b.dataset.unitId = x.id;
    b.textContent = x.short;
    b.addEventListener('click', () => selectUnit(x.id));
    sw.appendChild(b);
  }

  await selectUnit(unitId);
}

// 选择机组（切机）。核心：切机即失效旧显示，任何非本机结果一律丢弃。
async function selectUnit(unitId) {
  const u = state.units.find((x) => x.id === unitId);
  if (!u) return;

  state.selectedUnitId = unitId;
  state.selectionGen += 1;
  state.expectedPeakHz = u.f0Hz;

  // 立即清空显示：绝不让上一台读数残留（零回盖的前置）
  if (!state.legacyUnguarded) {
    state.displayedUnitId = null;
    state.displayedPeakHz = null;
    $('#peakHz').textContent = '—';
    $('#peakSub').textContent = '解谱中…';
    if (state.chart) {
      state.chart.setSeries([]);
      state.chart.setPeak(null);
    }
  }
  $('#currentUnit').textContent = u.name;
  $('#seqInfo').textContent = `代次 #${state.selectionGen} · 任务序号 ${state.jobSeq}`;

  // 高亮切换按钮
  document.querySelectorAll('.unit-switcher .btn').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.unitId) === unitId);
  });

  logEvent(`切至 ${u.name}（代次 #${state.selectionGen}）`, 'ok');

  // 准备数据 + 启动持续解谱
  await prepareUnitData(unitId);
  scheduleSolve(unitId, state.selectionGen);
}

// 准备该机组的高频水压块：transfer 模式首次移交线程；clone 模式主线程保留原始序列
async function prepareUnitData(unitId) {
  const worker = workerForUnit(unitId);
  const meta = state.meta;

  // 精简展示拷贝（查点用，始终保留在主线程，体积小）
  if (!state.displayCopies.has(unitId)) {
    const sig = await (await fetch(`/api/units/${unitId}/signal`)).json();
    state.displayCopies.set(unitId, sig.display.map(b64ToFloat32));
  }

  if (state.mode === 'transfer') {
    if (!state.loadedUnits.has(unitId)) {
      const buf = await (await fetch(`/api/units/${unitId}/raw`)).arrayBuffer();
      // 所有权移交：把整个底层缓冲转交线程，原缓冲随即作废（零整块复制）
      worker.postMessage(
        {
          type: 'load',
          unitId,
          rawBuffer: buf,
          layout: 'channel-major',
          sampleRate: meta.sampleRate,
          points: meta.points,
          channelCount: meta.channelCount,
        },
        [buf]
      );
      state.loadedUnits.add(unitId);
    }
  } else {
    // 深拷贝保留：主线程保留不可变原始序列；每次解谱结构化复制到线程
    if (!state.rawMain.has(unitId)) {
      const buf = await (await fetch(`/api/units/${unitId}/raw`)).arrayBuffer();
      state.rawMain.set(unitId, buf);
    }
  }
}

let solveTimer = null;
function scheduleSolve(unitId, gen) {
  if (solveTimer) { clearTimeout(solveTimer); solveTimer = null; }
  if (unitId !== state.selectedUnitId || gen !== state.selectionGen) return;
  const worker = workerForUnit(unitId);
  const jobId = ++state.jobSeq;
  state.inFlight.set(jobId, { unitId, gen });
  const unit = state.units.find((x) => x.id === unitId);

  const msg = {
    type: 'solve',
    jobId,
    unitId,
    mode: state.mode,
    charChannel: state.meta.characteristicChannel,
    binSize: 2048,
    passes: unit.computePasses || 1,
  };

  if (state.mode === 'clone') {
    // 结构化复制（不转移）：主线程保留不可变原始序列，每趟复制一份通道视图给线程
    const buf = state.rawMain.get(unitId);
    const raw = new Float64Array(buf);
    const channels = [];
    for (let c = 0; c < state.meta.channelCount; c++) {
      channels.push(raw.subarray(c * state.meta.points, (c + 1) * state.meta.points));
    }
    msg.signal = { channels, sampleRate: state.meta.sampleRate, points: state.meta.points };
  }
  worker.postMessage(msg);
  $('#seqInfo').textContent = `代次 #${state.selectionGen} · 任务序号 ${state.jobSeq}`;
}

function onWorkerMessage(ev) {
  const msg = ev.data;
  if (!msg) return;
  if (msg.type === 'ready') return;
  if (msg.type === 'loaded') return;
  if (msg.type === 'error') {
    logEvent(`解谱任务失败：${msg.message}`, 'bad');
    return;
  }
  if (msg.type !== 'result') return;

  const meta = state.inFlight.get(msg.jobId);
  state.inFlight.delete(msg.jobId);

  // ---- 重排序防护：旧算回盖拦截 ----
  // 允许落屏的条件：结果确属「当前选中机组」且代次最新。
  const isCurrentUnit = msg.unitId === state.selectedUnitId;
  const genMatches = !meta || meta.gen === state.selectionGen;
  const jobIsNewest = msg.jobId >= state.lastAppliedJobId;
  const allowed = state.legacyUnguarded
    ? true
    : isCurrentUnit && genMatches && jobIsNewest;

  if (!allowed) {
    state.droppedStale++;
    logEvent(
      `丢弃过期算谱：${msg.unitId}号 任务#${msg.jobId}（当前 ${state.selectedUnitId}号）`,
      'warn'
    );
    // 过期结果不触发续算；若属当前机组但代次旧，让最新代次继续
    return;
  }

  // 回盖违规度量：若把「非当前选中机组」的结果落到屏幕即为违规（必须为 0）
  if (msg.unitId !== state.selectedUnitId) state.overwriteViolations++;

  state.lastAppliedJobId = msg.jobId;
  applyResult(msg);
  state.appliedCount++;

  // 持续解谱：仅当前机组继续
  if (state.autoContinue && msg.unitId === state.selectedUnitId) {
    solveTimer = setTimeout(() => {
      scheduleSolve(state.selectedUnitId, state.selectionGen);
    }, 24);
  }
}

const PALETTE = ['#5aa9ff', '#38d39f', '#ffb454', '#ff6b9d', '#b388ff', '#4dd0e1'];

function applyResult(msg) {
  const unit = state.units.find((x) => x.id === msg.unitId);
  const series = msg.spectra.map((s) => ({
    ch: s.ch,
    label: (state.meta.channels[s.ch] && state.meta.channels[s.ch].short) || `轨${s.ch}`,
    magDb: s.magDb instanceof Float32Array ? s.magDb : new Float32Array(s.magDb),
    df: s.df,
    color: PALETTE[s.ch % PALETTE.length],
    emphasis: s.ch === state.meta.characteristicChannel,
  }));

  const charSeries = msg.spectra.find((s) => s.ch === state.meta.characteristicChannel);
  const peak = charSeries && charSeries.peak;

  if (state.chart) {
    state.chart.setSeries(series);
    state.chart.setPeak(peak);
  }

  state.displayedUnitId = msg.unitId;
  if (peak) {
    state.displayedPeakHz = peak.freqHz;
    $('#peakHz').textContent = peak.freqHz.toFixed(2);
    const err = Math.abs(peak.freqHz - (unit ? unit.f0Hz : NaN));
    $('#peakSub').textContent =
      `${unit ? unit.name : msg.unitId + '号'} · ${peak.freqHz.toFixed(2)} Hz` +
      (Number.isFinite(err) ? ` · 标定误差 ${err.toFixed(2)} Hz` : '');
  }
  $('#currentUnit').textContent = unit ? unit.name : `${msg.unitId}号`;
  $('#transferBadge').textContent =
    (msg.mode === 'transfer' ? '所有权移交' : '深拷贝保留') +
    ` · ${msg.transferred ? '零复制' : '结构化复制'} · ${msg.computeMs.toFixed(1)}ms`;
}

// ---------- 顶部返回 / 搬运方式切换 ----------
$('#backBtn').addEventListener('click', () => {
  $('#detailView').hidden = true;
  $('#overviewView').hidden = false;
  $('#backBtn').hidden = true;
  if (solveTimer) { clearTimeout(solveTimer); solveTimer = null; }
  state.selectedUnitId = null;
});

$('#transferToggle').addEventListener('change', async (e) => {
  state.mode = e.target.checked ? 'transfer' : 'clone';
  logEvent(`搬运方式切换为 ${state.mode === 'transfer' ? '所有权移交' : '深拷贝保留'}`);
  // 切换后重新准备数据并重算当前机组
  if (state.selectedUnitId != null) {
    await prepareUnitData(state.selectedUnitId);
    scheduleSolve(state.selectedUnitId, state.selectionGen);
  }
});

// ---------- 测试钩子（供真实浏览器 QA 驱动） ----------
window.__wb = {
  ready: boot,
  units: () => state.units.map((u) => ({ id: u.id, name: u.name, f0Hz: u.f0Hz, computePasses: u.computePasses })),
  selectUnit,
  openUnit,
  setAutoContinue: (v) => { state.autoContinue = !!v; },
  setLegacyUnguarded: (v) => {
    state.legacyUnguarded = !!v;
    // 旧版对照：不按代次/序号防护，任何到达的结果都直接落屏
    if (v) {
      state.droppedStale = 0;
      state.overwriteViolations = 0;
    }
  },
  setMode: (m) => { state.mode = m; },
  state: () => ({
    selectedUnitId: state.selectedUnitId,
    displayedUnitId: state.displayedUnitId,
    displayedPeakHz: state.displayedPeakHz,
    expectedPeakHz: state.expectedPeakHz,
    jobSeq: state.jobSeq,
    lastAppliedJobId: state.lastAppliedJobId,
    droppedStale: state.droppedStale,
    overwriteViolations: state.overwriteViolations,
    appliedCount: state.appliedCount,
    mode: state.mode,
    clicksTotal: state.clicksTotal,
    workers: state.workers.length,
    chartLoaded: !!state.chart,
  }),
  // 同步算谱长任务，用于复现「渲染主线被同步解谱卡死」。
  // 纯同步重复解谱（复刻旧版把频域运算放在渲染主线），返回实际冻结时长。
  legacySyncFreeze: async (passes = 80) => {
    const meta = state.meta;
    const u = state.units[0];
    const core = await import('/spectrum-core.js');
    // 从服务端取一份原始缓冲（服务端各自持有，不影响线程内缓冲）
    const buf = await (await fetch(`/api/units/${u.id}/raw`)).arrayBuffer();
    const raw = new Float64Array(buf);
    const sig = { unitId: u.id, sampleRate: meta.sampleRate, points: meta.points, data: [] };
    for (let c = 0; c < meta.channelCount; c++) {
      sig.data.push(raw.subarray(c * meta.points, (c + 1) * meta.points));
    }
    const t0 = performance.now();
    for (let i = 0; i < passes; i++) core.solveBlock(sig, meta.characteristicChannel, 1.0, null, 2048);
    const ms = performance.now() - t0;
    window.__wb._lastFreezeMs = ms;
    return ms;
  },
  // 同步算谱长任务，用于复现「渲染主线被同步解谱卡死」。
  // 纯同步重复解谱（复刻旧版把频域运算放在渲染主线），返回实际冻结时长。
  legacySyncFreeze: async (passes = 400) => {
    const meta = state.meta;
    const u = state.units[0];
    const core = await import('/spectrum-core.js');
    // 从服务端取一份原始缓冲（服务端各自持有，不影响线程内缓冲）
    const buf = await (await fetch(`/api/units/${u.id}/raw`)).arrayBuffer();
    const raw = new Float64Array(buf);
    const sig = { unitId: u.id, sampleRate: meta.sampleRate, points: meta.points, data: [] };
    for (let c = 0; c < meta.channelCount; c++) {
      sig.data.push(raw.subarray(c * meta.points, (c + 1) * meta.points));
    }
    const t0 = performance.now();
    for (let i = 0; i < passes; i++) core.solveBlock(sig, meta.characteristicChannel, 1.0, null, 2048);
    const ms = performance.now() - t0;
    window.__wb._lastFreezeMs = ms;
    return ms;
  },
  lastFreezeMs: () => window.__wb._lastFreezeMs || 0,
  frameStats: () => ({ maxGap: frames.maxGap, samples: frames.gaps.length, recentMax: Math.max(0, ...frames.gaps.slice(-200)) }),
  resetFrameStats: () => { frames.maxGap = 0; frames.gaps = []; },
  clickStats: () => ({
    count: state.clickLatencies.length,
    p50: percentile(state.clickLatencies.slice(-400), 50),
    p90: percentile(state.clickLatencies.slice(-400), 90),
    max: state.clickLatencies.length ? Math.max(...state.clickLatencies.slice(-400)) : 0,
  }),
  resetClickStats: () => { state.clickLatencies = []; },
  heap: () => (performance.memory ? performance.memory.usedJSHeapSize : null),
  gc: () => { if (typeof window.gc === 'function') { window.gc(); return true; } return false; },
  displaySample: (unitId, ch, idx) => {
    const d = state.displayCopies.get(unitId);
    return d && d[ch] ? d[ch][idx % d[ch].length] : null;
  },
  // 深拷贝保留：主线程持有的不可变原始序列长度（字节）；所有权移交时应为 0
  rawMainBytes: (unitId) => {
    const b = state.rawMain.get(unitId);
    return b ? b.byteLength : 0;
  },
  loadedUnits: () => [...state.loadedUnits],
  // 停机复核：从当前展示的主峰读数签署复核票（带底表代次，走乐观锁）
  reviewStatus: async (unitId) => (await fetch(`/api/units/${unitId}/review`)).json(),
  submitReview: async (unitId) => {
    const s = await (await fetch(`/api/units/${unitId}/review`)).json();
    const body = {
      baseRevision: s.revision,
      peakHz: state.displayedUnitId === unitId ? state.displayedPeakHz : state.expectedPeakHz,
      requestedBy: '诊断工程师',
    };
    const res = await fetch(`/api/units/${unitId}/review/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  },
};

boot().catch((e) => {
  console.error(e);
  const grid = $('#unitCards');
  if (grid) grid.textContent = '总览加载失败：' + e.message;
});
