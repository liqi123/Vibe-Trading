/**
 * 工作台自动排版：列自适应文字长度，卡片宽度 = 表格实际宽度（像素）。
 *
 * 用户口径（就这一句）：
 *   「列适应文字长度，容器宽度和列表一致」
 *
 *   → 表格按 max-content 排版：每列宽度 = 该列最长文字的宽度（不换行、不压缩）
 *   → 卡片宽度 = 表格实际渲染宽度 + 卡片自身 padding/border
 *   → 排内剩余宽度给「接收卡」（第一排 = 我的持仓，第二排 = 盘中异动），
 *     接收卡多出来的宽度全部灌进它的「名称列」，其余列宽度不变（不摊开）
 *   → 装不下时按「省下宽度 / 丢掉列数」降级隐藏次要列（wide→mid→wide2→narrow），
 *     绝不裁切表格内容。
 *
 * 为什么不用 CSS Grid 的整数列跨度（旧方案 v1~v3 的做法）：
 *   36 列网格下卡片宽度只能取整格 → 每张卡都多出「最多一格」（1584 视口 ≈ 42px，
 *   2560 视口 ≈ 70px）；而 `table{width:100%}` 又把这块多出来的宽度摊到每一列，
 *   于是「通信设备」和「164.7亿」之间空出一大截（用户截图箭头指的位置）。
 *   现在自由布局改成 flex + 像素宽度：卡片宽度 = 表格实际宽度，多余的宽度
 *   只出现在接收卡一处，不再摊进列与列之间。
 */
import { useEffect, useRef } from "react";

/** 列表卡（无表格）的保底宽度。 */
const FLEX_FLOOR = 120;

/** 降级时卡片的最小保留比例（低于此值视为「砍空」，不如让别的卡少一列）。 */
const KEEP_RATIO = 0.5;

/** 隐藏优先级：越靠前越先被隐藏（wide = 次要明细列）。 */
const TIER_DROP = ["wide", "mid", "wide2", "narrow"] as const;
type Tier = (typeof TIER_DROP)[number];

const TIERS: Tier[] = [...TIER_DROP];

/** 每排的「剩余宽度接收卡」：优先我的持仓，其次盘中异动；第二排固定技术指标监控。 */
const RECEIVERS = ["holdings", "movers", "tech"];

/** 小额溢出（≤40px）由接收卡的保底宽度自己吸收，不值得为它藏掉一整列。 */
const SMALL_OVERFLOW = 40;

/**
 * 卡片宽度上限（px）。
 *
 * 2026-12-20 用户口径：「隐藏了涨停梯队不是让你把别的加宽，
 *   可以加宽盘中异动、全市场盘口异动窄一点」。
 *
 * 自动排版里每张表的宽度 = 表格自然宽度，想让它变窄只有一条路：
 *   按「次要明细列优先（wide → mid → wide2 → narrow）」降级藏列。
 * 腾出来的宽度会自动流向本排的接收卡（盘中异动），不需要另写分配逻辑。
 *
 *   changes 380 → 藏「明细」列（122万股 / 197万股·1518万），464 → 364
 *   attack  260 → 维持改动前的降级状态（藏「家数/首封」列，372 → 248），
 *                 否则它会把 changes 腾出的宽度吃掉，盘中异动反而变窄
 */
const WIDTH_CAP: Record<string, number> = {
  changes: 380,
  attack: 260,
};

/**
 * 降级优先级：数字越小越先被藏列。
 * 用户最在意的是「全市场盘口异动 / 实时成交额榜 / 板块进攻顺序」这三张，
 * 它们的空间不够时优先从「实时涨幅猎手」这类辅助卡上省。
 */
const DEGRADE_PRIORITY: Record<string, number> = {
  gainers: 0,
  tech: 2,
  attack: 3,
  volume: 4,
  changes: 5,
  watchlist: 6,
  holdings: 7,
  movers: 8,
};

export interface CardMeasure {
  /** 表格自然宽度（各列 max-content 之和）+ 卡片自身开销 */
  natW: number;
  /** 每列的自然宽度 */
  colW: number[];
  /** 每列的响应式档位 */
  tiers: (Tier | "base")[];
  /** 该卡出现的可隐藏档位（按隐藏优先级） */
  dropTiers: Tier[];
  /** 卡片自身固定开销（padding / border） */
  chrome: number;
  /** 是否有可测量的表格数据 */
  measured: boolean;
  /** 接收卡里负责吸收剩余宽度的列（-1 = 没有合适的列） */
  absorbIdx: number;
}

