// 浏览器启动辅助：在无 root、缺系统库的环境下，用本地解压的库路径启动 Chromium。
import { chromium } from 'playwright';

const LIB_PATH = process.env.CHROME_LIB_PATH ||
  '/tmp/chrome-libs/usr/lib/aarch64-linux-gnu:/tmp/chrome-libs/lib/aarch64-linux-gnu';

export function launchBrowser(opts = {}) {
  const prev = process.env.LD_LIBRARY_PATH || '';
  process.env.LD_LIBRARY_PATH = prev ? `${LIB_PATH}:${prev}` : LIB_PATH;
  return chromium.launch({
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    ...opts,
  });
}
