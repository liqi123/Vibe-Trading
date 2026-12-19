import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Bell,
  ChevronDown,
  ChevronRight,
  Crosshair,
  Flame,
  Gauge,
  Layers,
  Loader2,
  Radar,
  RefreshCw,
  Rocket,
  Target,
  Wallet,
} from "lucide-react";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { MinuteTrend, type MinutePoint } from "@/components/charts/MinuteTrend";
import {
  ModuleSection,
  ModuleDndContext,
  LayoutToolbar,
  useModuleLayout,
} from "@/components/workbench/ModuleSection";

// ---------------------------------------------------------------------------
// 盯盘 + 决策一体工作台
//
// 数据来源：单次 GET /tools/workbench（后端聚合 11 个子源，任意子源失败只降级该面板）。
// 轮询：频率由后端按交易时段给（盘中 10s / 盘后 60s）。
//
// UI 布局（桌面浏览器，浅色）：
//   ① 吸顶状态条   —— 时段 / 实时标记 / 四大指数 / 数据年龄
//   ② 总览三格     —— 盘中宽度 · 情绪周期 · 我的持仓（全部盘中口径）
//   ③ 次级指标条   —— 梯队统计 / 主线板块 / 信号总数
//   ④ ★ 我的持仓（竖排卡片，可折叠）：每只一张卡，展开后带分时图 + 分时量 + 全指标
//   ⑤ 技术指标告警流（宽幅 8）+ 右侧统计栈（4）
//   ⑥ 昨日涨停梯队（7）+ 板块进攻顺序（5）
//   ⑦ 自选观察池（通栏紧凑表）
//   ⑦.6 实时涨幅猎手（通栏）：全市场涨幅榜 + 领涨行业/主线 + 催化标注
//   ⑧ 盘中异动（5）+ 实时成交额榜（7）
// ---------------------------------------------------------------------------

interface PoolPosition {
  code: string;
  name: string;
  category: "holding" | "observation" | "candidate" | string;
  price: number | null;
  prev_close: number | null;
  pct: number | null;
  cost_price: number | null;
  pnl_pct: number | null;
  note: string;
  stop_loss: number | null;
  take_profit: number | null;
  support: number | null;
  resistance: number | null;
  quote_time?: string;
  vwap?: number | null;
  volume_ratio?: number | null;
  amount?: number | null;
  turnover?: number | null;
  high?: number | null;
  low?: number | null;
  open?: number | null;
}

interface PoolPayload {
  positions: PoolPosition[];
  counts: Record<string, number>;
  quotes_as_of?: string;
}

interface SessionData {
  phase?: string;
  is_live?: boolean;
  clock?: string;
  hint?: string;
  poll_ms?: number;
}

interface IndexQuote {
  name: string;
  price: number;
  change_pct: number;
}

interface EmotionData {
  /** 数据所属交易日（真实数据日，不是请求日） */
  date?: string;
  /** 这一场是不是今天（false = 已收盘定稿的上一场） */
  is_today?: boolean;
  /** intraday=盘中口径 / close=收盘定稿 */
  basis?: "intraday" | "close" | string;
  zt_count?: number;
  dt_count?: number;
  zb_count?: number;
  max_boards?: number;
  lianban_count?: number;
  seal_rate?: number;
  break_rate?: number;
  promotion_rate?: number;
  yzt_count?: number;
}

interface LadderStock {
  code: string;
  name: string;
  sector?: string;
  boards: number;
  pct?: number;
  status?: string;
}

interface LadderData {
  available?: boolean;
  date?: string;
  /** 目标交易日 T（今日晋级比的是 T-1 的池 vs T 的池） */
  target_date?: string;
  prev_date?: string;
  /** 这一场是不是今天 */
  is_today?: boolean;
  /** intraday=盘中口径 / close=收盘定稿 */
  basis?: "intraday" | "close" | string;
  as_of?: string;
  reason?: string;
  summary?: {
    n_prev?: number;
    promoted?: number;
    broken?: number;
    promotion_rate?: number;
    median_pct?: number;
    coverage?: number;
  };
  ladder?: { boards: number; count: number; stocks: LadderStock[] }[];
}

interface Mover {
  code: string;
  name: string;
  price?: number;
  pct?: number;
  kind?: string;
}

interface MoversData {
  available?: boolean;
  as_of?: string;
  threshold?: number;
  minutes?: number;
  n_codes?: number;
  movers?: Mover[];
  note?: string;
}

interface ChangeEvent {
  code: string;
  symbol: string;
  name: string;
  /** 异动标签名（东财官方 22 类） */
  kind: string;
  type_code: number;
  /** HH:MM:SS */
  time: string;
  time_raw: string;
  /** up=红 / down=绿 / flat=中性 */
  tone: "up" | "down" | "flat" | string;
  /** 涨跌幅（已转百分数） */
  pct?: number;
  price?: number;
  info: Record<string, number | string>;
  info_raw: string;
}

interface ChangesData {
  available?: boolean;
  as_of?: string;
  /** 数据所属交易日 */
  date?: string;
  /** 是否为当日盘中数据 */
  is_today?: boolean;
  /** 各标签命中条数 */
  kinds?: Record<string, number>;
  events?: ChangeEvent[];
  failed?: string[];
  n_total?: number;
  n_returned?: number;
  limit_per_kind?: number;
  note?: string;
}

/** 涨幅猎手：概念催化（东财概念板块实时强度打出来的解释）。 */
interface GainerCatalyst {
  tag: string;
  /** 概念内样本数 */
  n?: number;
  avg_chg?: number;
  limit_count?: number;
  up_count?: number;
  score?: number;
}

/** 涨幅猎手单只个股。 */
interface GainerStock {
  code: string;
  name: string;
  price?: number;
  /** 实时涨幅 % */
  chg?: number;
  /** 竞价涨幅 %（非交易日无竞价数据 → null） */
  auction_chg?: number | null;
  /** 昨日涨停 */
  yesterday_limit?: boolean;
  /** 标签（行业口径 = 同花顺二级行业） */
  concepts?: string[];
  catalysts?: GainerCatalyst[];
  industry_l1?: string;
  industry_l2?: string;
  industry_l3?: string;
}

interface GainerData {
  stocks?: GainerStock[];
  /** 全部命中数（未截断） */
  total?: number;
  n_returned?: number;
  /** 其中昨日涨停家数 */
  limit_total?: number;
  /** 其中有竞价数据家数 */
  auction_total?: number;
  min_pct?: number;
  fetched_at?: string;
  /** 昨日涨停所依据的交易日 */
  prev_date?: string;
  /** 行情真实数据日（非交易日为上一交易日） */
  data_date?: string;
  is_today?: boolean;
  /** 领涨板块 TOP15 */
  tag_stats?: { tag: string; count: number; strong_count?: number; avg_chg?: number }[];
  /** 今日主线概念 TOP20 */
  concept_strength?: {
    tag: string;
    n?: number;
    avg_chg?: number;
    limit_count?: number;
    up_count?: number;
    score?: number;
  }[];
  source?: string;
}

interface AttackLeader {
  name: string;
  code: string;
  zdp: number;
}

interface AttackSector {
  sector: string;
  count: number;
  early_count?: number;
  t_first?: string;
  leaders?: AttackLeader[];
  main_candidate?: boolean;
}

interface AttackData {
  /** 涨停池真实交易日 */
  date?: string;
  updated_at?: string;
  total_zt?: number;
  sector_count?: number;
  sectors?: AttackSector[];
}

interface Alert {
  id?: string;
  ts?: string;
  key?: string;
  level?: string;
  msg?: string;
  code?: string;
  side?: number;
  price?: number;
  label?: string;
  signal?: string;
  action?: string;
  detail?: string;
}

/** 告警统计：类型分布 + 按个股压力（条数 / 高危数 / 类型明细）。 */
interface AlertStats {
  total: number;
  by_type: { label: string; count: number }[];
  per_stock: Record<string, { n: number; high: number; types?: { label: string; count: number }[] }>;
}

interface Indicators {
  ma5?: number | null;
  ma10?: number | null;
  ma20?: number | null;
  ma60?: number | null;
  rsi14?: number | null;
  /** intraday = 盘中口径（用实时价算，均线随盘中价格移动）；close = 收盘口径 */
  basis?: "intraday" | "close" | string;
  live?: boolean;
  /** 分时均价（VWAP）：盘中资金成本线 */
  vwap?: number | null;
  /** 现价相对均价的偏离 %（正=在均价上方） */
  price_vs_vwap?: number | null;
  /** 量比 */
  volume_ratio?: number | null;
  /** 当日累计成交额（万元） */
  amount?: number | null;
  /** 换手率 % */
  turnover?: number | null;
  /** 振幅 % */
  amplitude?: number | null;
  /** 现价（盘中口径下为实时价） */
  price?: number | null;
  /** 昨收 */
  prev_close?: number | null;
  /** 今开 / 当日最高 / 当日最低 */
  open?: number | null;
  high?: number | null;
  low?: number | null;
  /** 现价在当日高低区间位置 % */
  price_pos?: number | null;
  /** 行情快照时间 YYYYMMDDHHMMSS */
  quote_time?: string;
}

interface VolumeStock {
  code: string;
  name: string;
  price?: number;
  pct?: number;
  amount?: number;
  amount_yi?: number;
  industry?: string;
}

interface VolumeData {
  stocks: VolumeStock[];
  as_of?: string;
  quote_time?: string;
  source?: string;
}

interface SentimentData {
  /** 盘中宽度：实时涨跌家数与涨跌停家数（盘中口径） */
  intraday?: {
    up: number;
    down: number;
    flat: number;
    limit_up: number;
    limit_down: number;
    total: number;
    as_of?: string;
    quote_time?: string;
  } | null;
}

/** 单只票的当日分时序列。 */
interface IntradaySeries {
  date?: string;
  prev_close?: number | null;
  /** 数据指纹：日期+根数+末根时间/价/量，内容没变就不重建图表 */
  rev?: string;
  bars: MinutePoint[];
}

interface WorkbenchPayload {
  generated_at: string;
  watch_codes: string[];
  cached?: boolean;
  /** 后台刷新缓存的数据年龄（秒） */
  age_seconds?: number;
  /** 页面数据的交易日（真实数据日） */
  data_date?: string;
  /** 页面数据口径：intraday=盘中实时 / close=收盘定稿 */
  data_basis?: "intraday" | "close" | string;
  session?: SessionData;
  pool: { ok: boolean; data: PoolPayload | null; error?: string };
  indices?: { ok: boolean; data: { indices: IndexQuote[] } | null; error?: string };
  emotion: { ok: boolean; data: EmotionData | null; error?: string };
  ladder: { ok: boolean; data: LadderData | null; error?: string };
  movers: { ok: boolean; data: MoversData | null; error?: string };
  changes: { ok: boolean; data: ChangesData | null; error?: string };
  attack: { ok: boolean; data: AttackData | null; error?: string };
  alerts: {
    ok: boolean;
    data: {
      alerts: Alert[];
      stats?: AlertStats;
      latest_ts?: string | null;
      fresh?: { latest_ts?: string | null; age_minutes?: number | null; level?: string };
    } | null;
    error?: string;
  };
  indicators: { ok: boolean; data: Record<string, Indicators> | null; error?: string };
  intraday?: { ok: boolean; data: Record<string, IntradaySeries> | null; error?: string };
  volume_rank: { ok: boolean; data: VolumeData | null; error?: string };
  gainers: { ok: boolean; data: GainerData | null; error?: string };
  sentiment: { ok: boolean; data: SentimentData | null; error?: string };
}