/** 一排（同一行的模块 id）。 */
export type Row = string[];

export interface LayoutResult {
  /** 每个模块的像素宽度 */
  px: Record<string, number>;
  /** 接收卡多出来的宽度（灌进它的名称列） */
  extra: Record<string, number>;
  /** 每个模块要隐藏的档位（空格分隔） */
  hide: Record<string, string>;
  /** 哪些模块是本排的接收卡 */
  recv: Record<string, boolean>;
}

/**
 * 量出容器内每张卡的表格自然宽度。
 * 做法：把表格临时设成 `width: max-content` —— 浏览器此时按「每列最长文字」分配列宽，
 * 这正是用户要的「列适应文字长度」；读出各列宽度与表格总宽后还原。
 */
export function measureCards(container: HTMLElement): Record<string, CardMeasure> {
  const out: Record<string, CardMeasure> = {};
  container.querySelectorAll<HTMLElement>("[data-module]").forEach((mod) => {
    const id = mod.dataset.module;
    if (!id) return;
    const card: CardMeasure = {
      natW: 0,
      colW: [],
      tiers: [],
      dropTiers: [],
      chrome: 0,
      measured: false,
      absorbIdx: -1,
    };
    out[id] = card;

    const table = mod.querySelector("table");
    if (!table) return; // 列表卡（持仓 / 技术信号 / 空态）→ 弹性卡

    // —— 还原成「自然排版」再量：去掉接收卡留下的内联宽度与 100% 拉伸 ——
    const cells = Array.from(table.querySelectorAll<HTMLElement>("th, td"));
    const savedTableWidth = table.style.width;
    const savedCellWidth = cells.map((c) => c.style.width);
    const savedDisplay = cells.map((c) => c.style.display);
    table.style.width = "max-content";
    cells.forEach((c) => {
      c.style.width = "";
      c.style.display = "table-cell";
    });

    const headCells = Array.from(table.querySelectorAll("thead th"));
    const bodyRows = Array.from(table.querySelectorAll("tbody tr"));
    const nCols = Math.max(headCells.length, bodyRows[0]?.children.length ?? 0);
    const colW: number[] = [];
    const tiers: (Tier | "base")[] = [];
    for (let i = 0; i < nCols; i++) {
      const head = headCells[i] as HTMLElement | undefined;
      const body = bodyRows[0]?.children[i] as HTMLElement | undefined;
      const cell = head ?? body ?? null;
      colW.push(cell ? Math.ceil(cell.getBoundingClientRect().width) : 0);
      const tier =
        (head && TIERS.find((t) => head.classList.contains(`col-${t}`))) ??
        (body && TIERS.find((t) => body.classList.contains(`col-${t}`))) ??
        "base";
      tiers.push(tier);
    }
    const natW = Math.ceil(table.getBoundingClientRect().width);

    // —— 还原 ——
    table.style.width = savedTableWidth;
    cells.forEach((c, i) => {
      c.style.width = savedCellWidth[i];
      c.style.display = savedDisplay[i];
    });

    if (!nCols) return; // 空表 → 弹性卡

    // 卡片自身开销 = 卡片宽 - 表格可用宽（Panel 边框 / 内边距 / 纵向滚动条）
    // 滚动条必须算进来：测量时表格比卡片宽 → 出现纵向滚动条（占 ~8px）；
    // 排好之后表格正好等于卡片宽度 → 滚动条可能消失 → 卡片就会多出 8px 的空白。
    const parent = table.parentElement as HTMLElement | null;
    const modW = mod.getBoundingClientRect().width;
    let chrome = 0;
    if (parent) {
      const pcs = getComputedStyle(parent);
      const padL = parseFloat(pcs.paddingLeft) || 0;
      const padR = parseFloat(pcs.paddingRight) || 0;
      const bL = parseFloat(pcs.borderLeftWidth) || 0;
      const bR = parseFloat(pcs.borderRightWidth) || 0;
      // 纵向滚动条宽度 = offsetWidth(含边框) - clientWidth(不含边框与滚动条) - 边框
      const sbw = Math.max(0, parent.offsetWidth - parent.clientWidth - bL - bR);
      chrome = Math.max(0, Math.round(modW - parent.offsetWidth + padL + padR + sbw));
    }

    card.chrome = chrome;
    card.colW = colW;
    card.tiers = tiers;
    card.dropTiers = TIERS.filter((t) => tiers.includes(t));
    card.natW = natW + chrome;
    card.measured = true;
    // 吸收列：宽度最大的「基础列」（排除最后一列，末列通常是对齐右缘的涨跌幅）
    let best = -1;
    let bestW = 0;
    for (let i = 0; i < colW.length - 1; i++) {
      if (tiers[i] !== "base") continue;
      if (colW[i] > bestW) {
        bestW = colW[i];
        best = i;
      }
    }
    card.absorbIdx = best;
  });
  return out;
}

