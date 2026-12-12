// 质检一路：真实浏览器。
// 复现两处痼疾：①渲染主线同步算谱卡死面板；②后台滞后旧算覆盖当前机组。
// 再证实改版后：前台点击毫无阻滞、疾切机组零回盖、主峰读数准确对应末选机组。
import { startServer, launch, instrumentPage, assert, assertClose, assertLt, assertGt, summarize } from './helpers.mjs';

const PEAK_TOL = 0.05;

async function newPage(browser, base) {
  const page = await browser.newPage();
  const resources = await instrumentPage(page);
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__wb && document.querySelectorAll('.unit-card').length > 0);
  return { page, resources };
}

async function clickSwitch(page, unitId) {
  const btn = await page.$(`.unit-switcher .btn[data-unit-id="${unitId}"]`);
  if (!btn) throw new Error('切换按钮不存在');
  await btn.click({ delay: 0 });
}

async function main() {
  const { base, close } = await startServer(0);
  const browser = await launch();
  console.log('══════ 质检一路：真实浏览器 ══════');

  // ─────────────────────────────────────────────
  console.log('\n【痼疾①】渲染主线同步算谱 → 面板卡死');
  // ─────────────────────────────────────────────
  {
    const { page } = await newPage(browser, base);
    await page.evaluate(() => window.__wb.openUnit(2));
    await page.waitForFunction(() => window.__wb.state().appliedCount > 0, null, { timeout: 8000 });
    await page.evaluate(() => { window.__wb.setAutoContinue(false); window.__wb.resetFrameStats(); });

    // 同步跑一段频域运算（复刻旧版放在渲染主线），测量帧间隔冻结
    const freezeMs = await page.evaluate(() => window.__wb.legacySyncFreeze(300));
    const fstats = await page.evaluate(() => window.__wb.frameStats());
    console.log(`  同步算谱耗时 ${freezeMs.toFixed(1)}ms，渲染主线最大帧间隔 ${fstats.maxGap.toFixed(1)}ms`);
    assertGt(freezeMs, 40, '同步算谱构成可观测的长任务');
    assertGt(fstats.maxGap, 40, '渲染主线被同步算谱卡死（帧间隔 > 40ms）');

    // 固定版：解谱在工作线程，前台保持响应（下面统一度量）
    await page.close();
  }

  // ─────────────────────────────────────────────
  console.log('\n【痼疾②】后台滞后旧算覆盖当前机组');
  // ─────────────────────────────────────────────
  {
    // 旧版对照：无序号/代次防护 → 迟到的 1 号慢任务盖掉 2 号
    const { page } = await newPage(browser, base);
    await page.evaluate(() => { window.__wb.setAutoContinue(false); window.__wb.setLegacyUnguarded(true); });
    await page.evaluate(() => window.__wb.openUnit(1)); // 1 号慢任务（~90ms）
    await page.evaluate(() => window.__wb.selectUnit(2)); // 立即切到 2 号快机组
    await page.waitForFunction(() => window.__wb.state().displayedUnitId === 2, null, { timeout: 4000 });
    await page.waitForTimeout(250); // 等 1 号慢任务迟到
    const legacy = await page.evaluate(() => ({ st: window.__wb.state(), peak: document.querySelector('#peakHz').textContent }));
    console.log(`  旧版：显示机组 ${legacy.st.displayedUnitId}，主峰 ${legacy.peak} Hz，回盖违规 ${legacy.st.overwriteViolations}`);
    assert(legacy.st.overwriteViolations >= 1, '旧版复现旧算回盖（非当前机组结果落屏）');
    assert(legacy.st.displayedUnitId === 1, '旧版当前界面被 1 号旧算覆盖');
    assertClose(Number(legacy.peak), 6.0, PEAK_TOL, '旧版误显示 1 号主峰（6.00 Hz）');
    await page.close();
  }

  {
    // 新版：单调序号 + 代次防护 → 旧算丢弃，落屏严格归属末选机组
    const { page } = await newPage(browser, base);
    await page.evaluate(() => { window.__wb.setAutoContinue(false); window.__wb.setLegacyUnguarded(false); });
    await page.evaluate(() => window.__wb.openUnit(1));
    await page.evaluate(() => window.__wb.selectUnit(2));
    await page.waitForFunction(() => window.__wb.state().displayedUnitId === 2, null, { timeout: 4000 });
    await page.waitForTimeout(300); // 等 1 号慢任务迟到并被丢弃
    const fixed = await page.evaluate(() => ({ st: window.__wb.state(), peak: document.querySelector('#peakHz').textContent }));
    console.log(`  新版：显示机组 ${fixed.st.displayedUnitId}，主峰 ${fixed.peak} Hz，丢弃旧算 ${fixed.st.droppedStale}，回盖违规 ${fixed.st.overwriteViolations}`);
    assert(fixed.st.overwriteViolations === 0, '新版零回盖（回盖违规 = 0）');
    assert(fixed.st.droppedStale >= 1, '迟到的旧算任务被识别并丢弃');
    assert(fixed.st.displayedUnitId === 2, '界面严格归属末选机组（2 号）');
    assertClose(Number(fixed.peak), 7.5, PEAK_TOL, '主峰读数准确对应末选机组（7.50 Hz）');
    await page.close();
  }

  // ─────────────────────────────────────────────
  console.log('\n【连切最高频】连换机组八趟，零回盖 + 主峰对应末选');
  // ─────────────────────────────────────────────
  {
    const { page } = await newPage(browser, base);
    await page.evaluate(() => window.__wb.openUnit(2));
    await page.waitForFunction(() => window.__wb.state().appliedCount > 0, null, { timeout: 8000 });
    // 关闭“等新结果”的持续解谱，以保证每次 selectUnit 后 here 的结果确定
    const seq = [1, 2, 3, 4, 5, 6, 2, 4];
    const expectedPeak = { 1: 6.0, 2: 7.5, 3: 9.0, 4: 10.5, 5: 12.0, 6: 13.5 };
    let maxErr = 0;
    for (const id of seq) {
      await clickSwitch(page, id);
    }
    const last = seq[seq.length - 1];
    await page.waitForFunction(
      (u) => { const s = window.__wb.state(); return s.displayedUnitId === u; },
      last,
      { timeout: 6000 }
    );
    await page.waitForTimeout(120);
    const st = await page.evaluate(() => ({ st: window.__wb.state(), peak: document.querySelector('#peakHz').textContent }));
    const peakVal = Number(st.peak);
    maxErr = Math.abs(peakVal - expectedPeak[last]);
    console.log(`  连切 ${seq.length} 趟后：显示 ${st.st.displayedUnitId} 号，主峰 ${st.peak} Hz，违规 ${st.st.overwriteViolations}`);
    assert(st.st.overwriteViolations === 0, '连切八趟全程零回盖');
    assert(st.st.displayedUnitId === last, `界面归属末选机组（${last} 号）`);
    assertLt(maxErr, PEAK_TOL, '主峰读数准确对应末选机组');
    await page.close();
  }

  // ─────────────────────────────────────────────
  console.log('\n【前台跟手】满载解谱 + 连切期间点击响应');
  // ─────────────────────────────────────────────
  {
    const { page } = await newPage(browser, base);
    await page.evaluate(() => window.__wb.openUnit(1)); // 1 号为满载慢任务
    await page.waitForFunction(() => window.__wb.state().appliedCount > 0, null, { timeout: 12000 });
    // 实测点击：真实点击切换按钮 40 次
    await page.evaluate(() => window.__wb.resetClickStats());
    const seq = [1, 2, 3, 4, 5, 6];
    for (let i = 0; i < 40; i++) {
      await clickSwitch(page, seq[i % seq.length]);
    }
    await page.waitForTimeout(150);
    const cs = await page.evaluate(() => window.__wb.clickStats());
    console.log(`  点击样本 ${cs.count}，p50 ${cs.p50.toFixed(2)}ms，p90 ${cs.p90.toFixed(2)}ms，max ${cs.max.toFixed(2)}ms`);
    assertGt(cs.count, 30, '采集到足量真实点击样本');
    assertLt(cs.p90, 15, '前台点击响应九十分位 < 15ms');
    await page.close();
  }

  // ─────────────────────────────────────────────
  console.log('\n【读数准确】逐机组主峰标定核对');
  // ─────────────────────────────────────────────
  {
    const { page } = await newPage(browser, base);
    const expectedPeak = { 1: 6.0, 2: 7.5, 3: 9.0, 4: 10.5, 5: 12.0, 6: 13.5 };
    await page.evaluate(() => window.__wb.setAutoContinue(false));
    await page.evaluate(() => window.__wb.openUnit(2)); // 建立单机页与切换器
    await page.waitForFunction(() => window.__wb.state().displayedUnitId === 2, null, { timeout: 8000 });
    let allOk = true;
    for (const [idStr, exp] of Object.entries(expectedPeak)) {
      const id = Number(idStr);
      await page.evaluate((u) => window.__wb.selectUnit(u), id);
      await page.waitForFunction(
        (u) => { const s = window.__wb.state(); return s.displayedUnitId === u; },
        id,
        { timeout: 12000 }
      );
      const peak = await page.evaluate(() => Number(document.querySelector('#peakHz').textContent));
      const disp = await page.evaluate(() => window.__wb.state().displayedUnitId);
      const err = Math.abs(peak - exp);
      if (err >= PEAK_TOL || disp !== id) allOk = false;
      console.log(`  ${id} 号：显示机组 ${disp}，主峰 ${peak.toFixed(2)} Hz（期望 ${exp}，误差 ${err.toFixed(3)}）`);
    }
    assert(allOk, '六台机组主峰标定均准确对应各自涡带频率');
    await page.close();
  }

  // ─────────────────────────────────────────────
  console.log('\n【两套合规搬运】所有权移交 / 深拷贝保留 均正确');
  // ─────────────────────────────────────────────
  {
    const { page } = await newPage(browser, base);
    await page.evaluate(() => window.__wb.setAutoContinue(false));
    // 所有权移交：底层缓冲转手后原缓冲作废，但仍可用精简展示拷贝查点
    await page.evaluate(() => { window.__wb.setMode('transfer'); window.__wb.openUnit(2); });
    await page.waitForFunction(() => window.__wb.state().displayedUnitId === 2, null, { timeout: 8000 });
    const tr = await page.evaluate(() => ({
      peak: Number(document.querySelector('#peakHz').textContent),
      sample: window.__wb.displaySample(2, 4, 100),
      loaded: window.__wb.loadedUnits(),
      rawMain: window.__wb.rawMainBytes(2),
    }));
    assertClose(tr.peak, 7.5, PEAK_TOL, '所有权移交：主峰正确');
    assert(Number.isFinite(tr.sample), '所有权移交后仍可用精简展示拷贝指针查点');
    assert(tr.rawMain === 0, '所有权移交后主线程不再持有整块原始缓冲（零复制）');

    // 深拷贝保留：主线程保留不可变原始序列，结果结构化复制
    await page.evaluate(() => window.__wb.setMode('clone'));
    await page.evaluate(() => window.__wb.selectUnit(3));
    await page.waitForFunction(() => window.__wb.state().displayedUnitId === 3, null, { timeout: 8000 });
    const cl = await page.evaluate(() => ({
      peak: Number(document.querySelector('#peakHz').textContent),
      badge: document.querySelector('#transferBadge').textContent,
      rawMain: window.__wb.rawMainBytes(3),
    }));
    assertClose(cl.peak, 9.0, PEAK_TOL, '深拷贝保留：主峰正确');
    assert(cl.rawMain > 0, '深拷贝保留：主线程持有不可变原始序列');
    assert(/深拷贝/.test(cl.badge), '深拷贝保留：界面标注结构化复制');
    await page.close();
  }

  await browser.close();
  await close();
  summarize();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