const POLL_MS = 15000;
// --- 展示辅助 ---------------------------------------------------------------

const pctCls = (v?: number | null) =>
  v == null
    ? "text-muted-foreground"
    : v > 0
      ? "text-red-500"
      : v < 0
        ? "text-green-600"
        : "text-muted-foreground";

const fmtPct = (v?: number | null, digits = 2) =>
  v == null ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(digits)}%`;

const fmtNum = (v?: number | null, digits = 2) => (v == null ? "—" : v.toFixed(digits));

/** 成交额在不同数据源里单位不一（有的已是亿元，有的是元），这里做一次归一化。 */
const normalizeAmount = (s: VolumeStock) => {
  if (s.amount != null) return s.amount;
  if (s.amount_yi != null) return s.amount_yi * 1e8;
  return null;
};

const fmtAmt = (v?: number | null) => {
  if (v == null) return "—";
  if (v >= 1e8) return `${(v / 1e8).toFixed(1)}亿`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(0)}万`;
  return String(Math.round(v));
};

/** 均线状态：现价相对 MA5/MA20/MA60 的位置 → 多头排列 / 空头排列 / 站上 N 条。 */
type Tone = "up" | "dn" | "am" | "muted";

function maState(price?: number | null, ind?: Indicators): { text: string; tone: Tone } {
  if (!ind) return { text: "—", tone: "muted" };
  // 收盘口径 = 没有当日实时价，MA 是**收盘定稿的日线指标** → 属盘后数据，
  // 后端已不下发，这里如实标成「收盘口径」而不是假装有均线。
  if (ind.basis === "close") return { text: "收盘口径", tone: "muted" };
  if (price == null) return { text: "—", tone: "muted" };
  const { ma5, ma20, ma60 } = ind;
  if (ma5 && ma20 && ma60) {
    if (price > ma5 && ma5 > ma20 && ma20 > ma60) return { text: "多头排列", tone: "up" };
    if (price < ma5 && ma5 < ma20 && ma20 < ma60) return { text: "空头排列", tone: "dn" };
  }
  const mas = [ma5, ma20, ma60].filter((m): m is number => m != null);
  if (!mas.length) return { text: "—", tone: "muted" };
  const above = mas.filter((m) => price > m).length;
  const below = mas.length - above;
  // 现价同时压在多条均线下方 → 弱势；站在多条均线上方 → 强势
  if (below >= 2) return { text: `跌破${below}条`, tone: "dn" };
  if (above >= 2) return { text: `站上${above}条`, tone: "up" };
  return { text: "均线纠缠", tone: "am" };
}

/** RSI14 判档：>80 超买（危险）、<30 超卖。 */
function rsiState(ind?: Indicators): { text: string; tone: Tone } {
  const rsi = ind?.rsi14;
  if (rsi == null) {
    // 收盘口径的 RSI 也是盘后定稿数据 → 后端不下发
    return { text: ind?.basis === "close" ? "收盘口径" : "—", tone: "muted" };
  }
  if (rsi >= 80) return { text: `${rsi.toFixed(0)} 超买`, tone: "up" };
  if (rsi >= 60) return { text: `${rsi.toFixed(0)} 偏强`, tone: "am" };
  if (rsi <= 30) return { text: `${rsi.toFixed(0)} 超卖`, tone: "dn" };
  if (rsi <= 45) return { text: `${rsi.toFixed(0)} 偏弱`, tone: "muted" };
  return { text: `${rsi.toFixed(0)} 中性`, tone: "muted" };
}

const toneText = (tone: string) =>
  tone === "up"
    ? "text-red-600"
    : tone === "dn"
      ? "text-green-700"
      : tone === "am"
        ? "text-amber-600"
        : "text-muted-foreground";

/** 告警文案去掉代码前缀，保留【xxx】标记。 */
function cleanMsg(msg: string) {
  return msg.replace(/\((s[hz]\d+)\)\s*/g, "");
}

/** 从告警正文里抽出【xxx】作为标题（信号名），正文去掉标题。 */
function splitAlert(msg: string): { title: string; body: string } {
  const m = /【([^】]+)】/.exec(msg);
  if (!m) return { title: "", body: msg };
  return { title: m[1], body: msg.replace(m[0], "").trim() };
}

/** 信号类型 → 配色（与后端 by_type 的 label 对齐）。 */
function typeTone(label: string) {
  if (["卖出信号", "ATR止损", "跌破均价", "逼近涨跌停"].includes(label))
    return { bar: "bg-red-500", text: "text-red-600", chip: "text-red-700 bg-red-50 border-red-200" };
  if (["技术翻偏", "MACD", "压均价线", "冲高回落"].includes(label))
    return { bar: "bg-amber-500", text: "text-amber-600", chip: "text-amber-700 bg-amber-50 border-amber-200" };
  if (label === "做T") return { bar: "bg-orange-500", text: "text-orange-600", chip: "text-orange-700 bg-orange-50 border-orange-200" };
  return { bar: "bg-muted-foreground/40", text: "text-muted-foreground", chip: "text-muted-foreground bg-muted border-border" };
}

const MA_ROWS: readonly { key: "ma5" | "ma10" | "ma20" | "ma60"; label: string }[] = [
  { key: "ma5", label: "MA5" },
  { key: "ma10", label: "MA10" },
  { key: "ma20", label: "MA20" },
  { key: "ma60", label: "MA60" },
];

/** 观察池只展示 MA5 / MA20 两根（横向空间有限）。 */
const MA_ROWS_SHORT: readonly { key: "ma5" | "ma20"; label: string }[] = [
  { key: "ma5", label: "MA5" },
  { key: "ma20", label: "MA20" },
];

/** 面板骨架。 */
function Panel({
  title,
  icon: Icon,
  children,
  hint,
  className,
  action,
  bodyClass,
}: {
  title: string;
  icon: any;
  children: React.ReactNode;
  hint?: string;
  className?: string;
  action?: React.ReactNode;
  bodyClass?: string;
}) {
  return (
    <section className={cn("rounded-lg border bg-card flex flex-col min-h-0 overflow-hidden", className)}>
      <header className="flex items-center gap-2 px-3.5 py-2 border-b bg-muted/40 shrink-0">
        <Icon className="h-4 w-4 text-primary shrink-0" aria-hidden="true" />
        <h2 className="text-[13px] font-semibold whitespace-nowrap">{title}</h2>
        {hint && <span className="text-[10.5px] text-muted-foreground truncate">{hint}</span>}
        {action && <div className="ml-auto shrink-0 flex items-center gap-1.5">{action}</div>}
      </header>
      <div className={cn("flex-1 min-h-0", bodyClass)}>{children}</div>
    </section>
  );
}

/** 东财官方盘口异动标签 → 分组（与后端 KIND_GROUPS 对齐）。 */
const CHANGE_GROUPS: { group: string; kinds: string[] }[] = [
  { group: "价格异动", kinds: ["火箭发射", "快速反弹", "高台跳水", "加速下跌"] },
  { group: "大单成交", kinds: ["大笔买入", "大笔卖出"] },
  { group: "挂单异动", kinds: ["有大买盘", "有大卖盘"] },
  { group: "涨跌停", kinds: ["封涨停板", "打开涨停板", "封跌停板", "打开跌停板"] },
  { group: "竞价异动", kinds: ["竞价上涨", "竞价下跌"] },
  { group: "形态缺口", kinds: ["高开5日线", "低开5日线", "向上缺口", "向下缺口"] },
  { group: "位置高低", kinds: ["60日新高", "60日新低", "60日大幅上涨", "60日大幅下跌"] },
];

/** 标签 → 展示顺序（按热度从高到低）。 */
const CHANGE_KIND_ORDER = [
  "大笔买入", "大笔卖出", "有大买盘", "有大卖盘",
  "火箭发射", "快速反弹", "高台跳水", "加速下跌",
  "封涨停板", "打开涨停板", "封跌停板", "打开跌停板",
  "竞价上涨", "竞价下跌",
  "向上缺口", "向下缺口", "高开5日线", "低开5日线",
  "60日新高", "60日新低", "60日大幅上涨", "60日大幅下跌",
];

/** 异动信息字段的展示格式：把原始 info 转成「数量 5301万股 / 成交额 1518万」。 */
function fmtChangeInfo(e: ChangeEvent): string {
  const i = e.info || {};
  const parts: string[] = [];
  const num = (v: unknown): number => (typeof v === "number" ? v : NaN);
  // 成交量 / 挂单量（股 → 万股）
  for (const key of ["成交量", "挂单量", "封单量"]) {
    const v = num(i[key]);
    if (!Number.isNaN(v)) {
      parts.push(`${(v / 1e4).toFixed(0)}万股`);
      break;
    }
  }
  // 成交额 / 挂单额（元 → 万元）
  for (const key of ["成交额", "挂单额"]) {
    const v = num(i[key]);
    if (!Number.isNaN(v)) {
      parts.push(`${(v / 1e4).toFixed(0)}万`);
      break;
    }
  }
  return parts.join(" · ");
}

/**
 * 全市场盘口异动面板（东财官方 22 类标签）。
 * 与「盘中异动」（自选池急拉急跌）互补——这里覆盖池子外的全市场。
 */