/** 保留第 k 个档位之后（丢掉前 k 个）所需的表格宽度。k = 0 → 全部列都显示。 */
function needAt(card: CardMeasure, k: number): number {
  const dropped = new Set(card.dropTiers.slice(0, k));
  let sum = 0;
  for (let i = 0; i < card.colW.length; i++) {
    const tier = card.tiers[i];
    if (tier !== "base" && dropped.has(tier)) continue;
    sum += card.colW[i];
  }
  return sum + card.chrome;
}

/** 丢掉前 k 个档位会少显示几列。 */
function colsLostAt(card: CardMeasure, k: number): number {
  const dropped = new Set(card.dropTiers.slice(0, k));
  return card.tiers.filter((t) => t !== "base" && dropped.has(t)).length;
}

/**
 * 计算每一排内部的像素宽度分配（纯函数）。
 *
 *   1) 排内选一张「接收卡」（优先我的持仓，其次盘中异动；都没有就取排尾）；
 *   2) 表格卡（不含接收卡）按「表格自然宽度」精确占位 → 列与列之间没有任何空气；
 *   3) 空态/列表卡按模板权重分剩余宽度（都带保底），表格接收卡拿最后的剩余；
 *   4) 装不下时降级隐藏次要列：优先「省下宽度 / 丢掉列数」最大者，
 *      同效率优先动已经降级过的卡（损失集中），且不把某张卡砍到全宽 50% 以下；
 *   5) 每排宽度之和 = 可用宽度 → 不多出一排，也不在右侧留白。
 */
