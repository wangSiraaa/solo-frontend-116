// 一键跑完三路质检：真实浏览器复现与修复验证、停机复核后端、首屏与性能。
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const suites = [
  ['质检一路 · 真实浏览器', 'qa1-browser.mjs'],
  ['质检二路 · 停机复核后端', 'qa2-backend.mjs'],
  ['质检三路 · 首屏与性能', 'qa3-perf.mjs'],
];

function run(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, file)], { stdio: 'inherit' });
    child.on('exit', (code) => resolve(code || 0));
  });
}

let failed = 0;
for (const [label, file] of suites) {
  console.log(`\n\n████████ ${label} ████████`);
  const code = await run(file);
  if (code !== 0) failed++;
}

console.log('\n══════════════════════════════════════');
if (failed === 0) console.log('\x1b[32m三路质检全部通过 ✔\x1b[0m');
else console.log(`\x1b[31m${failed} 路质检未通过\x1b[0m`);
process.exit(failed === 0 ? 0 : 1);
