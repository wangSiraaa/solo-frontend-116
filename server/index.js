// 本地单机自启工作台后端（零依赖，仅用 Node 标准库）。
// 职责：
//  - 静态托管 public/（工作台）与 src/（业务若干源）；
//  - 开服当场合成各机组六通道高频水压块（固定公式）；
//  - 提供机组总览 / 单机信号（懒加载）/ 停机复核 API；
//  - 首屏 116KB 限额的“守护”由测试度量，不做服务端裁剪欺骗。

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UNITS, findUnit, SAMPLE_RATE, POINTS, CHANNELS, CHARACTERISTIC_CHANNEL } from './units.js';
import { synthesizeUnit, buildDisplayCopy } from './signal.js';
import { StopReviewBackend } from './stopreview.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

// 开服当场：合成各机组信号（仅内部持有原始 Float64，用于派发展示拷贝）
const SIGNALS = new Map();
for (const u of UNITS) SIGNALS.set(u.id, synthesizeUnit(u));

const backend = new StopReviewBackend(UNITS);

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function unitOverview(u) {
  return {
    id: u.id,
    name: u.name,
    short: u.short,
    location: u.location,
    f0Hz: u.f0Hz,
    computePasses: u.computePasses,
  };
}

// 单机信号元数据 + 精简展示拷贝（Float32 降采样，前台指针查点用，小体积）。
function signalMeta(unit) {
  const sig = SIGNALS.get(unit.id);
  const disp = buildDisplayCopy(sig);
  return {
    unitId: unit.id,
    sampleRate: sig.sampleRate,
    points: sig.points,
    channelCount: sig.channelCount,
    characteristicChannel: CHARACTERISTIC_CHANNEL,
    computePasses: unit.computePasses,
    expectedPeakHz: unit.f0Hz,
    channels: CHANNELS,
    displayPoints: disp[0].length,
    display: disp.map((f) => Buffer.from(f.buffer, f.byteOffset, f.byteLength).toString('base64')),
    rawUrl: `/api/units/${unit.id}/raw`,
  };
}

// 原始高频水压块（通道主序 Float64 小端连续），二进制直传，便于零拷贝移交。
function rawSignalBuffer(unit) {
  const sig = SIGNALS.get(unit.id);
  const { points, channelCount } = sig;
  const total = points * channelCount;
  const buf = Buffer.allocUnsafe(total * 8);
  let off = 0;
  for (let c = 0; c < channelCount; c++) {
    const arr = sig.data[c];
    for (let i = 0; i < points; i++) {
      buf.writeDoubleLE(arr[i], off);
      off += 8;
    }
  }
  return buf;
}

async function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  if (rel.includes('..')) return sendJson(res, 400, { error: 'bad path' });
  const full = path.join(PUBLIC, rel);
  if (!full.startsWith(PUBLIC)) return sendJson(res, 400, { error: 'bad path' });
  try {
    const st = await stat(full);
    if (!st.isFile()) throw new Error('not file');
    const buf = await readFile(full);
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  } catch {
    sendJson(res, 404, { error: 'not found' });
  }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 2 * 1024 * 1024) throw new Error('body too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;
    try {
      // ---- API ----
      if (p === '/api/units' && req.method === 'GET') {
        return sendJson(res, 200, {
          units: UNITS.map(unitOverview),
          sampleRate: SAMPLE_RATE,
          points: POINTS,
          channelCount: CHANNELS.length,
          channels: CHANNELS,
          characteristicChannel: CHARACTERISTIC_CHANNEL,
          coreVersion: 'hydr-spectrum-core/1',
        });
      }

      const sigMatch = p.match(/^\/api\/units\/(\d+)\/signal$/);
      if (sigMatch && req.method === 'GET') {
        const u = findUnit(sigMatch[1]);
        if (!u) return sendJson(res, 404, { error: 'no such unit' });
        return sendJson(res, 200, signalMeta(u));
      }

      const rawMatch = p.match(/^\/api\/units\/(\d+)\/raw$/);
      if (rawMatch && req.method === 'GET') {
        const u = findUnit(rawMatch[1]);
        if (!u) return sendJson(res, 404, { error: 'no such unit' });
        const buf = rawSignalBuffer(u);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        });
        return res.end(buf);
      }

      // 服务端参考主峰（用于交叉核对；真实解读谱仍在前台线程）
      const chMatch = p.match(/^\/api\/units\/(\d+)\/channels$/);
      if (chMatch && req.method === 'GET') {
        const u = findUnit(chMatch[1]);
        if (!u) return sendJson(res, 404, { error: 'no such unit' });
        return sendJson(res, 200, { unitId: u.id, f0Hz: u.f0Hz });
      }

      const stMatch = p.match(/^\/api\/units\/(\d+)\/review$/);
      if (stMatch && req.method === 'GET') {
        const s = backend.status(stMatch[1]);
        if (!s) return sendJson(res, 404, { error: 'no such unit' });
        return sendJson(res, 200, s);
      }

      const bumpMatch = p.match(/^\/api\/units\/(\d+)\/review\/bump$/);
      if (bumpMatch && req.method === 'POST') {
        const r = backend.bumpRevision(bumpMatch[1]);
        if (!r) return sendJson(res, 404, { error: 'no such unit' });
        return sendJson(res, 200, r);
      }

      const subMatch = p.match(/^\/api\/units\/(\d+)\/review\/submit$/);
      if (subMatch && req.method === 'POST') {
        const body = await readBody(req);
        const r = backend.submit(subMatch[1], body);
        return sendJson(res, r.ok ? 201 : 409, r);
      }

      const archMatch = p.match(/^\/api\/units\/(\d+)\/review\/archive$/);
      if (archMatch && req.method === 'GET') {
        const a = backend.archived(archMatch[1]);
        if (!a) return sendJson(res, 404, { error: 'no such unit' });
        return sendJson(res, 200, { unitId: Number(archMatch[1]), tickets: a });
      }

      // 运维控制（QA 用）：调整班组人力
      const mpMatch = p.match(/^\/api\/units\/(\d+)\/review\/manpower$/);
      if (mpMatch && req.method === 'POST') {
        const body = await readBody(req);
        const r = backend.setManpower(mpMatch[1], body.manpower);
        if (!r) return sendJson(res, 404, { error: 'no such unit' });
        return sendJson(res, 200, r);
      }

      // 运维控制（QA 用）：开关防汛保供禁停令
      const ordMatch = p.match(/^\/api\/units\/(\d+)\/review\/order$/);
      if (ordMatch && req.method === 'POST') {
        const body = await readBody(req);
        const r = backend.setOrder(ordMatch[1], body.active, body.reason);
        if (!r) return sendJson(res, 404, { error: 'no such unit' });
        return sendJson(res, 200, r);
      }

      if (p === '/api/health') return sendJson(res, 200, { ok: true });

      // ---- 静态资源 ----
      if (req.method === 'GET') return serveStatic(req, res, p);

      sendJson(res, 405, { error: 'method not allowed' });
    } catch (err) {
      sendJson(res, 500, { error: String(err && err.message ? err.message : err) });
    }
  });
  // 关闭时优雅释放
  server.on('close', () => {});
  return server;
}

export { backend, SIGNALS };

// 直接运行时自启
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.env.PORT || 4173);
  createServer().listen(port, () => {
    console.log(`水压脉动解谱工作台 http://localhost:${port}`);
  });
}