export function computeAutoLayout(
  rows: Row[],
  cards: Record<string, CardMeasure>,
  template: Record<string, number>,
  containerW: number,
  gap: number,
): LayoutResult {
  const px: Record<string, number> = {};
  const extra: Record<string, number> = {};
  const hide: Record<string, string> = {};
  const recv: Record<string, boolean> = {};

  for (const row of rows) {
    if (row.length === 0) continue;
    const avail = Math.max(0, containerW - gap * (row.length - 1));
    const receiver = pickReceiver(row);
    const level = new Map<string, number>();
    for (const id of row) level.set(id, 0);

    const tables = row.filter((id) => cards[id]?.measured);
    const lists = row.filter((id) => !cards[id]?.measured && id !== receiver);

    const need = (id: string) =>
      cards[id]?.measured ? needAt(cards[id], level.get(id) ?? 0) : 0;
    // 接收卡若是表格卡，它的自然宽度是硬需求（否则表格会被挤到横向滚动）；
    // 若是空态卡，给一个保底宽度，但允许在小额溢出时被压缩。
    const recvTableNeed = receiver && cards[receiver]?.measured ? need(receiver) : 0;
    let recvFloor = receiver && !cards[receiver]?.measured ? FLEX_FLOOR : 0;

    const sumAll = () =>
      tables.reduce((a, id) => a + (id === receiver ? 0 : need(id)), 0) +
      lists.length * FLEX_FLOOR +
      recvTableNeed +
      recvFloor;

    // 小额溢出：让接收卡的保底宽度自己吃一点，别为 9px 缺口藏掉一整列
    if (sumAll() > avail && sumAll() - avail <= SMALL_OVERFLOW && recvFloor > 0) {
      recvFloor = Math.max(0, recvFloor - (sumAll() - avail));
    }

    // 装不下 → 降级隐藏次要列（只动非接收卡的表格卡）
    let guard = 0;
    while (sumAll() > avail && guard++ < 200) {
      const best = pickDegrade(
        row.filter((id) => id !== receiver),
        cards,
        level,
        sumAll() - avail,
      );
      if (!best) break;
      level.set(best.id, best.k);
    }

    // 宽度上限（用户指定）：**在降级之后再压**
    //   先按"排挤爆了"藏列（把板块进攻顺序压回 248），
    //   再按上限把全市场盘口异动压到 380（藏明细列 464 → 364），
    //   腾出的 100px 全部流向接收卡（盘中异动 206 → 306）。
    //   顺序反了的话：先压上限会让"排挤爆"消失 → 别的卡不再被降级 →
    //   腾出的宽度被涨幅猎手吃掉 → 盘中异动反而更窄（实测踩过这个坑）。
    for (const id of row) {
      const cap = WIDTH_CAP[id];
      if (!cap) continue;
      const card = cards[id];
      if (!card?.measured) continue;
      let k = level.get(id) ?? 0;
      while (k < card.dropTiers.length && needAt(card, k) > cap) k++;
      if (k > 0) level.set(id, k);
    }

    // 非接收卡的表格卡：按自然宽度精确占位
    let used = 0;
    for (const id of tables) {
      if (id === receiver) continue;
      const w = Math.max(0, Math.floor(need(id)));
      px[id] = w;
      used += w;
    }

    const weightOf = (id: string) => template[id] ?? 1;
    const recvIsTable = !!receiver && !!cards[receiver]?.measured;

    if (receiver && !recvIsTable) {
      // 接收卡是空态/列表卡：它和同排其余空态卡一起按模板权重分剩余宽度
      // （不再让接收卡独吞，也不重复扣保底 → 全空态时宽度仍接近模板比例）。
      const flex = row.filter((id) => !cards[id]?.measured);
      const wsum = flex.reduce((a, id) => a + weightOf(id), 0) || 1;
      const floors = flex.reduce((a, id) => a + (id === receiver ? recvFloor : FLEX_FLOOR), 0);
      const pool = Math.max(0, avail - used - floors);
      let usedFlex = 0;
      for (const id of flex) {
        if (id === receiver) continue;
        const floor = FLEX_FLOOR;
        const w = Math.max(0, Math.floor(floor + (pool * weightOf(id)) / wsum));
        px[id] = w;
        usedFlex += w;
      }
      const w = Math.max(0, avail - used - usedFlex);
      px[receiver] = w;
      recv[receiver] = true;
      extra[receiver] = 0;
    } else {
      // 剩余宽度：列表卡按模板权重分，接收卡拿最后的（保证整排正好铺满）
      const pool = Math.max(0, avail - used - recvTableNeed - recvFloor);
      const listWeight = lists.reduce((a, id) => a + weightOf(id), 0);
      const recvWeight = receiver ? weightOf(receiver) : 0;
      const totalWeight = listWeight + recvWeight || 1;

      let listUsed = 0;
      for (const id of lists) {
        const raw = FLEX_FLOOR + (pool * weightOf(id)) / totalWeight;
        const w = Math.floor(raw);
        px[id] = w;
        listUsed += w;
      }
      if (receiver) {
        const w = Math.max(0, avail - used - listUsed);
        px[receiver] = w;
        recv[receiver] = true;
        // 接收卡多出来的宽度 = 卡片宽度 - 它自己的自然宽度（表格卡才用得上）
        extra[receiver] = Math.max(0, w - recvTableNeed);
      }
    }

    // 记录隐藏档位
    for (const id of row) {
      const c = cards[id];
      if (!c?.measured) continue;
      const k = level.get(id) ?? 0;
      if (k > 0) hide[id] = c.dropTiers.slice(0, k).join(" ");
    }
  }
  return { px, extra, hide, recv };
}

/**
 * 手动模式（用户自己调过宽度）：按列跨度在每排内分摊像素宽度，
 * 每排仍然正好铺满（差额给排尾）。
 */
export function computeManualLayout(
  rows: Row[],
  spans: Record<string, number>,
  containerW: number,
  gap: number,
): Record<string, number> {
  const px: Record<string, number> = {};
  for (const row of rows) {
    if (!row.length) continue;
    const avail = Math.max(0, containerW - gap * (row.length - 1));
    const total = row.reduce((a, id) => a + (spans[id] ?? 6), 0) || 1;
    let used = 0;
    for (const id of row.slice(0, -1)) {
      const w = Math.floor((avail * (spans[id] ?? 6)) / total);
      px[id] = w;
      used += w;
    }
    px[row[row.length - 1]] = Math.max(0, avail - used);
  }
  return px;
}

/**
 * 选一个降级动作（藏掉某张卡的一档列）。
 *
 * 规则：
 *   ① 先按「卡片优先级」从低到高挑卡（涨幅猎手 → 涨停梯队 → … → 盘口异动），
 *      用户最在意的那几张最后才动；
 *   ② 同一张卡里优先选「刚好能填平缺口、浪费最小」的那一档；
 *   ③ 没有任何一档能单独填平缺口时，退回到「省下宽度 / 丢掉列数」最大者。
 */
