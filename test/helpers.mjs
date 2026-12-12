// QA 辅助：起服务、起浏览器、装载度量、资源统计、断言。
import { createServer } from '../server/index.js';
import { launchBrowser } from './browser-launcher.mjs';

let passCount = 0;
let failCount = 0;
const failures = [];

export function assert(cond, msg) {
  if (cond) {
    passCount++;
    console.log(`  \x1b[32m✓\x1b[0m ${msg}`);
  } else {
    failCount++;
    failures.push(msg);
    console.log(`  \x1b[31m✗ ${msg}\x1b[0m`);
  }
  return !!cond;
}

export function assertClose(actual, expected, tol, msg) {
  const ok = Number.isFinite(actual) && Math.abs(actual - expected) <= tol;
  return assert(ok, `${msg} (实际 ${fmt(actual)} / 期望 ${fmt(expected)} ±${tol})`);
}

export function assertLt(actual, bound, msg) {
  const ok = Number.isFinite(actual) && actual < bound;
  return assert(ok, `${msg} (实际 ${fmt(actual)} < ${fmt(bound)})`);
}

export function assertGt(actual, bound, msg) {
  const ok = Number.isFinite(actual) && actual > bound;
  return assert(ok, `${msg} (实际 ${fmt(actual)} > ${fmt(bound)})`);
}

function fmt(n) {
  if (typeof n !== 'number') return String(n);
  return Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(2);
}

export async function startServer(port = 0) {
  const server = createServer();
  await new Promise((resolve) => server.listen(port, resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;
  return {
    server,
    base,
    close: () => new Promise((r) => server.close(r)),
  };
}

export async function launch() {
  return launchBrowser({
    args: [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--js-flags=--expose-gc',
      '--enable-precise-memory-info',
    ],
  });
}

// 在页面上安装资源与渲染主线度量（必须在导航前）
export async function instrumentPage(page) {
  const resources = [];
  page.on('requestfinished', async (req) => {
    try {
      const res = await req.response();
      if (!res) return;
      const h = res.headers();
      const len = Number(h['content-length'] || 0);
      resources.push({ url: req.url(), type: req.resourceType(), len });
    } catch {}
  });

  // 注入点击间隔度量（捕获阶段，记录队列延迟）
  await page.addInitScript(() => {
    window.__clicks = [];
    document.addEventListener(
      'click',
      (ev) => {
        if (!ev.isTrusted) return;
        const lat = performance.now() - ev.timeStamp;
        if (lat >= 0 && lat < 5000) window.__clicks.push(lat);
      },
      true
    );
  });
  return resources;
}

export function summarize() {
  const total = passCount + failCount;
  console.log('\n──────────────────────────────────────');
  if (failCount === 0) {
    console.log(`\x1b[32m全部通过：${passCount}/${total} 项断言\x1b[0m`);
  } else {
    console.log(`\x1b[31m失败 ${failCount} / ${total} 项\x1b[0m`);
    for (const f of failures) console.log('  - ' + f);
    process.exitCode = 1;
  }
  return failCount === 0;
}
