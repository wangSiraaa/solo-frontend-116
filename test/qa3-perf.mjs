// 质检三路：首屏与性能。
// 覆盖：冷开只列机组总览卡；点开单机页懒加载解谱线程与绘图包；
//       首屏传载 ≤ 116KB；连换机组八趟释放完毕、堆内存增量 ≤ 11MB；
//       面板点击响应九十分位 < 15ms。
import { startServer, launch, instrumentPage, assert, assertLt, summarize } from './helpers.mjs';

async function main() {
  const { base, close } = await startServer(0);
  const browser = await launch();
  console.log('══════ 质检三路：首屏与性能 ══════');

  // ─────────────────────────────────────────────
  console.log('\n【冷开首屏】只列总览卡 + 传载限额 116KB');
  // ─────────────────────────────────────────────
  {
    const page = await browser.newPage();
    const resources = await instrumentPage(page);
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__wb && document.querySelectorAll('.unit-card').length > 0);

    const coldReqs = resources.slice();
    const coldBytes = coldReqs.reduce((a, r) => a + (r.len || 0), 0);
    const byType = {};
    for (const r of coldReqs) byType[r.type] = (byType[r.type] || 0) + (r.len || 0);

    console.log('  冷开资源：');
    for (const r of coldReqs) {
      console.log(`    [${r.type}] ${(r.len / 1024).toFixed(1)}KB  ${r.url.replace(base, '')}`);
    }
    console.log(`  首屏传载合计 ${(coldBytes / 1024).toFixed(1)}KB`);

    const cards = await page.$$eval('.unit-card .uc-name', (els) => els.map((e) => e.textContent));
    assert(cards.length === 6, '冷开仅渲染 6 张机组总览卡');
    assert(await page.$('#detailView[hidden]') !== null, '冷开不显示单机解谱页');

    // 懒加载：冷开阶段不应加载解谱线程与绘图包
    const coldUrls = coldReqs.map((r) => r.url);
    assert(!coldUrls.some((u) => u.includes('spectrum-worker')), '冷开未加载解谱线程（懒加载）');
    assert(!coldUrls.some((u) => u.includes('chart.js')), '冷开未加载波形绘图包（懒加载）');
    assertLt(coldBytes, 116 * 1024, '首屏传载 < 116KB');

    // ─────────────────────────────────────────────
    console.log('\n【点开单机页 → 懒加载解谱线程 + 绘图包】');
    // ─────────────────────────────────────────────
    await page.evaluate(() => window.__wb.openUnit(2));
    await page.waitForFunction(() => window.__wb.state().appliedCount > 0, null, { timeout: 8000 });
    const lazyUrls = resources.slice(coldReqs.length).map((r) => r.url);
    assert(lazyUrls.some((u) => u.includes('spectrum-worker')), '打开单机页后懒加载解谱线程');
    assert(lazyUrls.some((u) => u.includes('chart.js')), '打开单机页后懒加载波形绘图包');
    assert(await page.evaluate(() => window.__wb.state().chartLoaded), '绘图包实例化成功');

    await page.close();
  }

  // ─────────────────────────────────────────────
  console.log('\n【连换机组八趟：释放完毕 + 堆内存增量 ≤ 11MB】');
  // ─────────────────────────────────────────────
  {
    const page = await browser.newPage();
    await instrumentPage(page);
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__wb && document.querySelectorAll('.unit-card').length > 0);
    await page.evaluate(() => window.__wb.openUnit(2));
    await page.waitForFunction(() => window.__wb.state().appliedCount > 0, null, { timeout: 8000 });

    // 预热：让线程/绘图包/展示拷贝各就位
    await page.evaluate(() => { if (window.__wb.gc()) window.__wb.gc(); });
    await page.waitForTimeout(250);
    const heap0 = await page.evaluate(() => window.__wb.heap());
    assert(heap0 != null, '可读取 JS 堆用量（performance.memory）');

    const seq = [1, 2, 3, 4, 5, 6, 2, 3];
    for (const id of seq) {
      const btn = await page.$(`.unit-switcher .btn[data-unit-id="${id}"]`);
      if (btn) await btn.click({ delay: 0 });
      else await page.evaluate((u) => window.__wb.selectUnit(u), id);
      await page.waitForTimeout(160);
    }
    // 停稳后强制回收
    await page.evaluate(() => window.__wb.setAutoContinue(false));
    await page.waitForTimeout(120);
    await page.evaluate(() => { if (window.__wb.gc()) window.__wb.gc(); });
    await page.waitForTimeout(300);
    await page.evaluate(() => { if (window.__wb.gc()) window.__wb.gc(); });
    await page.waitForTimeout(200);

    const heap1 = await page.evaluate(() => window.__wb.heap());
    const deltaMB = (heap1 - heap0) / (1024 * 1024);
    console.log(`  堆内存：起始 ${(heap0 / 1048576).toFixed(2)}MB → 结束 ${(heap1 / 1048576).toFixed(2)}MB，增量 ${deltaMB.toFixed(2)}MB`);
    assertLt(Math.abs(deltaMB), 11, '连换八趟堆内存增量 < 11MB（无泄漏、运行态释放完毕）');

    // 连换后依旧严格归属末选机组
    const last = seq[seq.length - 1];
    await page.evaluate((u) => window.__wb.selectUnit(u), last);
    await page.waitForFunction(
      (u) => window.__wb.state().displayedUnitId === u,
      last,
      { timeout: 6000 }
    );
    const st = await page.evaluate(() => window.__wb.state());
    assert(st.overwriteViolations === 0, '连换八趟后仍零回盖');

    await page.close();
  }

  // ─────────────────────────────────────────────
  console.log('\n【面板点击响应九十分位 < 15ms（满载解谱下）】');
  // ─────────────────────────────────────────────
  {
    const page = await browser.newPage();
    await instrumentPage(page);
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__wb && document.querySelectorAll('.unit-card').length > 0);
    await page.evaluate(() => window.__wb.openUnit(1)); // 满载慢任务
    await page.waitForFunction(() => window.__wb.state().appliedCount > 0, null, { timeout: 15000 });
    await page.evaluate(() => window.__wb.resetClickStats());

    const seq = [1, 2, 3, 4, 5, 6];
    for (let i = 0; i < 60; i++) {
      const id = seq[i % seq.length];
      const btn = await page.$(`.unit-switcher .btn[data-unit-id="${id}"]`);
      await btn.click({ delay: 0 });
    }
    await page.waitForTimeout(200);
    const cs = await page.evaluate(() => window.__wb.clickStats());
    console.log(`  点击样本 ${cs.count}，p50 ${cs.p50.toFixed(2)}ms，p90 ${cs.p90.toFixed(2)}ms，max ${cs.max.toFixed(2)}ms`);
    assert(cs.count >= 50, '采集到足量点击样本');
    assertLt(cs.p90, 15, '点击响应九十分位 < 15ms');

    await page.close();
  }

  await browser.close();
  await close();
  summarize();
}

main().catch((e) => { console.error(e); process.exit(1); });