function ChangesPanel({
  data,
  ok,
  error,
  isLive,
}: {
  data?: ChangesData | null;
  ok?: boolean;
  error?: string;
  isLive?: boolean;
}) {
  const [activeKind, setActiveKind] = useState<string>("全部");
  const kinds = data?.kinds || {};
  const events = data?.events || [];

  // 标签按钮：只显示有命中的标签，按热度排序
  const activeKinds = CHANGE_KIND_ORDER.filter((k) => (kinds[k] || 0) > 0);
  const shown = activeKind === "全部" ? events : events.filter((e) => e.kind === activeKind);

  return (
    <Panel
      title="全市场盘口异动"
      icon={Radar}
      hint={`东财官方 22 类标签 · ${data?.date ?? ""}`}
      className="xl:col-span-12"
      action={
        <>
          <Badge tone={isLive ? "accent" : "muted"}>{isLive ? "盘中实时" : "收盘定稿"}</Badge>
          <Badge tone="warn">全市场 {(data?.n_total ?? 0).toLocaleString()} 条</Badge>
        </>
      }
    >
      {ok === false ? (
        <div className="p-4">
          <Degraded error={error} />
        </div>
      ) : !events.length ? (
        <div className="p-6 text-center">
          <div className="text-[12px] font-semibold text-muted-foreground">暂无盘口异动</div>
          <div className="mt-1 text-[10.5px] text-muted-foreground/70">
            {data?.note || "非交易时段或数据源暂未返回"}
          </div>
        </div>
      ) : (
        <div>
          {/* 标签筛选条 */}
          <div className="flex flex-wrap items-center gap-1.5 px-3.5 py-2 border-b bg-muted/20">
            <button
              type="button"
              onClick={() => setActiveKind("全部")}
              title="全部已加载异动"
              className={cn(
                "text-[10.5px] font-semibold px-2 py-0.5 rounded-full border transition-colors",
                activeKind === "全部"
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card text-muted-foreground border-border hover:bg-muted",
              )}
            >
              全部 {events.length}
            </button>
            {activeKinds.map((k) => {
              const loaded = events.filter((e) => e.kind === k).length;
              return (
                <button
                  key={k}
                  type="button"
                  onClick={() => setActiveKind(k)}
                  title={
                    loaded < (kinds[k] || 0)
                      ? `全市场 ${kinds[k]} 条，已加载最近 ${loaded} 条`
                      : `${kinds[k]} 条`
                  }
                  className={cn(
                    "text-[10.5px] font-semibold px-2 py-0.5 rounded-full border transition-colors tabular-nums",
                    activeKind === k
                      ? "bg-primary text-primary-foreground border-primary"
                      : "bg-card text-muted-foreground border-border hover:bg-muted",
                  )}
                >
                  {k} {kinds[k]}
                  {loaded < (kinds[k] || 0) && (
                    <span className="ml-1 opacity-60">·{loaded}</span>
                  )}
                </button>
              );
            })}
          </div>

          {/* 分组统计条 */}
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-1.5 px-3.5 py-2 border-b bg-muted/10">
            {CHANGE_GROUPS.map((g) => {
              const hit = g.kinds.filter((k) => (kinds[k] || 0) > 0);
              const sum = hit.reduce((a, k) => a + (kinds[k] || 0), 0);
              return (
                <div key={g.group} className="rounded border border-border bg-card px-2 py-1.5 min-w-0">
                  <div className="text-[9.5px] text-muted-foreground truncate">{g.group}</div>
                  <div className="text-[12px] font-semibold tabular-nums">{sum}</div>
                  <div className="text-[9px] text-muted-foreground/70 truncate">
                    {hit.length ? hit.join(" ") : "—"}
                  </div>
                </div>
              );
            })}
          </div>

          {/* 事件流 */}
          <div className="flex items-center gap-2 px-3.5 py-1.5 border-b bg-muted/10">
            <span className="text-[10.5px] font-semibold">
              {activeKind === "全部" ? "全部异动" : activeKind}
            </span>
            <span className="text-[10px] text-muted-foreground tabular-nums">
              显示 {Math.min(shown.length, 120)} / 已加载 {shown.length}
              {activeKind !== "全部" && ` · 全市场 ${kinds[activeKind] ?? 0}`}
            </span>
            <span className="ml-auto text-[9.5px] text-muted-foreground/70 truncate">
              {data?.date} · {data?.is_today ? "当日盘中" : "收盘定稿"}
            </span>
          </div>
          <div className="max-h-[320px] overflow-y-auto">
            {shown.slice(0, 120).map((e, i) => {
              const detail = fmtChangeInfo(e);
              return (
                <div
                  key={`${e.symbol}-${e.kind}-${e.time_raw}-${i}`}
                  className="flex items-center gap-2.5 px-3.5 py-[7px] border-b last:border-b-0 hover:bg-muted/30"
                >
                  <span className="font-mono text-[10px] text-muted-foreground tabular-nums w-[52px] shrink-0">
                    {e.time?.slice(0, 5)}
                  </span>
                  {e.tone === "up" ? (
                    <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-red-500" />
                  ) : e.tone === "down" ? (
                    <ArrowDownRight className="h-3.5 w-3.5 shrink-0 text-green-600" />
                  ) : (
                    <Activity className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="text-[12px] font-semibold truncate max-w-[86px]">{e.name}</span>
                  <span className="font-mono text-[9.5px] text-muted-foreground shrink-0">{e.code}</span>
                  <Badge tone={e.tone === "up" ? "danger" : e.tone === "down" ? "accent" : "muted"}>
                    {e.kind}
                  </Badge>
                  {detail && (
                    <span className="text-[10px] text-muted-foreground/80 truncate hidden md:inline">
                      {detail}
                    </span>
                  )}
                  <span className="ml-auto font-mono text-[12px] font-semibold tabular-nums shrink-0">
                    {fmtNum(e.price)}
                  </span>
                  <span className={cn("font-mono text-[12px] font-semibold tabular-nums shrink-0", pctCls(e.pct))}>
                    {fmtPct(e.pct)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </Panel>
  );
}

/** 子源不可用时的占位（降级提示，不阻塞其他面板）。 */
function Degraded({ error }: { error?: string }) {
  return (
    <div className="flex h-full min-h-[72px] items-center justify-center rounded-md border border-dashed text-[11px] text-muted-foreground/70 px-3 py-4 text-center">
      <span>
        <AlertTriangle className="h-4 w-4 mx-auto mb-1 opacity-50" />
        {error || "数据暂不可用"}
      </span>
    </div>
  );
}


/** 涨幅阈值档（后端按 3% 下发，前端可再筛）。 */
const GAINER_PCT_STEPS = [3, 5, 7, 10];

/** 实时涨幅猎手 —— 全市场涨幅榜 + 昨日涨停/竞价/行业/催化标注。 */
function GainersPanel({
  data,
  ok,
  error,
  isLive,
}: {
  data?: GainerData | null;
  ok?: boolean;
  error?: string;
  isLive?: boolean;
}) {
  const [minPct, setMinPct] = useState(5);
  const [onlyLimit, setOnlyLimit] = useState(false);

  const stocks = data?.stocks || [];
  const shown = useMemo(
    () =>
      stocks.filter(
        (s) => (s.chg ?? 0) >= minPct && (!onlyLimit || s.yesterday_limit),
      ),
    [stocks, minPct, onlyLimit],
  );
  const limitCount = useMemo(
    () => stocks.filter((s) => s.yesterday_limit).length,
    [stocks],
  );
  const tagStats = data?.tag_stats || [];
  const hotConcepts = (data?.concept_strength || []).slice(0, 8);

  return (
    <Panel
      title="实时涨幅猎手"
      icon={Rocket}
      hint={`全市场涨幅 · 数据日 ${data?.data_date ?? "—"}`}
      className="xl:col-span-12"
      action={
        <>
          <Badge tone={isLive ? "accent" : "muted"}>{isLive ? "盘中实时" : "收盘定稿"}</Badge>
          <Badge tone="warn">命中 {(data?.total ?? 0).toLocaleString()} 只</Badge>
        </>
      }
    >
      {ok === false ? (
        <div className="p-4">
          <Degraded error={error} />
        </div>
      ) : !stocks.length ? (
        <div className="p-6 text-center">
          <div className="text-[12px] font-semibold text-muted-foreground">
            当前无涨幅 ≥ {data?.min_pct ?? 3}% 的个股
          </div>
          <div className="mt-1 text-[10.5px] text-muted-foreground/70">
            非交易时段或市场普遍平淡
          </div>
        </div>
      ) : (
        <div>
          {/* 筛选条 */}
          <div className="flex flex-wrap items-center gap-1.5 px-3.5 py-2 border-b bg-muted/20">
            <span className="text-[10px] text-muted-foreground mr-0.5">涨幅≥</span>
            {GAINER_PCT_STEPS.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setMinPct(p)}
                className={cn(
                  "text-[10.5px] font-semibold px-2 py-0.5 rounded-full border transition-colors tabular-nums",
                  minPct === p
                    ? "bg-primary text-primary-foreground border-primary"
                    : "bg-card text-muted-foreground border-border hover:bg-muted",
                )}
              >
                {p}%
              </button>
            ))}
            <button
              type="button"
              onClick={() => setOnlyLimit((v) => !v)}
              title="只看昨日涨停的票"
              className={cn(
                "text-[10.5px] font-semibold px-2 py-0.5 rounded-full border transition-colors",
                onlyLimit
                  ? "bg-red-600 text-white border-red-600"
                  : "bg-card text-muted-foreground border-border hover:bg-muted",
              )}
            >
              昨涨停 {limitCount}
            </button>
            <span className="ml-auto text-[10px] text-muted-foreground tabular-nums">
              显示 {shown.length} / {stocks.length}
              {data && data.n_returned != null && data.n_returned < (data.total ?? 0)
                ? ` · 全市场 ${data.total}`
                : ""}
            </span>
          </div>

          {/* 领涨板块 + 今日主线 */}
          {(tagStats.length > 0 || hotConcepts.length > 0) && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-4 gap-y-1.5 px-3.5 py-2 border-b bg-muted/10">
              {tagStats.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span className="text-[9.5px] text-muted-foreground shrink-0">领涨行业</span>
                  {tagStats.slice(0, 8).map((t) => (
                    <span
                      key={t.tag}
                      title={`${t.tag} · ${t.count} 只 · 均涨幅 ${fmtPct(t.avg_chg)}`}
                      className="text-[10px] px-1.5 py-0.5 rounded border border-border bg-card tabular-nums"
                    >
                      <span className="font-semibold">{t.tag}</span>
                      <span className="ml-1 text-muted-foreground">{t.count}</span>
                      <span className="ml-1 text-red-500">{fmtPct(t.avg_chg, 1)}</span>
                    </span>
                  ))}
                </div>
              )}
              {hotConcepts.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span className="text-[9.5px] text-muted-foreground shrink-0">今日主线</span>
                  {hotConcepts.map((c) => (
                    <span
                      key={c.tag}
                      title={`${c.tag} · ${c.n ?? 0} 只 · 均涨幅 ${fmtPct(c.avg_chg)} · 涨停 ${c.limit_count ?? 0} 家`}
                      className="text-[10px] px-1.5 py-0.5 rounded border border-orange-200 bg-orange-50/60 tabular-nums"
                    >
                      <span className="font-semibold text-orange-700">{c.tag}</span>
                      <span className="ml-1 text-muted-foreground">{c.n ?? 0}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 个股表 */}
          <div className="max-h-[420px] overflow-y-auto">
            <table className="w-full text-[11.5px]">
              <thead className="sticky top-0 bg-card z-10">
                <tr className="border-b border-border">
                  <th className="text-left font-medium text-[10px] text-muted-foreground px-2.5 py-1.5 w-[132px]">
                    名称
                  </th>
                  <th className="text-left font-medium text-[10px] text-muted-foreground px-2 py-1.5 w-[62px]">
                    代码
                  </th>
                  <th className="text-right font-medium text-[10px] text-muted-foreground px-2 py-1.5 w-[64px]">
                    现价
                  </th>
                  <th className="text-right font-medium text-[10px] text-muted-foreground px-2 py-1.5 w-[66px]">
                    涨幅
                  </th>
                  <th className="text-right font-medium text-[10px] text-muted-foreground px-2 py-1.5 w-[58px]">
                    竞价
                  </th>
                  <th className="text-left font-medium text-[10px] text-muted-foreground px-2 py-1.5">
                    行业 / 催化
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((s) => (
                  <tr key={s.code} className="border-b border-border/50 last:border-b-0 hover:bg-muted/30">
                    <td className="px-2.5 py-1.5 w-[132px]">
                      <span className="font-semibold">{s.name}</span>
                      {s.yesterday_limit && (
                        <span className="ml-1.5 text-[9px] px-1 py-px rounded bg-red-600 text-white align-middle">
                          昨涨停
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-1.5 w-[62px] font-mono text-[10px] text-muted-foreground">
                      {s.code}
                    </td>
                    <td className="px-2 py-1.5 w-[64px] text-right font-mono tabular-nums">
                      {fmtNum(s.price)}
                    </td>
                    <td
                      className={cn(
                        "px-2 py-1.5 w-[66px] text-right font-mono font-semibold tabular-nums",
                        pctCls(s.chg),
                      )}
                    >
                      {fmtPct(s.chg)}
                    </td>
                    <td
                      className={cn(
                        "px-2 py-1.5 w-[58px] text-right font-mono tabular-nums",
                        pctCls(s.auction_chg),
                      )}
                    >
                      {fmtPct(s.auction_chg, 1)}
                    </td>
                    <td className="px-2 py-1.5 min-w-0">
                      <span className="text-[10.5px]">{s.industry_l2 || s.concepts?.[0] || "—"}</span>
                      {(s.catalysts || []).length > 0 && (
                        <span className="ml-1.5 text-[9.5px] text-orange-700">
                          {(s.catalysts || []).slice(0, 2).map((c) => c.tag).join(" · ")}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!shown.length && (
              <div className="p-6 text-center text-[11px] text-muted-foreground">
                没有符合条件的个股
              </div>
            )}
          </div>
        </div>
      )}
    </Panel>
  );
}

function Badge({
  children,
  tone = "muted",
}: {
  children: React.ReactNode;
  tone?: "muted" | "accent" | "warn" | "danger";
}) {
  const cls =
    tone === "accent"
      ? "text-orange-700 bg-orange-50 border-orange-200"
      : tone === "warn"
        ? "text-amber-700 bg-amber-50 border-amber-200"
        : tone === "danger"
          ? "text-red-700 bg-red-50 border-red-200"
          : "text-muted-foreground bg-muted border-border";
  return (
    <span className={cn("text-[10px] font-semibold px-1.5 py-0.5 rounded-full border whitespace-nowrap", cls)}>
      {children}
    </span>
  );
}

/** 总览小格：标签 + 数值 + 说明，三行固定高度，不会挤成两行。 */
function MiniStat({ label, value, tone }: { label: string; value: React.ReactNode; tone?: string }) {
  return (
    <div className="rounded border border-border bg-muted/25 px-2 py-1.5 min-w-0">
      <div className="text-[9.5px] text-muted-foreground truncate leading-tight">{label}</div>
      <div className={cn("font-mono text-[14px] font-bold tabular-nums leading-tight mt-0.5", tone)}>{value}</div>
    </div>
  );
}

/** 四条均线的位置格：站上=红 / 跌破=绿。 */
function MaCells({
  price,
  ind,
  rows = MA_ROWS,
}: {
  price?: number | null;
  ind?: Indicators;
  rows?: readonly { key: "ma5" | "ma10" | "ma20" | "ma60"; label: string }[];
}) {
  return (
    <div className="flex gap-[3px]">
      {rows.map(({ key, label }) => {
        const v = ind?.[key];
        const above = price != null && v != null ? price > v : null;
        return (
          <div
            key={key}
            className="w-[50px] rounded border border-border bg-muted/30 px-1 py-[3px] text-center"
            title={`${label} ${fmtNum(v, 3)} · ${above === null ? "—" : above ? "现价站上" : "现价跌破"}`}
          >
            <div className="text-[8.5px] leading-tight text-muted-foreground">{label}</div>
            <div
              className={cn(
                "font-mono text-[11px] font-semibold tabular-nums leading-tight",
                above === null ? "text-muted-foreground" : above ? "text-red-600" : "text-green-700",
              )}
            >
              {fmtNum(v, 2)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** 区间位置条：轨道=当日高→低，实心块=现价，蓝线=分时均价(VWAP)。 */
function RangeBar({ ind }: { ind?: Indicators }) {
  const lo = ind?.low;
  const hi = ind?.high;
  const px = ind?.price;
  const vwap = ind?.vwap;
  if (lo == null || hi == null || px == null || hi <= lo) {
    return <span className="text-[10.5px] text-muted-foreground">—</span>;
  }
  const posOf = (v: number) => Math.min(100, Math.max(0, ((v - lo) / (hi - lo)) * 100));
  const p = posOf(px);
  const v = vwap != null ? posOf(vwap) : null;
  return (
    <div className="flex items-center gap-1.5">
      <div
        className="relative h-[15px] w-[76px] rounded-sm bg-muted border border-border overflow-hidden"
        title={`低 ${fmtNum(lo, 2)} · 均价 ${fmtNum(vwap, 3)} · 高 ${fmtNum(hi, 2)}`}
      >
        <span
          className="absolute inset-y-0 left-0 bg-gradient-to-r from-green-500/10 to-red-500/20"
          style={{ width: `${p}%` }}
        />
        {v != null && (
          <span className="absolute inset-y-0 w-[1.5px] bg-blue-500" style={{ left: `${v}%` }} />
        )}
        <span className="absolute inset-y-0 w-[2px] bg-foreground" style={{ left: `${p}%` }} />
      </div>
      <span
        className={cn(
          "font-mono text-[10.5px] font-semibold tabular-nums",
          vwap != null && px >= vwap ? "text-red-600" : "text-green-700",
        )}
      >
        {ind?.price_pos != null ? `${ind.price_pos.toFixed(0)}%` : "—"}
      </span>
    </div>
  );
}

/** 信号类型标签组。 */
function SignalChips({
  tags,
  max = 3,
  emptyText = "无信号",
}: {
  tags: { label: string; count: number }[];
  max?: number;
  emptyText?: string;
}) {
  if (!tags.length) {
    return (
      <span className="text-[9.5px] font-semibold px-1.5 py-0.5 rounded border text-green-700 bg-green-50 border-green-200 whitespace-nowrap">
        {emptyText}
      </span>
    );
  }
  const shown = tags.slice(0, max);
  const rest = tags.slice(max).reduce((s, t) => s + t.count, 0);
  return (
    <div className="flex flex-wrap gap-1">
      {shown.map((t) => (
        <span
          key={t.label}
          className={cn(
            "text-[9.5px] font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap",
            typeTone(t.label).chip,
          )}
        >
          {t.label} {t.count}
        </span>
      ))}
      {rest > 0 && (
        <span className="text-[9.5px] font-semibold px-1.5 py-0.5 rounded border border-border bg-muted text-muted-foreground whitespace-nowrap">
          +{rest}
        </span>
      )}
    </div>
  );
}

/** 次级指标条上的一颗 chip。 */
function Chip({ label, value, tone }: { label: string; value: React.ReactNode; tone?: string }) {
  return (
    <span className="inline-flex items-baseline gap-1 text-[11px] text-muted-foreground whitespace-nowrap">
      <span>{label}</span>
      <span className={cn("font-mono font-semibold tabular-nums", tone ?? "text-foreground")}>{value}</span>
    </span>
  );
}

export function Workbench() {
  const moduleApi = useModuleLayout();
  const [data, setData] = useState<WorkbenchPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [lastAt, setLastAt] = useState("");
  const [openAlert, setOpenAlert] = useState<string | null>(null);
  /** 折叠的持仓代码集合（默认全部展开） */
  const [collapsedCodes, setCollapsedCodes] = useState<Set<string>>(new Set());
  const inFlight = useRef(false);
  // 轮询频率由后端按交易时段给：盘中 10s，盘后 60s
  const pollMs = useRef(POLL_MS);

  const load = useCallback(async (force = false) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const r = await api.tools.get<WorkbenchPayload>(
        `/workbench${force ? "?refresh=1" : ""}`,
      );
      setData(r);
      setErr("");
      setLastAt(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
      if (r.session?.poll_ms) pollMs.current = r.session.poll_ms;
    } catch (e) {
      setErr(e instanceof Error ? e.message : "加载失败");
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let timer: number | undefined;
    const tick = async () => {
      await load();
      timer = window.setTimeout(tick, pollMs.current);
    };
    void tick();
    return () => {
      if (timer) window.clearTimeout(timer);
    };
  }, [load]);

  const session = data?.session;
  const isLive = !!session?.is_live;
  const indices = data?.indices?.data?.indices ?? [];
  const emotion = data?.emotion?.data;
  const ladder = data?.ladder?.data;
  const movers = data?.movers?.data;
  const changes = data?.changes?.data;
  const attack = data?.attack?.data;
  const alerts = data?.alerts?.data?.alerts ?? [];
  const alertStats = data?.alerts?.data?.stats;
  const alertFresh = data?.alerts?.data?.fresh;
  const pool = data?.pool?.data;
  const volume = data?.volume_rank?.data;
  const gainers = data?.gainers?.data;
  const breadth = data?.sentiment?.data?.intraday;
  const indicators = data?.indicators?.data ?? {};
  const intradayRaw = data?.intraday?.data;

  /**
   * 分时序列做引用稳定化：只有 rev（日期+根数+末根时间/价/量）变化才换对象，
   * 否则每 10s 轮询都会让所有分时图整张重绘。
   */
  const intradayRef = useRef<Record<string, IntradaySeries>>({});
  const stableIntraday = useMemo(() => {
    const prev = intradayRef.current;
    const out: Record<string, IntradaySeries> = {};
    for (const [code, s] of Object.entries(intradayRaw ?? {})) {
      out[code] = prev[code] && prev[code].rev === s.rev ? prev[code] : s;
    }
    intradayRef.current = out;
    return out;
  }, [intradayRaw]);

  const holdings = useMemo(
    () => (pool?.positions ?? []).filter((p) => p.category === "holding"),
    [pool],
  );
  const observations = useMemo(
    () => (pool?.positions ?? []).filter((p) => p.category === "observation"),
    [pool],
  );

  /** 告警按个股分组（持仓优先），每组取最新 6 条。 */
  const alertGroups = useMemo(() => {
    const byCode = new Map<string, Alert[]>();
    for (const a of alerts) {
      if (!a.code) continue;
      const list = byCode.get(a.code) ?? [];
      list.push(a);
      byCode.set(a.code, list);
    }
    const order = [...holdings.map((h) => h.code), ...observations.map((o) => o.code)];
    const groups: { code: string; name: string; rows: Alert[]; highs: number }[] = [];
    for (const code of order) {
      const rows = (byCode.get(code) ?? []).slice(0, 6);
      if (!rows.length) continue;
      const nm =
        holdings.find((h) => h.code === code)?.name ??
        observations.find((o) => o.code === code)?.name ??
        code;
      groups.push({
        code,
        name: nm,
        rows,
        highs: rows.filter((r) => r.level === "high").length,
      });
    }
    return groups;
  }, [alerts, holdings, observations]);

  /** 组合汇总（等权）。 */
  const summary = useMemo(() => {
    const n = holdings.length;
    const avgPnl = n ? holdings.reduce((s, h) => s + (h.pnl_pct ?? 0), 0) / n : 0;
    const avgPct = n ? holdings.reduce((s, h) => s + (h.pct ?? 0), 0) / n : 0;
    const bear = holdings.filter((h) => maState(h.price, indicators[h.code]).tone === "dn").length;
    const stat = alertStats?.per_stock ?? {};
    const totAlerts = Object.values(stat).reduce((s, v) => s + v.n, 0);
    const totHigh = Object.values(stat).reduce((s, v) => s + v.high, 0);
    return { n, avgPnl, avgPct, bear, totAlerts, totHigh };
  }, [holdings, indicators, alertStats]);

  /** 是否拿到了**盘中口径**的均线/RSI。
   *  false = 当前没有当日实时价（盘前/盘后/非交易日），
   *  MA/RSI 就是收盘定稿的日线指标 → 后端不下发，本页不展示。 */
  const hasIntradayMA = useMemo(
    () => Object.values(indicators).some((i) => i?.basis === "intraday"),
    [indicators],
  );

  /** 每只持仓命中的信号类型：直接用后端统计的全量明细（不依赖截断后的告警列表）。 */
  const holdingSignalTags = useMemo(() => {
    const map = new Map<string, { label: string; count: number }[]>();
    for (const [code, s] of Object.entries(alertStats?.per_stock ?? {})) {
      if (s.types?.length) map.set(code, s.types);
    }
    return map;
  }, [alertStats]);

  /** 持仓最新一条告警（展开行里显示）。 */
  const latestAlertOf = useMemo(() => {
    const map = new Map<string, Alert>();
    for (const a of alerts) {
      if (a.code && !map.has(a.code)) map.set(a.code, a);
    }
    return map;
  }, [alerts]);

  if (loading && !data) {
    return (
      <div className="p-6 flex h-[60vh] items-center justify-center text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin mr-2" />
        加载工作台…
      </div>
    );
  }

  const mainSectors = (attack?.sectors ?? []).filter((s) => s.main_candidate).length;
  const heroCount = emotion?.zt_count ?? "—";

  return (
    <div className="p-3.5 flex flex-col gap-3">
      {/* ================= ① 吸顶状态条 ================= */}
      <div className="sticky top-0 z-20 rounded-lg border bg-card shadow-sm overflow-hidden">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3.5 py-2">
          <div className="flex items-center gap-2">
            <Crosshair className="h-[18px] w-[18px] text-primary" aria-hidden="true" />
            <h1 className="text-[14px] font-semibold whitespace-nowrap">盯盘工作台</h1>
          </div>

          {/* 时段 + 数据时效 */}
          <div className="flex items-center gap-2 rounded-md border bg-muted/40 px-2 py-[3px]">
            <span
              className={cn(
                "h-[7px] w-[7px] rounded-full shrink-0",
                isLive ? "bg-green-500 animate-pulse" : "bg-muted-foreground/40",
              )}
            />
            <span className="text-[12px] font-semibold whitespace-nowrap">{session?.phase ?? "—"}</span>
            <span
              className={cn(
                "text-[10px] font-semibold px-1.5 py-px rounded border whitespace-nowrap",
                isLive
                  ? "text-green-700 bg-green-50 border-green-200"
                  : "text-amber-700 bg-amber-50 border-amber-200",
              )}
            >
              {isLive ? "盘中实时" : "收盘定稿"}
            </span>
            <span className="font-mono text-[10.5px] text-muted-foreground tabular-nums">
              {session?.clock ?? ""}
            </span>
            {data?.data_date && (
              <span
                className="font-mono text-[10px] text-muted-foreground tabular-nums"
                title="页面上的全部盘面数据对应的交易日"
              >
                数据日 {data.data_date}
              </span>
            )}
          </div>

          {/* 四大指数 */}
          {indices.length > 0 && (
            <div className="flex items-center gap-0 divide-x border rounded-md overflow-hidden">
              {indices.map((ix) => (
                <div key={ix.name} className="flex items-baseline gap-1.5 px-2.5 py-[3px]">
                  <span className="text-[10.5px] text-muted-foreground">{ix.name}</span>
                  <span className="font-mono text-[12px] font-semibold tabular-nums">
                    {fmtNum(ix.price)}
                  </span>
                  <span className={cn("font-mono text-[11px] font-semibold tabular-nums", pctCls(ix.change_pct))}>
                    {fmtPct(ix.change_pct)}
                  </span>
                </div>
              ))}
            </div>
          )}

          <div className="ml-auto flex items-center gap-2.5">
            {err && <span className="text-[11px] text-destructive">{err}</span>}
            <span className="text-[10.5px] text-muted-foreground tabular-nums">
              {data?.generated_at ?? ""}
              {data?.age_seconds != null && ` · 数据 ${Math.round(data.age_seconds)}s 前`}
              {lastAt && ` · 刷新 ${lastAt}`}
            </span>
            <button
              onClick={() => void load(true)}
              className="inline-flex items-center gap-1.5 rounded-md border bg-card px-2.5 py-1 text-[11px] hover:bg-muted transition-colors"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              刷新
            </button>
            <LayoutToolbar api={moduleApi} />
          </div>
        </div>
        {session?.hint && (
          <div className="px-3.5 py-1 border-t bg-muted/25 text-[10.5px] text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-0.5">
            <span>{session.hint}</span>
            {!hasIntradayMA && (
              <span className="text-amber-700">
                收盘口径的 MA/RSI 属盘后数据，本页不展示
              </span>
            )}
          </div>
        )}
      </div>

      <ModuleDndContext api={moduleApi}>
      <ModuleSection id="overview" api={moduleApi}>
      {/* ================= ② 总览四格 + ③ 次级指标条 ================= */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-12 gap-3">
        {/* 盘中宽度 */}
        <div className="xl:col-span-4 rounded-lg border bg-card p-3">
          <div className="flex items-center gap-2">
            <Activity className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span className="text-[11px] font-semibold text-muted-foreground tracking-wide">
              盘中宽度 · 全市场
            </span>
            <span className="ml-auto">
              <Badge tone={isLive ? "accent" : "muted"}>{isLive ? "实时" : "收盘"}</Badge>
            </span>
          </div>
          {breadth ? (
            <>
              <div className="mt-1.5 flex items-baseline gap-2">
                <span className="font-mono text-[27px] font-bold tabular-nums text-red-500 leading-none">
                  {breadth.up}
                </span>
                <span className="text-[11px] text-muted-foreground">涨</span>
                <span className="font-mono text-[27px] font-bold tabular-nums text-green-600 leading-none ml-2">
                  {breadth.down}
                </span>
                <span className="text-[11px] text-muted-foreground">跌</span>
                <span className="ml-auto font-mono text-[10px] text-muted-foreground tabular-nums">
                  {breadth.total} 家 · 平 {breadth.flat}
                </span>
              </div>
              <div className="mt-2 flex h-[7px] rounded-full overflow-hidden bg-muted">
                <span
                  className="block h-full bg-red-500"
                  style={{ width: `${breadth.total ? (breadth.up / breadth.total) * 100 : 0}%` }}
                />
                <span
                  className="block h-full bg-muted-foreground/40"
                  style={{ width: `${breadth.total ? (breadth.flat / breadth.total) * 100 : 0}%` }}
                />
                <span
                  className="block h-full bg-green-600"
                  style={{ width: `${breadth.total ? (breadth.down / breadth.total) * 100 : 0}%` }}
                />
              </div>
              <div className="mt-2 grid grid-cols-2 gap-1.5">
                <MiniStat label="涨停家数" value={breadth.limit_up} tone="text-red-500" />
                <MiniStat label="跌停家数" value={breadth.limit_down} tone="text-green-600" />
              </div>
            </>
          ) : (
            <div className="mt-2">
              <Degraded error="盘中宽度暂不可用" />
            </div>
          )}
        </div>

        {/* 情绪周期 */}
        <div className="xl:col-span-4 rounded-lg border bg-card p-3">
          <div className="flex items-center gap-2">
            <Flame className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span className="text-[11px] font-semibold text-muted-foreground tracking-wide">
              情绪周期 · 连板
            </span>
            <span className="ml-auto flex items-center gap-1.5">
              <Badge tone={emotion?.is_today ? "accent" : "warn"}>
                {emotion?.is_today ? "盘中口径" : "收盘定稿"}
              </Badge>
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                {emotion?.date ?? ""}
              </span>
            </span>
          </div>
          <div className="mt-2 grid grid-cols-3 gap-1.5">
            <MiniStat label="涨停" value={heroCount} tone="text-red-500" />
            <MiniStat
              label="炸板"
              value={emotion?.zb_count ?? "—"}
              tone="text-amber-600"
            />
            <MiniStat label="跌停" value={emotion?.dt_count ?? "—"} tone="text-green-600" />
            <MiniStat label="最高板" value={emotion?.max_boards ?? "—"} tone="text-orange-600" />
            <MiniStat label="连板家数" value={emotion?.lianban_count ?? "—"} tone="text-red-500" />
            <MiniStat
              label="封板率"
              value={emotion?.seal_rate != null ? `${(emotion.seal_rate * 100).toFixed(0)}%` : "—"}
              tone="text-amber-600"
            />
          </div>
        </div>

        {/* 我的持仓 */}
        <div className="xl:col-span-4 rounded-lg border bg-card p-3">
          <div className="flex items-center gap-2">
            <Wallet className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span className="text-[11px] font-semibold text-muted-foreground tracking-wide">
              我的持仓 · 等权
            </span>
            <span className="ml-auto">
              <Badge tone="accent">{summary.n} 只</Badge>
            </span>
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span
              className={cn(
                "font-mono text-[27px] font-bold tabular-nums leading-none",
                summary.avgPnl >= 0 ? "text-red-500" : "text-green-600",
              )}
            >
              {fmtPct(summary.avgPnl)}
            </span>
            <span className="text-[11px] text-muted-foreground">持仓盈亏</span>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-1.5">
            <MiniStat
              label="组合涨跌"
              value={fmtPct(summary.avgPct)}
              tone={summary.avgPct >= 0 ? "text-red-500" : "text-green-600"}
            />
            <MiniStat label="技术信号" value={summary.totAlerts} tone="text-amber-600" />
            <MiniStat label="其中高危" value={summary.totHigh} tone="text-red-500" />
            <MiniStat
              label="均线空头"
              value={hasIntradayMA ? `${summary.bear}/${summary.n}` : "—"}
              tone={summary.bear ? "text-green-600" : "text-muted-foreground"}
            />
          </div>
        </div>
      </div>

      {/* 次级指标条 */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-lg border bg-card px-3.5 py-2">
        <Chip
          label={`昨日涨停(${ladder?.prev_date?.slice(5) ?? "—"})`}
          value={ladder?.summary?.n_prev ?? "—"}
        />
        <Chip label="覆盖" value={ladder?.summary?.coverage ?? "—"} />
        <Chip label="晋级" value={ladder?.summary?.promoted ?? "—"} tone="text-red-500" />
        <Chip label="炸板" value={ladder?.summary?.broken ?? "—"} tone="text-amber-600" />
        <Chip
          label="晋级率"
          value={
            ladder?.summary?.promotion_rate != null
              ? `${(ladder.summary.promotion_rate * 100).toFixed(1)}%`
              : "—"
          }
          tone="text-amber-600"
        />
        <Chip label="中位涨幅" value={fmtPct(ladder?.summary?.median_pct)} />
        <Chip label="主线板块" value={`${mainSectors}/${attack?.sector_count ?? 0}`} tone="text-orange-600" />
        <Chip label="技术信号" value={alertStats?.total ?? 0} tone="text-amber-600" />
        <Chip label="高危" value={summary.totHigh} tone="text-red-500" />
        <Chip label="盘中异动" value={movers?.movers?.length ?? 0} />
        <Chip
          label="盘口异动"
          value={changes?.n_total ?? 0}
          tone="text-red-600"
        />
      </div>

      </ModuleSection>
      <ModuleSection id="holdings" api={moduleApi}>
      {/* ================= ④ ★ 我的持仓（竖排卡片，可折叠 + 分时图） ================= */}
      <Panel
        title="我的持仓"
        icon={Wallet}
        hint={`${holdings.length} 只 · 竖排卡片 · 点卡片展开分时图/分时量`}
        action={
          <>
            <Badge>监控池 + 成本</Badge>
            <button
              onClick={() =>
                setCollapsedCodes(
                  (prev) => (prev.size === 0 ? new Set(holdings.map((h) => h.code)) : new Set()),
                )
              }
              className="inline-flex items-center gap-1 rounded-md border bg-card px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground hover:bg-muted transition-colors"
            >
              {collapsedCodes.size === 0 ? "全部折叠" : "全部展开"}
            </button>
            <Badge tone={isLive ? "accent" : "muted"}>{isLive ? "盘中口径" : "收盘口径"}</Badge>
          </>
        }
      >
        {holdings.length === 0 ? (
          <div className="p-4">
            <Degraded error="暂无持仓" />
          </div>
        ) : (
          <div className="flex flex-col divide-y">
            {/* 列标签（与每张卡的折叠头一一对应） */}
            <div className="flex items-center gap-2.5 px-3 py-1.5 bg-muted/50 border-b text-[9.5px] font-semibold text-muted-foreground">
              <span className="w-[3px] shrink-0" />
              <span className="w-[128px] shrink-0">名称 / 代码</span>
              <span className="text-right w-[66px] shrink-0">现价 / 当日</span>
              <span className="text-right w-[54px] shrink-0">盈亏 / 成本</span>
              <span className="w-[74px] shrink-0">均线状态</span>
              <span className="hidden lg:block w-[209px] shrink-0">MA5 / 10 / 20 / 60</span>
              <span className="hidden md:block text-right w-[52px] shrink-0">RSI14</span>
              <span className="hidden md:block text-right w-[44px] shrink-0">量比</span>
              <span className="hidden xl:block text-right w-[58px] shrink-0">均价偏离</span>
              <span className="hidden xl:block w-[112px] shrink-0">区间位置</span>
              <span className="ml-auto shrink-0 pr-5">信号</span>
            </div>
            {holdings.map((h) => {
              const ind = indicators[h.code];
              const ma = maState(h.price, ind);
              const rsi = rsiState(ind);
              const stat = alertStats?.per_stock?.[h.code];
              const nAlerts = stat?.n ?? 0;
              const nHigh = stat?.high ?? 0;
              const tags = holdingSignalTags.get(h.code) ?? [];
              const collapsed = collapsedCodes.has(h.code);
              const rail = nHigh > 0 ? "bg-red-500" : nAlerts > 0 ? "bg-amber-400" : "bg-green-500";
              const series = stableIntraday[h.code];
              const bars = series?.bars ?? [];
              const chartPrev = series?.prev_close ?? h.prev_close ?? null;
              return (
                <div key={h.code} className={cn("transition-colors", collapsed ? "" : "bg-muted/10")}>
                  {/* ---------- 折叠头：一眼看完这只票的关键指标 ---------- */}
                  <button
                    onClick={() =>
                      setCollapsedCodes((prev) => {
                        const next = new Set(prev);
                        if (next.has(h.code)) next.delete(h.code);
                        else next.add(h.code);
                        return next;
                      })
                    }
                    className="w-full flex items-center gap-2.5 px-3 py-2 hover:bg-muted/40 transition-colors text-left"
                  >
                    <span className={cn("w-[3px] h-[26px] rounded-full shrink-0", rail)} />
                    <span className="min-w-0 w-[128px] shrink-0">
                      <span className="block text-[12.5px] font-semibold truncate leading-tight">
                        {h.name}
                      </span>
                      <span className="block font-mono text-[9.5px] text-muted-foreground leading-tight">
                        {h.code}
                      </span>
                    </span>

                    <span className="text-right shrink-0 w-[66px]">
                      <span className="block font-mono text-[13.5px] font-bold tabular-nums leading-tight">
                        {fmtNum(h.price)}
                      </span>
                      <span className={cn("block font-mono text-[10.5px] font-semibold tabular-nums leading-tight", pctCls(h.pct))}>
                        {fmtPct(h.pct)}
                      </span>
                    </span>

                    <span className="text-right shrink-0 w-[54px]">
                      <span className="block font-mono text-[12px] font-semibold tabular-nums leading-tight">
                        {fmtPct(h.pnl_pct)}
                      </span>
                      <span className="block font-mono text-[9.5px] text-muted-foreground leading-tight">
                        成本 {fmtNum(h.cost_price, 3)}
                      </span>
                    </span>

                    <span className="shrink-0 w-[74px]">
                      <span className={cn("block text-[11.5px] font-semibold leading-tight", toneText(ma.tone))}>
                        {ma.text}
                      </span>
                    </span>

                    <span className="hidden lg:block shrink-0">
                      <MaCells price={h.price} ind={ind} />
                    </span>

                    <span className={cn("hidden md:block text-right font-mono text-[11.5px] font-semibold tabular-nums leading-tight shrink-0 w-[52px]", toneText(rsi.tone))}>
                      {rsi.text}
                    </span>

                    <span
                      className={cn(
                        "hidden md:block text-right font-mono text-[11.5px] font-semibold tabular-nums leading-tight shrink-0 w-[44px]",
                        (ind?.volume_ratio ?? 0) >= 1.2
                          ? "text-red-600"
                          : (ind?.volume_ratio ?? 0) < 0.8
                            ? "text-green-700"
                            : "text-muted-foreground",
                      )}
                    >
                      {fmtNum(ind?.volume_ratio)}
                    </span>

                    <span className={cn("hidden xl:block text-right font-mono text-[11.5px] font-semibold tabular-nums leading-tight shrink-0 w-[58px]", pctCls(ind?.price_vs_vwap))}>
                      {fmtPct(ind?.price_vs_vwap)}
                    </span>

                    <span className="hidden xl:block shrink-0">
                      <RangeBar ind={ind} />
                    </span>

                    <span className="ml-auto shrink-0">
                      <SignalChips tags={tags} max={2} />
                    </span>

                    <span className="shrink-0 text-muted-foreground">
                      {collapsed ? (
                        <ChevronRight className="h-4 w-4" />
                      ) : (
                        <ChevronDown className="h-4 w-4" />
                      )}
                    </span>
                  </button>

                  {/* ---------- 展开体：分时图 + 分时量 + 明细 ---------- */}
                  {!collapsed && (
                    <div className="px-3 pb-3 pt-1">
                      <div className="grid grid-cols-1 xl:grid-cols-12 gap-3">
                        {/* 分时图 + 分时量柱 */}
                        <div className="xl:col-span-8 min-w-0 rounded-md border bg-card p-2">
                          <div className="flex items-center gap-2.5 mb-1 px-0.5">
                            <span className="text-[10.5px] font-semibold text-muted-foreground">
                              当日分时
                            </span>
                            <span className="inline-flex items-center gap-1 text-[9.5px] text-muted-foreground">
                              <span className="inline-block w-[12px] h-[2px] bg-red-600 rounded" />
                              现价
                            </span>
                            <span className="inline-flex items-center gap-1 text-[9.5px] text-muted-foreground">
                              <span className="inline-block w-[12px] h-[2px] bg-amber-500 rounded" />
                              分时均价
                            </span>
                            <span className="inline-flex items-center gap-1 text-[9.5px] text-muted-foreground">
                              <span className="inline-block w-[12px] h-0 border-t border-dashed border-gray-400" />
                              昨收
                            </span>
                            <span className="inline-flex items-center gap-1 text-[9.5px] text-muted-foreground">
                              <span className="inline-block w-[6px] h-[8px] bg-red-500/60 rounded-[1px]" />
                              分时量
                            </span>
                            <span className="inline-flex items-center gap-1 text-[9.5px] text-muted-foreground">
                              <span className="inline-block w-[12px] h-[2px] bg-amber-500 rounded" />
                              量均线
                            </span>
                            <span className="ml-auto font-mono text-[9.5px] text-muted-foreground tabular-nums">
                              {series?.date
                                ? `${series.date.slice(0, 4)}-${series.date.slice(4, 6)}-${series.date.slice(6, 8)}`
                                : ""}
                              {bars.length ? ` · ${bars.length} 根` : ""}
                            </span>
                          </div>
                          {bars.length >= 2 ? (
                            <MinuteTrend bars={bars} prevClose={chartPrev} height={216} />
                          ) : (
                            <div className="h-[216px] flex items-center justify-center text-[11px] text-muted-foreground/70">
                              {data?.intraday?.ok === false
                                ? `分时数据不可用：${data.intraday.error ?? ""}`
                                : "暂无分时数据（停牌或非交易日）"}
                            </div>
                          )}
                        </div>

                        {/* 明细指标 + 最新信号 */}
                        <div className="xl:col-span-4 min-w-0 flex flex-col gap-2">
                          <div className="rounded-md border bg-card p-2.5">
                            <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                              {[
                                { l: "今开", v: fmtNum(ind?.open, 2) },
                                { l: "最高", v: fmtNum(ind?.high, 2) },
                                { l: "最低", v: fmtNum(ind?.low, 2) },
                                { l: "昨收", v: fmtNum(chartPrev, 2) },
                                { l: "分时均价", v: fmtNum(ind?.vwap, 3) },
                                { l: "均价偏离", v: fmtPct(ind?.price_vs_vwap) },
                                { l: "振幅", v: ind?.amplitude != null ? `${ind.amplitude.toFixed(1)}%` : "—" },
                                { l: "换手", v: ind?.turnover != null ? `${ind.turnover.toFixed(1)}%` : "—" },
                                { l: "量比", v: fmtNum(ind?.volume_ratio) },
                                { l: "成交额", v: fmtAmt((ind?.amount ?? 0) * 1e4) },
                              ].map((m) => (
                                <div key={m.l} className="flex items-baseline justify-between gap-2">
                                  <span className="text-[10px] text-muted-foreground">{m.l}</span>
                                  <span className="font-mono text-[11.5px] font-semibold tabular-nums">{m.v}</span>
                                </div>
                              ))}
                            </div>
                          </div>

                          <div className="rounded-md border bg-card p-2.5 min-w-0">
                            <div className="flex items-center gap-2 mb-1">
                              <span className="text-[10px] font-semibold text-muted-foreground">
                                最新信号
                              </span>
                              {nHigh > 0 && <Badge tone="danger">{nHigh} 高危</Badge>}
                              {nAlerts > 0 && <Badge tone="warn">{nAlerts} 条</Badge>}
                              {nAlerts === 0 && <Badge>无信号</Badge>}
                            </div>
                            {latestAlertOf.get(h.code) ? (
                              <div className="text-[11px] leading-relaxed text-muted-foreground bg-muted/30 border rounded px-2.5 py-1.5 max-h-[86px] overflow-y-auto">
                                {cleanMsg(latestAlertOf.get(h.code)!.msg ?? "")}
                              </div>
                            ) : (
                              <div className="text-[11px] text-muted-foreground">
                                监控池无告警，趋势正常。
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Panel>

      </ModuleSection>
      <ModuleSection id="tech" api={moduleApi}>
      {/* ================= ⑤ 技术指标告警流 + 右侧统计栈 ================= */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-3">
        <Panel
          title="技术指标监控"
          icon={Bell}
          hint="买入 / 卖出 / 做T 信号 · 按个股分组 · 点标题展开推理链"
          className="xl:col-span-8"
          action={
            <>
              <Badge>买入 + 卖出 + 做T</Badge>
              {alertFresh?.latest_ts && (
                <Badge tone={alertFresh.level === "live" ? "accent" : "muted"}>
                  最新 {String(alertFresh.latest_ts).slice(11, 16)}
                  {alertFresh.age_minutes != null && ` · ${Math.round(alertFresh.age_minutes)}分前`}
                </Badge>
              )}
            </>
          }
        >
          {data?.alerts?.ok === false ? (
            <div className="p-4">
              <Degraded error={data.alerts.error} />
            </div>
          ) : !alertGroups.length ? (
            <div className="p-6 text-center text-[12px] text-muted-foreground">暂无技术信号</div>
          ) : (
            <div className="max-h-[760px] overflow-y-auto">
              {alertGroups.map((g) => (
                <div key={g.code} className="border-b last:border-b-0">
                  <div className="flex items-center gap-2 px-3.5 py-1.5 bg-muted/40 border-b sticky top-0 z-10">
                    <span className="text-[12px] font-semibold">{g.name}</span>
                    <span className="font-mono text-[9.5px] text-muted-foreground">{g.code}</span>
                    {g.highs > 0 && <Badge tone="danger">高危 {g.highs}</Badge>}
                    <span className="ml-auto font-mono text-[10px] text-muted-foreground tabular-nums">
                      {alertStats?.per_stock?.[g.code]?.n ?? g.rows.length} 条
                    </span>
                  </div>
                  {g.rows.map((a, i) => {
                    const high = a.level === "high";
                    const key = a.id ?? `${g.code}-${i}`;
                    const expanded = openAlert === key;
                    const raw = cleanMsg(a.msg ?? a.detail ?? "");
                    const { title, body } = splitAlert(raw);
                    return (
                      <div key={key} className="border-b last:border-b-0 hover:bg-muted/20">
                        <button
                          type="button"
                          onClick={() => setOpenAlert(expanded ? null : key)}
                          className="w-full flex items-start gap-2.5 px-3.5 py-2 text-left"
                        >
                          <span
                            className={cn(
                              "w-[3px] rounded-full shrink-0 self-stretch min-h-[16px]",
                              high ? "bg-red-500" : "bg-amber-400",
                            )}
                          />
                          <span className="font-mono text-[10px] text-muted-foreground tabular-nums shrink-0 mt-[3px]">
                            {(a.ts ?? "").slice(-8)}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5 flex-wrap">
                              {title && (
                                <span
                                  className={cn(
                                    "text-[11px] font-bold px-1.5 py-[1px] rounded",
                                    high ? "text-red-700 bg-red-50" : "text-amber-700 bg-amber-50",
                                  )}
                                >
                                  {title}
                                </span>
                              )}
                              {a.side === -1 && (
                                <span className="text-[9.5px] font-bold px-1 py-px rounded bg-red-600 text-white">
                                  卖
                                </span>
                              )}
                              {a.side === 1 && (
                                <span className="text-[9.5px] font-bold px-1 py-px rounded bg-red-500 text-white">
                                  买
                                </span>
                              )}
                              {a.price != null && (
                                <span className="font-mono text-[10.5px] text-muted-foreground tabular-nums">
                                  @ {fmtNum(a.price)}
                                </span>
                              )}
                            </span>
                            <span
                              className={cn(
                                "block mt-1 text-[11px] leading-relaxed text-muted-foreground",
                                expanded ? "" : "line-clamp-2",
                              )}
                            >
                              {body || "—"}
                            </span>
                          </span>
                          <span className="shrink-0 text-muted-foreground mt-[3px]">
                            {expanded ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                          </span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </Panel>

        <div className="xl:col-span-4 space-y-3">
          <Panel
            title="技术信号分布"
            icon={Flame}
            hint={`${alertStats?.total ?? 0} 条`}
            action={<Badge>按类型</Badge>}
          >
            {!alertStats?.by_type?.length ? (
              <div className="p-4">
                <Degraded error="暂无信号统计" />
              </div>
            ) : (
              <div>
                {alertStats.by_type.slice(0, 10).map((t) => {
                  const pct = alertStats.total ? (t.count / alertStats.total) * 100 : 0;
                  const tone = typeTone(t.label);
                  return (
                    <div key={t.label} className="flex items-center gap-2.5 px-3.5 py-[6px] border-b last:border-b-0">
                      <span className={cn("text-[11px] font-semibold w-[66px] shrink-0", tone.text)}>
                        {t.label}
                      </span>
                      <span className="flex-1 h-[6px] rounded-full bg-muted overflow-hidden min-w-[40px]">
                        <span className={cn("block h-full rounded-full", tone.bar)} style={{ width: `${pct}%` }} />
                      </span>
                      <span className="font-mono text-[11px] font-semibold w-[30px] text-right tabular-nums">
                        {t.count}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>

          <Panel
            title="持仓信号压力"
            icon={Gauge}
            hint="条数 / 高危占比"
            action={<Badge>{holdings.length} 只持仓</Badge>}
          >
            {holdings.length ? (
              <div>
                {[...holdings]
                  .map((h) => ({ h, s: alertStats?.per_stock?.[h.code] }))
                  .sort((a, b) => (b.s?.n ?? 0) - (a.s?.n ?? 0))
                  .map(({ h, s }) => {
                    const n = s?.n ?? 0;
                    const hi = s?.high ?? 0;
                    const ratio = n ? (hi / n) * 100 : 0;
                    return (
                      <div key={h.code} className="flex items-center gap-2.5 px-3.5 py-[7px] border-b last:border-b-0">
                        <span className="text-[11.5px] font-semibold w-[62px] shrink-0 truncate">{h.name}</span>
                        <span className="flex-1 h-[6px] rounded-full bg-muted overflow-hidden min-w-[40px]">
                          <span
                            className="block h-full rounded-full bg-gradient-to-r from-orange-400 to-red-500"
                            style={{ width: `${ratio}%` }}
                          />
                        </span>
                        <span className="font-mono text-[11px] font-semibold w-[26px] text-right tabular-nums text-muted-foreground">
                          {n}
                        </span>
                        <span className="font-mono text-[10.5px] font-semibold w-[38px] text-right tabular-nums text-red-700 bg-red-50 border border-red-200 rounded-full px-1 py-0.5">
                          {hi}
                        </span>
                      </div>
                    );
                  })}
              </div>
            ) : (
              <div className="p-4">
                <Degraded error="暂无持仓" />
              </div>
            )}
          </Panel>
        </div>
      </div>

      </ModuleSection>
      <ModuleSection id="ladder" api={moduleApi}>
      {/* ================= ⑥ 梯队 + 板块进攻 ================= */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-3">
        <Panel
          title={
            ladder?.is_today === false
              ? `涨停梯队 · ${ladder?.target_date ?? ""} 晋级结果`
              : "昨日涨停梯队 · 今日晋级"
          }
          icon={Layers}
          hint={`${ladder?.summary?.n_prev ?? 0} 只 · 基准 ${ladder?.prev_date ?? "—"}`}
          className="xl:col-span-7"
          action={
            <>
              <Badge tone={ladder?.is_today ? "accent" : "warn"}>
                {ladder?.is_today ? "盘中口径" : "收盘定稿"}
              </Badge>
              <Badge>晋级 {ladder?.summary?.promoted ?? 0}</Badge>
              <Badge tone="warn">炸板 {ladder?.summary?.broken ?? 0}</Badge>
            </>
          }
        >
          {data?.ladder?.ok === false ? (
            <div className="p-4">
              <Degraded error={data.ladder.error} />
            </div>
          ) : !ladder?.available ? (
            <div className="p-4">
              <Degraded error={ladder?.reason} />
            </div>
          ) : (
            <div className="max-h-[430px] overflow-y-auto">
              <table className="w-full text-[12px]">
                <thead className="sticky top-0 bg-muted/60 z-10">
                  <tr className="text-[10px] text-muted-foreground text-left">
                    <th className="font-semibold px-3.5 py-2">板位</th>
                    <th className="font-semibold px-3.5 py-2">名称</th>
                    <th className="font-semibold px-3.5 py-2">板块</th>
                    <th className="font-semibold px-3.5 py-2">代码</th>
                    <th className="font-semibold px-3.5 py-2 text-right">涨幅</th>
                    <th className="font-semibold px-3.5 py-2 text-right">状态</th>
                  </tr>
                </thead>
                <tbody>
                  {(ladder?.ladder ?? []).flatMap((tier) =>
                    tier.stocks.map((s) => (
                      <tr key={`${s.code}-${s.boards}`} className="border-t hover:bg-muted/30">
                        <td className="px-3.5 py-1.5">
                          <span
                            className={cn(
                              "inline-grid place-items-center min-w-[26px] h-[20px] px-1.5 rounded font-mono text-[10.5px] font-bold",
                              s.boards >= 4
                                ? "bg-red-500 text-white"
                                : s.boards === 3
                                  ? "bg-orange-500 text-white"
                                  : s.boards === 2
                                    ? "bg-amber-50 text-amber-700 border border-amber-200"
                                    : "bg-muted text-muted-foreground border border-border",
                            )}
                          >
                            {s.boards > 1 ? `${s.boards}板` : "首板"}
                          </span>
                        </td>
                        <td className="px-3.5 py-1.5 font-semibold truncate">{s.name}</td>
                        <td className="px-3.5 py-1.5 text-muted-foreground truncate">{s.sector}</td>
                        <td className="px-3.5 py-1.5 font-mono text-[11px] text-muted-foreground">{s.code}</td>
                        <td className={cn("px-3.5 py-1.5 text-right font-mono tabular-nums", pctCls(s.pct))}>
                          {fmtPct(s.pct)}
                        </td>
                        <td className="px-3.5 py-1.5 text-right">
                          {s.status === "promoted" ? (
                            <Badge tone="danger">晋级</Badge>
                          ) : s.status === "broken" ? (
                            <Badge tone="warn">炸板</Badge>
                          ) : (
                            <Badge>待定</Badge>
                          )}
                        </td>
                      </tr>
                    )),
                  )}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel
          title="板块进攻顺序"
          icon={Target}
          hint={`东财涨停池聚合 · 共 ${attack?.sector_count ?? attack?.sectors?.length ?? 0} 个板块`}
          className="xl:col-span-5"
          action={<Badge tone="accent">主线 {mainSectors} 个</Badge>}
        >
          {data?.attack?.ok === false ? (
            <div className="p-4">
              <Degraded error={data.attack.error} />
            </div>
          ) : !(attack?.sectors ?? []).length ? (
            <div className="p-6 text-center text-[12px] text-muted-foreground">暂无板块数据</div>
          ) : (
            <div className="max-h-[430px] overflow-y-auto">
              {(attack?.sectors ?? []).slice(0, 14).map((s, i) => {
                const lead = s.leaders?.[0];
                return (
                  <div
                    key={s.sector}
                    className="flex items-center gap-2.5 px-3.5 py-2 border-b last:border-b-0 hover:bg-muted/30"
                  >
                    <span
                      className={cn(
                        "font-mono text-[11px] w-4 shrink-0",
                        i < 3 ? "text-orange-600 font-bold" : "text-muted-foreground",
                      )}
                    >
                      {String(i + 1).padStart(2, "0")}
                    </span>
                    <span className="text-[12.5px] font-semibold min-w-[96px] inline-flex items-center">
                      {s.sector}
                      {s.main_candidate && (
                        <span className="ml-1.5 text-[9px] font-bold text-orange-700 bg-orange-50 border border-orange-200 px-1 py-px rounded">
                          主线
                        </span>
                      )}
                    </span>
                    <span className="font-mono text-[10.5px] text-muted-foreground bg-muted border border-border px-1.5 py-0.5 rounded shrink-0">
                      {s.count} 家
                    </span>
                    <span className="font-mono text-[11px] text-blue-600 shrink-0">首封 {s.t_first}</span>
                    <span className="ml-auto text-[11px] text-muted-foreground truncate">
                      {lead && (
                        <>
                          <span className="font-semibold text-foreground mr-1">{lead.name}</span>
                          <span className={pctCls(lead.zdp)}>{fmtPct(lead.zdp)}</span>
                        </>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </Panel>
      </div>

      </ModuleSection>
      <ModuleSection id="watchlist" api={moduleApi}>
      {/* ================= ⑦ 自选观察池（通栏紧凑表） ================= */}
      <Panel
        title="自选观察池"
        icon={Crosshair}
        hint={`${observations.length} 只 · 非持仓 · 盘中均线 / 量比 / 均价偏离`}
        action={
          <>
            <Badge>非持仓</Badge>
            <Badge tone={isLive ? "accent" : "muted"}>{isLive ? "盘中口径" : "收盘口径"}</Badge>
          </>
        }
        bodyClass="overflow-x-auto"
      >
        {observations.length === 0 ? (
          <div className="p-4">
            <Degraded error="观察池为空" />
          </div>
        ) : (
          <table className="w-full min-w-[980px] text-[12px]">
            <thead className="bg-muted/60">
              <tr className="text-[10px] text-muted-foreground text-left">
                <th className="font-semibold px-3 py-2 w-[150px]">名称 / 代码</th>
                <th className="font-semibold px-2 py-2 text-right w-[62px]">现价</th>
                <th className="font-semibold px-2 py-2 text-right w-[62px]">当日</th>
                <th className="font-semibold px-2 py-2 w-[82px]">均线状态</th>
                <th className="font-semibold px-2 py-2 w-[158px]">MA5 / MA20</th>
                <th className="font-semibold px-2 py-2 text-right w-[58px]">RSI14</th>
                <th className="font-semibold px-2 py-2 text-right w-[46px]">量比</th>
                <th className="font-semibold px-2 py-2 text-right w-[62px]">均价偏离</th>
                <th className="font-semibold px-2 py-2 w-[110px]">区间位置</th>
                <th className="font-semibold px-2 py-2 w-[130px]">信号</th>
              </tr>
            </thead>
            <tbody>
              {observations.map((o) => {
                const ind = indicators[o.code];
                const ma = maState(o.price, ind);
                const rsi = rsiState(ind);
                const stat = alertStats?.per_stock?.[o.code];
                return (
                  <tr key={o.code} className="border-t hover:bg-muted/30">
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={cn(
                            "w-[3px] h-[22px] rounded-full shrink-0",
                            (stat?.high ?? 0) > 0
                              ? "bg-red-500"
                              : (stat?.n ?? 0) > 0
                                ? "bg-amber-400"
                                : "bg-muted-foreground/30",
                          )}
                        />
                        <span className="text-[12.5px] font-semibold truncate">{o.name}</span>
                        <span className="font-mono text-[9.5px] text-muted-foreground shrink-0">{o.code}</span>
                      </div>
                    </td>
                    <td className="px-2 py-2 text-right font-mono text-[13px] font-bold tabular-nums">
                      {fmtNum(o.price)}
                    </td>
                    <td className={cn("px-2 py-2 text-right font-mono text-[12px] font-semibold tabular-nums", pctCls(o.pct))}>
                      {fmtPct(o.pct)}
                    </td>
                    <td className="px-2 py-2">
                      <span className={cn("text-[11.5px] font-semibold whitespace-nowrap", toneText(ma.tone))}>
                        {ma.text}
                      </span>
                    </td>
                    <td className="px-2 py-2">
                      <MaCells price={o.price} ind={ind} rows={MA_ROWS_SHORT} />
                    </td>
                    <td className={cn("px-2 py-2 text-right font-mono text-[11.5px] font-semibold tabular-nums whitespace-nowrap", toneText(rsi.tone))}>
                      {rsi.text}
                    </td>
                    <td className="px-2 py-2 text-right font-mono text-[11.5px] tabular-nums text-muted-foreground">
                      {fmtNum(ind?.volume_ratio)}
                    </td>
                    <td className={cn("px-2 py-2 text-right font-mono text-[11.5px] font-semibold tabular-nums", pctCls(ind?.price_vs_vwap))}>
                      {fmtPct(ind?.price_vs_vwap)}
                    </td>
                    <td className="px-2 py-2">
                      <RangeBar ind={ind} />
                    </td>
                    <td className="px-2 py-2">
                      <SignalChips
                        tags={alertStats?.per_stock?.[o.code]?.types ?? []}
                        max={2}
                        emptyText="无信号"
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Panel>

      </ModuleSection>
      <ModuleSection id="changes" api={moduleApi}>
      {/* ================= ⑦.5 全市场盘口异动（东财官方 22 类标签） ================= */}
      <ChangesPanel
        data={changes}
        ok={data?.changes?.ok}
        error={data?.changes?.error}
        isLive={isLive}
      />

      </ModuleSection>
      <ModuleSection id="gainers" api={moduleApi}>
      {/* ================= ⑦.6 实时涨幅猎手 ================= */}
      <GainersPanel
        data={gainers}
        ok={data?.gainers?.ok}
        error={data?.gainers?.error}
        isLive={isLive}
      />

      </ModuleSection>
      <ModuleSection id="intraday" api={moduleApi}>
      {/* ================= ⑧ 盘中异动 + 实时成交额榜 ================= */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-3">
        <Panel
          title="盘中异动"
          icon={Activity}
          hint={`${movers?.minutes ?? 3} 分钟 ±${movers?.threshold ?? 1.5}%`}
          className="xl:col-span-5"
          action={<Badge>监控 {movers?.n_codes ?? 0} 只</Badge>}
        >
          {data?.movers?.ok === false ? (
            <div className="p-4">
              <Degraded error={data.movers.error} />
            </div>
          ) : !(movers?.movers ?? []).length ? (
            <div className="p-6 text-center">
              <div className="mx-auto mb-1.5 grid h-9 w-9 place-items-center rounded-xl border bg-muted text-muted-foreground">
                ◎
              </div>
              <div className="text-[12px] font-semibold text-muted-foreground">近 3 分钟无异动</div>
              <div className="mt-1 text-[10.5px] text-muted-foreground/70">
                {movers?.note || "同一异动 5 分钟内不重复上报"}
              </div>
            </div>
          ) : (
            <div className="max-h-[280px] overflow-y-auto">
              {(movers?.movers ?? []).map((m, i) => (
                <div key={`${m.code}-${i}`} className="flex items-center gap-2.5 px-3.5 py-2 border-b last:border-b-0">
                  {m.pct != null && m.pct >= 0 ? (
                    <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-red-500" />
                  ) : (
                    <ArrowDownRight className="h-3.5 w-3.5 shrink-0 text-green-600" />
                  )}
                  <span className="text-[12px] font-semibold truncate">{m.name}</span>
                  <span className="font-mono text-[9.5px] text-muted-foreground shrink-0">{m.code}</span>
                  {m.kind && <Badge tone="warn">{m.kind}</Badge>}
                  <span className="ml-auto font-mono text-[12px] font-semibold tabular-nums">{fmtNum(m.price)}</span>
                  <span className={cn("font-mono text-[12px] font-semibold tabular-nums", pctCls(m.pct))}>
                    {fmtPct(m.pct)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Panel>

        <Panel
          title="实时成交额榜"
          icon={Flame}
          hint={`当日累计成交额 · ${volume?.as_of ?? ""}`}
          className="xl:col-span-7"
          action={<Badge tone={isLive ? "accent" : "muted"}>{isLive ? "盘中实时" : "收盘快照"}</Badge>}
        >
          {data?.volume_rank?.ok === false ? (
            <div className="p-4">
              <Degraded error={data.volume_rank.error} />
            </div>
          ) : !(volume?.stocks ?? []).length ? (
            <div className="p-6 text-center">
              <div className="mx-auto mb-1.5 grid h-9 w-9 place-items-center rounded-xl border bg-muted text-muted-foreground">
                ◷
              </div>
              <div className="text-[12px] font-semibold text-muted-foreground">成交额榜暂不可用</div>
              <div className="mt-1 text-[10.5px] text-muted-foreground/70">实时行情源未返回数据，稍后自动重试</div>
            </div>
          ) : (
            <div className="max-h-[280px] overflow-y-auto">
              {volume!.stocks.slice(0, 14).map((s, i) => {
                const amt = normalizeAmount(s);
                const maxAmt = normalizeAmount(volume!.stocks[0]) || 1;
                const w = amt ? Math.max(4, (amt / maxAmt) * 100) : 0;
                return (
                  <div key={s.code ?? i} className="flex items-center gap-2.5 px-3.5 py-[7px] border-b last:border-b-0">
                    <span className="font-mono text-[10.5px] text-muted-foreground w-4 shrink-0">
                      {String(i + 1).padStart(2, "0")}
                    </span>
                    <span className="text-[12px] font-semibold truncate w-[92px]">{s.name}</span>
                    {s.industry && (
                      <span className="text-[9.5px] text-muted-foreground truncate max-w-[72px]">{s.industry}</span>
                    )}
                    <span className="flex-1 h-[6px] rounded-full bg-muted overflow-hidden min-w-[40px]">
                      <span
                        className="block h-full rounded-full bg-gradient-to-r from-orange-400/70 to-orange-500"
                        style={{ width: `${w}%` }}
                      />
                    </span>
                    <span className="font-mono text-[11px] text-muted-foreground shrink-0 tabular-nums w-[52px] text-right">
                      {fmtAmt(amt)}
                    </span>
                    <span className={cn("font-mono text-[11.5px] font-semibold tabular-nums shrink-0 w-[56px] text-right", pctCls(s.pct))}>
                      {fmtPct(s.pct)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </Panel>
      </div>
      </ModuleSection>
      </ModuleDndContext>
    </div>
  );
}