function pickDegrade(
  others: string[],
  cards: Record<string, CardMeasure>,
  level: Map<string, number>,
  overflow: number,
): { id: string; k: number } | null {
  type Cand = { id: string; k: number; saved: number; lost: number };
  const byCard = new Map<string, Cand[]>();
  for (const id of others) {
    const card = cards[id];
    if (!card?.measured) continue;
    const cur = level.get(id) ?? 0;
    if (cur >= card.dropTiers.length) continue;
    const full = needAt(card, 0);
    const curW = needAt(card, cur);
    for (let k = cur + 1; k <= card.dropTiers.length; k++) {
      const nw = needAt(card, k);
      if (nw < full * KEEP_RATIO) continue; // 会把这张卡砍空 → 不考虑
      const saved = curW - nw;
      if (saved <= 0) continue;
      const lost = colsLostAt(card, k) - colsLostAt(card, cur);
      const list = byCard.get(id) ?? [];
      list.push({ id, k, saved, lost });
      byCard.set(id, list);
    }
  }
  if (!byCard.size) return null;

  const cardIds = [...byCard.keys()].sort(
    (a, b) => (DEGRADE_PRIORITY[a] ?? 5) - (DEGRADE_PRIORITY[b] ?? 5),
  );

  // ① 逐张卡看：谁能单独填平缺口、且浪费最小
  let fallback: Cand | null = null;
  for (const id of cardIds) {
    const cands = byCard.get(id)!;
    const enough = cands
      .filter((c) => c.saved >= overflow)
      .sort((a, b) => a.saved - b.saved);
    if (enough.length) return { id: enough[0].id, k: enough[0].k };
    // 这张卡单独填不平 → 记下它最好的那一档，继续看下一张
    const best = cands.reduce((a, b) =>
      b.saved / Math.max(1, b.lost) > a.saved / Math.max(1, a.lost) ? b : a,
    );
    if (!fallback) fallback = best;
  }
  return fallback ? { id: fallback.id, k: fallback.k } : null;
}

/** 选本排的「剩余宽度接收卡」。 */
function pickReceiver(row: string[]): string | null {
  for (const id of RECEIVERS) if (row.includes(id)) return id;
  return row[row.length - 1] ?? null;
}

/** 按当前跨度把模块顺序切成若干排（顺序流式放置：放不下就换排）。 */
export function packRows(order: string[], widths: Record<string, number>, gridCols: number): Row[] {
  const rows: Row[] = [];
  let cur: Row = [];
  let sum = 0;
  for (const id of order) {
    const w = widths[id] ?? gridCols;
    if (cur.length && sum + w > gridCols) {
      rows.push(cur);
      cur = [];
      sum = 0;
    }
    cur.push(id);
    sum += w;
  }
  if (cur.length) rows.push(cur);
  return rows;
}

/**
 * 手动模式下的列显隐：按卡片的**实际像素宽度**算，装不下就隐藏次要档位。
 */
export function computeHidesByWidth(
  cards: Record<string, CardMeasure>,
  widthById: Record<string, number>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, card] of Object.entries(cards)) {
    if (!card.measured) continue;
    const w = widthById[id];
    if (w == null) continue;
    const avail = w - card.chrome - 2;
    let k = 0;
    while (k < card.dropTiers.length && needAt(card, k) > avail) k++;
    if (k > 0) out[id] = card.dropTiers.slice(0, k).join(" ");
  }
  return out;
}

