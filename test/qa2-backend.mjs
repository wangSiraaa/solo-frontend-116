// 质检二路：停机复核后端（纯后端，经 HTTP API 走通全流程）。
// 覆盖：监测簿换版、过期底表滞读、防汛禁停拦截、班组人力清零、邻机正常通过、
//       头版归档单永远冻结不可修改。
import { startServer, assert, summarize } from './helpers.mjs';

async function api(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, body: json };
}

async function main() {
  const { base, close } = await startServer(0);
  console.log('══════ 质检二路：停机复核后端 ══════');

  // ─────────────────────────────────────────────
  console.log('\n【监测簿换版 + 过期底表滞读】');
  // ─────────────────────────────────────────────
  {
    // 2 号初始 revision=1，签头版单
    const r1 = await api(base, 'POST', '/api/units/2/review/submit', { baseRevision: 1, peakHz: 7.5 });
    assert(r1.status === 201 && r1.body.ok, '2 号机组凭代次 #1 成功签署头版复核票');
    const firstTicketId = r1.body.ticket.ticketId;

    // 监测簿换版 → revision=2
    const bump = await api(base, 'POST', '/api/units/2/review/bump');
    assert(bump.status === 200 && bump.body.revision === 2, '监测簿换版推进至代次 #2');

    // 用过期底表（rev1）再签 → 拒绝
    const stale = await api(base, 'POST', '/api/units/2/review/submit', { baseRevision: 1, peakHz: 7.5 });
    assert(stale.status === 409 && stale.body.code === 'STALE_BASE_REVISION', '过期底表滞读被拒绝（STALE_BASE_REVISION）');
    assert(stale.body.currentRevision === 2, '拒绝时回传当前监测簿代次');

    // 换版后凭新代次再签 → 成功
    const r2 = await api(base, 'POST', '/api/units/2/review/submit', { baseRevision: 2, peakHz: 7.5 });
    assert(r2.status === 201 && r2.body.ok, '同一机组随监测簿换版可再签新票');
    assert(r2.body.ticket.ticketId !== firstTicketId, '新票与新代次对应不同票据号');

    // 归档：两张都在，且头版单冻结
    const arch = await api(base, 'GET', '/api/units/2/review/archive');
    assert(arch.status === 200 && arch.body.tickets.length === 2, '归档簿同时保留头版与新签单据');
    assert(arch.body.tickets[0].ticketId === firstTicketId, '头版单据仍在档案且序号未变');
  }

  // ─────────────────────────────────────────────
  console.log('\n【防汛保供禁停令拦截】');
  // ─────────────────────────────────────────────
  {
    const st = await api(base, 'GET', '/api/units/1/review');
    assert(st.body.order.active === true, '1 号机组处于防汛保供禁停令下');
    const sub = await api(base, 'POST', '/api/units/1/review/submit', { baseRevision: 1, peakHz: 6.0 });
    assert(sub.status === 409 && sub.body.code === 'FLOOD_CONTROL_HOLD', '禁停令生效立即否决停机复核');
    const arch = await api(base, 'GET', '/api/units/1/review/archive');
    assert(arch.body.tickets.length === 0, '被否决的单据不进入归档');
  }

  // ─────────────────────────────────────────────
  console.log('\n【班组人力清零】');
  // ─────────────────────────────────────────────
  {
    const mp = await api(base, 'POST', '/api/units/2/review/manpower', { manpower: 0 });
    assert(mp.status === 200 && mp.body.manpower === 0, '2 号检修班组可用人力清零');
    const cur = await api(base, 'GET', '/api/units/2/review');
    const sub = await api(base, 'POST', '/api/units/2/review/submit', { baseRevision: cur.body.revision, peakHz: 7.5 });
    assert(sub.status === 409 && sub.body.code === 'MANPOWER_EXHAUSTED', '人力耗尽立即否决立项');
  }

  // ─────────────────────────────────────────────
  console.log('\n【邻机正常通过】');
  // ─────────────────────────────────────────────
  {
    const st = await api(base, 'GET', '/api/units/3/review');
    assert(st.body.order.active === false && st.body.manpower > 0, '3 号机组无保供禁令且人力富余');
    const sub = await api(base, 'POST', '/api/units/3/review/submit', { baseRevision: st.body.revision, peakHz: 9.0 });
    assert(sub.status === 201 && sub.body.ok, '邻机（无禁令 + 人力富余）照常立项通过');
    assert(sub.body.ticket.peakHz === 9.0, '邻机票据记录正确主峰记号');
  }

  // ─────────────────────────────────────────────
  console.log('\n【头版归档单冻结】');
  // ─────────────────────────────────────────────
  {
    // 通过 deep-freeze 的不可变性：直接对归档副本尝试修改应无效/报错
    const arch = await api(base, 'GET', '/api/units/2/review/archive');
    const firstBefore = { ...arch.body.tickets[0] };
    // 服务端实际存储应被 Object.freeze：用构造的 backend 校验
    const { StopReviewBackend } = await import('../server/stopreview.js');
    const { UNITS } = await import('../server/units.js');
    const be = new StopReviewBackend(UNITS);
    be.submit(2, { baseRevision: 1, peakHz: 7.5 });
    const raw = be._rawArchived(2);
    assert(Object.isFrozen(raw[0]), '归入档案的既往单据被深冻结');
    let mutated = false;
    try {
      raw[0].peakHz = 999; // 严格模式抛错
      if (raw[0].peakHz === 999) mutated = true;
    } catch { mutated = false; }
    assert(!mutated && raw[0].peakHz === 7.5, '归档单据不可修改（尝试篡改被冻结拦截）');

    // 再次读取归档，头版单保持原样
    const arch2 = await api(base, 'GET', '/api/units/2/review/archive');
    assert(
      arch2.body.tickets[0].ticketId === firstBefore.ticketId &&
      arch2.body.tickets[0].peakHz === firstBefore.peakHz,
      '头版归档单完好如初'
    );
  }

  await close();
  summarize();
}

main().catch((e) => { console.error(e); process.exit(1); });
