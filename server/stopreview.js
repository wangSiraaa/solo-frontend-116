// 停机复核后端：承接机组主峰记号与监测簿代次。
// 单独审验：防汛保供禁停令 + 检修班组可用人力。
//  - 禁停令生效 或 班组人力耗尽 → 立即否决；
//  - 隔壁无保供禁令且人力富余的机组照常立项；
//  - 同一机组随监测簿换版（revision 前进）可再签新票；
//  - 归入档案的既往单据永远冻结（deep-freeze，不可修改）。
//
// 并发一致性：以「监测簿代次」做乐观锁。提交时若传入 revision 落后于当前
// 代次则拒绝（stale base reading），并返回当前代次。归档单据副本深冻结。

export class StopReviewBackend {
  constructor(units) {
    this.units = new Map(); // unitId -> { order:{active,reason}, manpower }
    this.ledger = new Map(); // unitId -> { revision, tickets: [] }
    for (const u of units) {
      this.units.set(u.id, {
        order: { ...u.order },
        manpower: u.manpower,
      });
      this.ledger.set(u.id, { revision: 1, tickets: [] });
    }
  }

  _unit(id) {
    return this.units.get(Number(id)) || null;
  }

  status(id) {
    const u = this._unit(id);
    if (!u) return null;
    const led = this.ledger.get(Number(id));
    return {
      unitId: Number(id),
      order: { ...u.order },
      manpower: u.manpower,
      revision: led.revision,
      archivedTickets: led.tickets.length,
    };
  }

  // 监测簿换版：代次前进（advance）。已有归档单据保持冻结。
  bumpRevision(id) {
    const u = this._unit(id);
    if (!u) return null;
    const led = this.ledger.get(Number(id));
    led.revision += 1;
    return { unitId: Number(id), revision: led.revision };
  }

  // 提交停机复核票。payload: { baseRevision, peakHz, peakDb, requestedBy }
  submit(id, payload = {}) {
    const numId = Number(id);
    const u = this._unit(numId);
    if (!u) {
      return { ok: false, code: 'NO_SUCH_UNIT', message: '机组不存在' };
    }
    const led = this.ledger.get(numId);

    // 1) 乐观锁：过期底表滞读
    if (payload.baseRevision != null && Number(payload.baseRevision) !== led.revision) {
      return {
        ok: false,
        code: 'STALE_BASE_REVISION',
        message: '监测簿已换版，底表代次过期，请刷新后重签',
        currentRevision: led.revision,
        baseRevision: Number(payload.baseRevision),
      };
    }

    // 2) 防汛保供禁停令
    if (u.order.active) {
      return {
        ok: false,
        code: 'FLOOD_CONTROL_HOLD',
        message: `防汛保供禁停令生效（${u.order.reason || '禁停'}），禁止停机`,
        currentRevision: led.revision,
      };
    }

    // 3) 检修班组可用人力耗尽
    if (u.manpower <= 0) {
      return {
        ok: false,
        code: 'MANPOWER_EXHAUSTED',
        message: '检修班组可用人力已耗尽，无法立项',
        currentRevision: led.revision,
      };
    }

    // 立项并归档（深冻结，既往单据永不可改）
    const ticket = deepFreeze({
      ticketId: `${numId}-${led.revision}-${led.tickets.length + 1}`,
      unitId: numId,
      revision: led.revision,
      peakHz: payload.peakHz ?? null,
      peakDb: payload.peakDb ?? null,
      requestedBy: payload.requestedBy || '诊断工程师',
      approved: true,
      at: Date.now(),
    });
    led.tickets.push(ticket);
    return {
      ok: true,
      ticket: ticketView(ticket),
      currentRevision: led.revision,
    };
  }

  archived(id) {
    const led = this.ledger.get(Number(id));
    if (!led) return null;
    return led.tickets.map(ticketView);
  }

  // 运维测试控制：调整人力 / 禁停令（仅用于 QA，不改变归档单据）
  setManpower(id, n) {
    const u = this._unit(id);
    if (!u) return null;
    u.manpower = Math.max(0, Math.floor(Number(n)));
    return this.status(id);
  }

  setOrder(id, active, reason) {
    const u = this._unit(id);
    if (!u) return null;
    u.order = { active: !!active, reason: reason || (active ? '防汛保供禁停令' : '') };
    return this.status(id);
  }

  // 供测试校验冻结：尝试修改归档单据应失败
  _rawArchived(id) {
    const led = this.ledger.get(Number(id));
    return led ? led.tickets : null;
  }
}

function ticketView(t) {
  return {
    ticketId: t.ticketId,
    unitId: t.unitId,
    revision: t.revision,
    peakHz: t.peakHz,
    peakDb: t.peakDb,
    requestedBy: t.requestedBy,
    approved: t.approved,
    at: t.at,
  };
}

// 深冻结（递归），归入档案的既往单据永远冻结不可修改
export function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const k of Object.keys(obj)) deepFreeze(obj[k]);
  }
  return obj;
}