/** 把像素宽度 / 显隐写到 DOM（不触发 React 重渲染，避免和测量互相打架）。 */
function applyToDom(
  el: HTMLElement,
  px: Record<string, number>,
  hide: Record<string, string>,
  extra: Record<string, number>,
  recv: Record<string, boolean>,
  cards: Record<string, CardMeasure>,
) {
  el.querySelectorAll<HTMLElement>("[data-module]").forEach((mod) => {
    const id = mod.dataset.module ?? "";
    const w = px[id];
    if (w != null) {
      const v = `${Math.round(w)}px`;
      if (mod.style.getPropertyValue("--wb-w") !== v) mod.style.setProperty("--wb-w", v);
    } else if (mod.style.getPropertyValue("--wb-w")) {
      mod.style.removeProperty("--wb-w");
    }
    const hv = hide[id] ?? "";
    if ((mod.dataset.hide ?? "") !== hv) {
      if (hv) mod.dataset.hide = hv;
      else delete mod.dataset.hide;
    }
  });

  // 接收卡：表格拉满卡片宽度，多出来的宽度全灌进「名称列」，其余列不动。
  el.querySelectorAll<HTMLElement>("[data-wb-col]").forEach((c) => {
    c.style.removeProperty("width");
    delete c.dataset.wbCol;
  });
  el.querySelectorAll<HTMLElement>("[data-module]").forEach((mod) => {
    const id = mod.dataset.module ?? "";
    const table = mod.querySelector("table");
    if (!table) return;
    if (!recv[id]) {
      if (table.style.width) table.style.removeProperty("width");
      return;
    }
    table.style.width = "100%";
    const card = cards[id];
    const ex = extra[id] ?? 0;
    if (!card || card.absorbIdx < 0 || ex <= 0) return;
    const idx = card.absorbIdx;
    const w = Math.round(card.colW[idx] + ex);
    table.querySelectorAll("tr").forEach((tr) => {
      const cell = tr.children[idx] as HTMLElement | undefined;
      if (!cell) return;
      cell.style.width = `${w}px`;
      cell.dataset.wbCol = "1";
    });
  });
}

export type LayoutMode = "auto" | "manual" | "fixed";

/**
 * 自动排版 hook：容器宽度 / 内容变化时，按内容宽度重算各卡像素宽度 + 列显隐。
 * @param containerRef 网格容器
 * @param order 模块顺序
 * @param mode auto=按内容自动排版；manual=按用户手动列跨度分摊；fixed=一屏模式（同样按内容排版，两行等高）
 * @param spans 用户手动设置的列跨度（manual 模式用）
 * @param gridCols 网格列数（仅用于按模板分行）
 * @param gap 列间距（缺省读 DOM 实际值）
 * @param template 模板宽度（分行 + 列表卡权重）
 */
export function useAutoLayout(
  containerRef: { current: HTMLElement | null },
  order: string[],
  mode: LayoutMode,
  spans: Record<string, number>,
  gridCols: number,
  gap: number,
  template: Record<string, number>,
) {
  const lastSig = useRef<string>("");

  useEffect(() => {
    lastSig.current = "";

    let timer = 0;

    const run = () => {
      const el = containerRef.current;
      if (!el) return;
      const cs = getComputedStyle(el);
      // 手动模式才允许「窄卡片压缩单元格内边距」（自动模式压缩会与测量口径打架）
      const manualFlag = mode === "manual" ? "1" : "";
      if ((el.dataset.manual ?? "") !== manualFlag) {
        if (manualFlag) el.dataset.manual = manualFlag;
        else delete el.dataset.manual;
      }
      const contentW =
        el.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
      if (contentW <= 0) return;

      // 列间距以 DOM 实际值为准（一屏模式 gap=8px，自由布局 gap=12px）
      const gapPx = parseFloat(cs.columnGap) || gap;

      const cards = measureCards(el);
      const rows = packRows(order, mode === "manual" ? spans : template, gridCols);

      let px: Record<string, number>;
      let hide: Record<string, string>;
      const extra: Record<string, number> = {};
      const recv: Record<string, boolean> = {};
      if (mode === "auto" || mode === "fixed") {
        const res = computeAutoLayout(rows, cards, template, contentW, gapPx);
        px = res.px;
        hide = res.hide;
        Object.assign(extra, res.extra);
        Object.assign(recv, res.recv);
      } else {
        px = computeManualLayout(rows, spans, contentW, gapPx);
        hide = computeHidesByWidth(cards, px);
      }

      // 变化指纹：容器宽 + 行数 + 各表行数（内容变了就得重排）
      const sig = `${mode}|${contentW}|${order.join(",")}|${[...el.querySelectorAll("table")]
        .map((t) => t.querySelectorAll("tbody tr").length)
        .join(",")}`;
      if (sig !== lastSig.current) {
        lastSig.current = sig;
        applyToDom(el, px, hide, extra, recv, cards);
      } else {
        // 指纹没变但宽度可能被外部改过 → 只补差异，避免来回抖动
        applyToDom(el, px, hide, extra, recv, cards);
      }
    };

    const tick = () => {
      run();
      timer = window.setTimeout(tick, 2500);
    };
    run();
    timer = window.setTimeout(tick, 2500);
    window.addEventListener("resize", run);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("resize", run);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, order.join(","), containerRef, gridCols, gap, JSON.stringify(spans)]);
}
