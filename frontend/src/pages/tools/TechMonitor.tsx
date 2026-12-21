import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Activity, ChevronRight, Loader2, Plus, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { msUntilNextMarketOpen } from "@/lib/marketSession";
import { cn } from "@/lib/utils";

interface IntradayMacd {
  DIF: number | null;
  DEA: number | null;
  H: number | null;
}

interface SignalItem {
  name: string;
  side: number; // 1 偏多 / -1 偏空 / 0 中性
  value: string;
  note: string;
}

interface SignalPanel {
  items: SignalItem[];
  direction: string;
  dir_side: number;
  bull: number;
  bear: number;
  neutral: number;
  disclaimer: string;
}

interface MultiMacdItem {
  period: string;
  bars: number;
  time: string | null;
  DIF: number | null;
  DEA: number | null;
  H: number | null;
  direction: string;
  bull: number;
  bear: number;
  neutral: number;
  items: SignalItem[];
}

interface MultiMacdPanel {
  periods: MultiMacdItem[];
  verdict: string;
  bull_periods: number;
  bear_periods: number;
  disclaimer: string;
}

interface TJudgement {
  verdict: string; // 不买 / 观察 / 可以买
  reason: string;
  vwap: number | null;
  change_pct: number | null;
  time: string | null;
  bar_count: number | null;
  rules: { key: string; name: string; state: string; detail: string }[];
}

interface SellSignal {
  signal?: string;
  label?: string;
  action?: string;
  detail?: string;
  level?: string;
  price?: number;
}

interface MarketIndexItem {
  code: string;
  name: string;
  price: number;
  pct: number;
  open: number;
  high: number;
  low: number;
  day_state?: string;
  range_pos?: number | null;
}

interface SectorAnchor {
  code: string;
  name: string;
  price?: number;
  pct: number;
  role: string;
}

interface MarketContext {
  stance: string;
  stance_label: string;
  market: { state: string; label: string; items: MarketIndexItem[]; avg_pct: number | null; summary: string };
  sector: { industry: string | null; state: string; avg_pct: number | null; up_ratio: number | null; members: number; summary: string };
  anchors: SectorAnchor[];
  anchor_avg_pct: number | null;
  summary: string;
  disclaimer?: string;
}

interface LiveSell {
  verdict?: string;
  signals: SellSignal[];
  metrics?: Record<string, unknown>;
  time?: string | null;
  environment?: MarketContext | null;
}

interface T0Judge {
  verdict: string; // 不做T / 可正T(低吸) / 可倒T(高抛) / 观察·暂无T点
  reason: string;
  gates: { name: string; state: string; detail: string }[];
  signals: { name: string; kind: string; state: string; detail: string }[];
  ma: { MA5: number; MA10: number; MA20: number; bias20: number };
  intraday: {
    high: number;
    low: number;
    amplitude: number;
    vwap: number | null;
    vol_ratio: number;
    bias_vwap: number;
    bars: number;
    vwap_trend?: string;
    vwap_slope_pct?: number | null;
    strong_vwap_downtrend?: boolean;
    positive_t_environment?: string;
    positive_t_bounce_multiplier?: number;
    positive_t_time_allowed?: boolean;
    bounce_threshold_pct?: number;
    recent_volume_ratio?: number | null;
    same_time_volume_ratio?: number | null;
    same_time_volume_days?: number;
    same_time_volume_baseline?: number | null;
    same_time_volume_issue?: string | null;
    intraday_atr_pct?: number | null;
    gross_vwap_space_pct?: number;
    net_vwap_space_pct?: number;
    estimated_round_trip_cost_bps?: number;
  };
  execution?: { requires_sellable_inventory: boolean; inventory_verified: boolean; note: string };
  context?: MarketContext | null;
  disclaimer: string;
}

interface T0MacdLevelRow {
  period: string;
  last_dt: string | null;
  close: number;
  dif: number;
  dea: number;
  hist: number;
  state: string;
  zero: string;
  next_cross: number | null;
  hold2_cross: number | null;
  hold4_cross: number | null;
  today_high: number;
  today_low: number;
}

interface T0MacdRef {
  period: string;
  state: string;
  zero: string;
  next_bar_price: number | null;
  hold2_price: number | null;
  hold4_price: number | null;
}

interface T0MacdLevels {
  code: string;
  as_of?: string | null;
  close?: number | null;
  periods: T0MacdLevelRow[];
  buy_refs: T0MacdRef[];
  sell_refs: T0MacdRef[];
  today_high?: number | null;
  today_low?: number | null;
  week_high?: number | null;
  week_low?: number | null;
  note?: string;
}

interface T0BollSignal {
  dt?: string | null;
  kind: string;
  price: number;
  close?: number;
}

interface T0BollRow {
  period: string;
  last_dt?: string | null;
  close: number;
  low: number;
  mid: number;
  std: number;
  top2: number;
  dn2: number;
  dn3: number;
  width: number;
  gj: number;
  gj_pct: number;
  position: string;
  break_band_now: boolean;
  b_cond_now: boolean;
  k3?: number;
  recent_signals: T0BollSignal[];
}

interface WeeklyJudge {
  available: boolean;
  reason?: string;
  weeks?: number;
  last_week?: string;
  partial?: boolean;
  DIF?: number | null;
  DEA?: number | null;
  H?: number | null;
  cross?: string;
  cross_label?: string;
  cross_weeks_ago?: number | null;
  zero?: string;
  hist_state?: string;
  divergence?: string | null;
  divergence_week?: string | null;
  MA5?: number | null;
  MA10?: number | null;
  MA20?: number | null;
  direction?: string;
  dir_side?: number;
  verdict?: string;
  bull?: number;
  bear?: number;
  neutral?: number;
  items?: { name: string; side: number; note: string }[];
  disclaimer?: string;
}

interface ConsensusVote {
  name: string;
  side: number;
  note: string;
}

interface ConsensusPanel {
  votes: ConsensusVote[];
  bull: number;
  bear: number;
  neutral: number;
  total: number;
  stance: string;
  desc: string;
  disclaimer: string;
}

interface MainCost {
  vwap: number | null;
  obv: number | null;
  peak: number | null;
  large_order: number | null;
  price_vs_vwap_pct?: number | null;
}

interface TechItem {
  code: string;
  name: string;
  available: boolean;
  error?: string;
  stale?: boolean;
  stale_reason?: string;
  quote_time?: string | null;
  data_quality?: {
    daily_bars?: number;
    daily_ma60_ready?: boolean;
    year_high_ready?: boolean;
    quote_issue?: string | null;
    intraday_bars?: number;
    intraday_last_time?: string | null;
    intraday_issue?: string | null;
  };
  signals?: SignalPanel | null;
  tjudge?: TJudgement | null;
  multi_macd?: MultiMacdPanel | null;
  t0?: T0Judge | null;
  t0_levels?: T0MacdLevels | null;
  t0_boll?: T0BollRow[] | null;
  context?: MarketContext | null;
  history_capture?: { captured: boolean; quote_time?: string; source?: string; reason?: string } | null;
  sell?: LiveSell | null;
  weekly?: WeeklyJudge | null;
  RSI?: number | null;
  KDJ_K?: number | null;
  KDJ_D?: number | null;
  KDJ_J?: number | null;
  ADX?: number | null;
  ATR?: number | null;
  VOL_RATIO?: number | null;
  VOL_RATIO_5D?: number | null;
  TURNOVER?: number | null;
  resonance?: { score: number; label: string; daily?: number; weekly?: number; multi?: number } | null;
  consensus?: ConsensusPanel | null;
  HIGH52_POS?: number | null;
  MARKET_REGIME?: number | null;
  MAIN_COST?: MainCost | null;
  price: number;
  pct: number | null;
  MA5: number | null;
  MA20: number | null;
  MA60: number | null;
  MA5_pos: string | null;
  MA20_pos: string | null;
  BOLL_D: number | null;
  BOLL_M: number | null;
  BOLL_U: number | null;
  BOLL_pos: string | null;
  MACD_DIF: number | null;
  MACD_DEA: number | null;
  MACD_H: number | null;
  MACD_cross: string | null;
  intraday_macd: Record<string, IntradayMacd>;
}

interface TechPayload {
  available: boolean;
  error?: string;
  items: TechItem[];
  is_live?: boolean;
}

interface TechAlert {
  id?: string;
  ts?: string;
  level?: string;
  msg?: string;
  code?: string;
  side?: number;
  name?: string;
  signal?: string;
  action?: string;
  label?: string;
  price?: number;
  detail?: string;
}

interface SignalFeedItem {
  key: string;
  code: string;
  name: string;
  category: string;
  label: string;
  detail: string;
  time: string;
  price: number | null;
  level: string;
  stale: boolean;
}

interface EntryAAlert {
  level: "confirm" | "watch";
  signal: string;
  label: string;
  action: string;
  detail: string;
  price: number;
  pnl: number;
}

interface EntryAAdaptive {
  strength?: string;
  strength_why?: string;
  gap_pct?: number;
  stop_pct?: number;
  stop_px?: number;
  target_px?: number;
  gap_note?: string;
  trail_start?: number;
  trail_pullback?: number;
  time_exit?: string;
}

interface EntryAEvent {
  time: string;
  level: string;
  grade: string;
  tier: string;
  msg: string;
  price?: number;
}

interface EntryAItem {
  code: string;
  name: string;
  price: number;
  cost_price: number;
  entry_low: number;
  sector: string;
  pnl: number;
  adaptive?: EntryAAdaptive | null;
  alerts: EntryAAlert[];
  events?: EntryAEvent[];
}

const DEFAULT_CODES = ["sz300136", "sz002585"];
const CODES_STORAGE_KEY = "tech_monitor_codes";
const isSellAlertExempt = (code: string, name: string) =>
  /^(?:sz)?002268$/i.test(code) || name.includes("电科网安");
const isSellOrStopAlert = (...values: Array<string | undefined>) =>
  /卖出|卖点|卖|止损|止盈|减仓|离场|清仓|取关|死叉|情绪退潮|题材退潮|EMOTION_FADE|SECTOR_FADE|VWAP_BREAK/i
    .test(values.filter(Boolean).join(" "));
const actionReminderKind = (...values: Array<string | undefined>): "buy" | "sell" | "t0" | null => {
  const text = values.filter(Boolean).join(" ");
  if (isSellOrStopAlert(text)) return "sell";
  if (/做T|正T|倒T|低吸|高抛/.test(text)) return "t0";
  if (/买入|买点|买|开仓|可以买|强买|金叉|超卖/.test(text)) return "buy";
  return null;
};
// 与后端 data.tencent_quotes.MARKET_PREFIX 一致：6/5/9→sh，8→bj，0/3→sz
const MARKET_PREFIX: Record<string, string> = { "6": "sh", "5": "sh", "9": "sh", "8": "bj", "0": "sz", "3": "sz" };
const normalizeCode = (raw: string): string | null => {
  let c = raw.trim().toLowerCase().replace(/\s/g, "");
  if (!c) return null;
  if (/^(sh|sz|bj)\d{6}$/.test(c)) return c;
  if (/^\d{6}$/.test(c)) return (MARKET_PREFIX[c[0]] || "sz") + c;
  return null;
};
const loadCodes = (): string[] => {
  try {
    const saved = localStorage.getItem(CODES_STORAGE_KEY);
    if (saved !== null) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) {
        const ok = parsed.map((c) => normalizeCode(String(c))).filter((c): c is string => !!c);
        return [...new Set(ok)];  // 允许空列表（用户可全部删掉）
      }
    }
  } catch { /* localStorage 不可用则回退默认 */ }
  return [...DEFAULT_CODES];
};
const pctCls = (p?: number | null): string =>
  p == null ? "" : p > 0 ? "text-red-500" : p < 0 ? "text-green-500" : "";
const fmt = (v: number | null | undefined, nd = 3) =>
  v == null ? "—" : v.toFixed(nd);
const posCls = (pos: string | null) =>
  pos === "下方" || pos === "下轨下方" ? "text-green-500" :
  pos === "上方" || pos === "上轨上方" ? "text-red-500" : "text-muted-foreground";
// A股口径：偏多红、偏空绿、中性灰
const sideCls = (side: number) =>
  side > 0 ? "text-red-500" : side < 0 ? "text-green-500" : "text-muted-foreground";
const sideBadge = (side: number) =>
  side > 0 ? "border-red-500/40 bg-red-500/10 text-red-500" :
  side < 0 ? "border-green-500/40 bg-green-500/10 text-green-500" :
  "border-muted-foreground/30 bg-muted/40 text-muted-foreground";
const sideMark = (side: number) => (side > 0 ? "+" : side < 0 ? "−" : "·");
// 做T结论配色：可以买红 / 不买绿 / 观察灰
const verdictSide = (v: string) => (v === "可以买" ? 1 : v === "不买" ? -1 : 0);
const multiDirSide = (v: string) => (v === "偏多" ? 1 : v === "偏空" ? -1 : 0);
const multiVerdictSide = (v: string) => (v.includes("偏多") ? 1 : v.includes("偏空") ? -1 : 0);
// 做T判定配色：可正T(低吸)红 / 可倒T(高抛)红 / 不做T绿 / 观察灰
const t0Side = (v: string) => (v.includes("正T") ? 1 : v.includes("倒T") ? -1 : 0);
const envSide = (s?: string | null) => (s === "tailwind" ? 1 : s === "headwind" || s === "risk_off" ? -1 : 0);
const stateIcon = (s: string) => (s === "pass" ? "✓" : s === "fail" ? "✗" : s === "weak" ? "⚠" : "○");
const stateCls = (s: string) =>
  s === "pass" ? "text-red-500" : s === "fail" ? "text-green-500" : "text-muted-foreground";
const displayT0Signal = (signal: T0Judge["signals"][number]) => {
  if (!/(量能枯竭|尾段量能收缩|近期量能收缩)/.test(signal.name)) return signal;
  return {
    ...signal,
    name: "近期量能收缩（辅助参考）",
    kind: "参考",
    detail: `${signal.detail
      .replace(/量能枯竭|尾段量能收缩/g, "近期量能收缩")
      .replace(/止跌确认|确认止跌/g, "辅助参考")}；不单独确认止跌`,
  };
};
const signalTime = (value?: string | null, referenceTime?: string | null) => {
  if (!value) return "时间未知";
  const text = String(value).trim();
  const now = new Date();
  const formatDate = (year: string, month: string, day: string) =>
    Number(year) === now.getFullYear() ? `${month}-${day}` : `${year}-${month}-${day}`;
  const match = text.match(/^(\d{4})-?(\d{2})-?(\d{2})(?:[ T]?(\d{2}):?(\d{2})(?::?(\d{2}))?)?/);
  if (match) {
    const [, year, month, day, hour, minute, second] = match;
    const referenceMatch = String(referenceTime || "").trim().match(
      /^(\d{4})-?(\d{2})-?(\d{2})(?:[ T]?(\d{2}):?(\d{2})(?::?(\d{2}))?)?/,
    );
    const eventStamp = Number(`${year}${month}${day}${hour || "00"}${minute || "00"}${second || "00"}`);
    const now = new Date();
    const nowStamp = Number(
      `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}` +
      `${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`,
    );
    const referenceStamp = referenceMatch?.[4] && referenceMatch[5]
      ? Number(`${referenceMatch[1]}${referenceMatch[2]}${referenceMatch[3]}${referenceMatch[4]}${referenceMatch[5]}${referenceMatch[6] || "00"}`)
      : Number.POSITIVE_INFINITY;
    const latestAllowedStamp = Math.min(nowStamp, referenceStamp);
    if (eventStamp > latestAllowedStamp) {
      const allowedTime = referenceStamp < nowStamp && referenceMatch?.[4] && referenceMatch[5]
        ? {
            year: referenceMatch[1],
            month: referenceMatch[2],
            day: referenceMatch[3],
            hour: referenceMatch[4],
            minute: referenceMatch[5],
            second: referenceMatch[6] || "",
          }
        : {
            year: String(now.getFullYear()),
            month: String(now.getMonth() + 1).padStart(2, "0"),
            day: String(now.getDate()).padStart(2, "0"),
            hour: String(now.getHours()).padStart(2, "0"),
            minute: String(now.getMinutes()).padStart(2, "0"),
            second: String(now.getSeconds()).padStart(2, "0"),
          };
      return `${formatDate(allowedTime.year, allowedTime.month, allowedTime.day)} ${allowedTime.hour}:${allowedTime.minute}${allowedTime.second ? `:${allowedTime.second}` : ""}`;
    }
    return hour && minute
      ? `${formatDate(year, month, day)} ${hour}:${minute}${second ? `:${second}` : ""}`
      : formatDate(year, month, day);
  }
  const timeOnly = text.match(/^(\d{1,2}):?(\d{2})(?::?(\d{2}))?$/);
  if (!timeOnly) return text;
  const fallback = `${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const [, hour, minute, second] = timeOnly;
  return `${fallback} ${hour.padStart(2, "0")}:${minute}${second ? `:${second}` : ""}`;
};
const signalDateKey = (value?: string | null) => String(value || "").replace(/\D/g, "").slice(0, 8);
const bollPeriodLabel = (period: string) => {
  const minutes = /^m(\d+)$/i.exec(period)?.[1];
  if (minutes) return `${minutes}分钟`;
  if (period.toLowerCase() === "d") return "日线";
  return period;
};

function Metric({ label, value, extra }: { label: string; value: string; extra?: string }) {
  return (
    <div className="rounded-md border p-2">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="font-mono text-sm tabular-nums">
        {value}
        {extra && <span className={cn("ml-1 text-xs", posCls(extra))}>{extra}</span>}
      </div>
    </div>
  );
}

function Collapsible({
  title,
  badge,
  defaultOpen = false,
  className,
  children,
}: {
  title: string;
  badge?: ReactNode;
  defaultOpen?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={cn("mb-4 rounded-md border", className)}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left hover:bg-accent/40"
      >
        <span className="flex items-center gap-1.5 text-xs font-semibold">
          <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")} />
          {title}
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {badge}
          <span className="text-xs text-muted-foreground">{open ? "收起" : "点击展开"}</span>
        </span>
      </button>
      {open && <div className="border-t px-3 py-2.5">{children}</div>}
    </div>
  );
}

export function TechMonitor() {
  const [codeList, setCodeList] = useState<string[]>(loadCodes);
  const codeListRef = useRef(codeList);
  const [input, setInput] = useState("");
  const [suggestions, setSuggestions] = useState<{ code: string; name: string }[]>([]);
  const [activeSuggestion, setActiveSuggestion] = useState(-1);
  const suggestRequest = useRef(0);
  const [data, setData] = useState<TechPayload | null>(null);
  const [lastUpdated, setLastUpdated] = useState("");
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const loadController = useRef<AbortController | null>(null);
  const liveRef = useRef<boolean | null>(null);
  const [live, setLive] = useState<boolean | null>(null);
  const [alerts, setAlerts] = useState<TechAlert[]>([]);
  const [entryItems, setEntryItems] = useState<EntryAItem[]>([]);
  const [entryAsOf, setEntryAsOf] = useState("");
  const [holdingCodes, setHoldingCodes] = useState<string[]>([]);
  const [viewScope, setViewScope] = useState<"all" | "holding" | "watch">("all");
  const [signalScope, setSignalScope] = useState<"all" | "entry" | "sell" | "t0" | "alerts">("all");
  const codes = useMemo(() => codeList.join(","), [codeList]);

  const signalFeed = useMemo(() => {
    const feed: SignalFeedItem[] = [];
    const add = (
      code: string,
      name: string,
      category: string,
      label: string,
      detail: string,
      time: string | null | undefined,
      level = "mid",
      stale = false,
      price: number | null = null,
    ) => {
      feed.push({
        key: `${feed.length}|${code}|${category}|${label}`,
        code,
        name,
        category,
        label,
        detail,
        time: signalTime(time, data?.items?.find((item) => item.code === code)?.quote_time),
        price,
        level,
        stale,
      });
    };

    for (const alert of alerts) {
      const alertName = alert.name || alert.code || "后台告警";
      const alertText = [alert.msg, alert.label, alert.signal, alert.action, alert.detail].filter(Boolean).join(" ");
      const kind = actionReminderKind(alertText);
      if (!kind) continue;
      const label = /EMOTION_FADE|情绪退潮/i.test(alertText)
        ? "情绪退潮预警"
        : /SECTOR_FADE|题材退潮/i.test(alertText)
          ? "题材退潮预警"
          : alert.msg || alert.label || alert.signal || "技术告警";
      add(
        alert.code || "",
        alertName,
        kind === "sell" ? "卖出提醒" : kind === "t0" ? "做T提醒" : "买入提醒",
        label,
        [alert.action, alert.detail].filter(Boolean).join(" · "),
        alert.ts,
        alert.level || "mid",
        Boolean(alert.code && data?.items?.find((item) => item.code === alert.code)?.stale),
        alert.price ?? null,
      );
    }

    for (const item of data?.items || []) {
      if (!item.available) continue;
      const baseTime = item.quote_time || item.data_quality?.intraday_last_time;
      const stale = Boolean(item.stale);

      if (item.tjudge?.verdict === "可以买") {
        add(item.code, item.name, "分时买入", "可以买", item.tjudge.reason, item.tjudge.time || baseTime, "high", stale, item.price);
      }

      for (const signal of item.sell?.signals || []) {
        add(item.code, item.name, "卖出提醒", signal.label || signal.signal || "卖点信号", [
          signal.level === "confirm" ? "卖出/离场" : "观察/预警",
          signal.action,
          signal.detail,
        ].filter(Boolean).join(" · "), item.sell?.time || baseTime, signal.level === "confirm" ? "high" : "mid", stale, signal.price ?? item.price);
      }

      if (item.t0 && /正T|倒T|不做T/.test(item.t0.verdict)) {
        add(item.code, item.name, "做T提醒", item.t0.verdict, item.t0.reason || "", baseTime, "mid", stale, item.price);
      }
      for (const signal of item.signals?.items || []) {
        const kind = actionReminderKind(signal.name, signal.value, signal.note);
        if (!kind || !signal.side) continue;
        add(item.code, item.name, kind === "sell" ? "卖出提醒" : kind === "buy" ? "买入提醒" : "做T提醒", signal.name,
          [signal.value, signal.note].filter(Boolean).join(" · "), baseTime,
          "high", stale, item.price);
      }
      for (const period of item.multi_macd?.periods || []) {
        for (const signal of period.items || []) {
          const kind = actionReminderKind(signal.name, signal.value, signal.note);
          if (!kind || !signal.side) continue;
          add(item.code, item.name, kind === "sell" ? "卖出提醒" : kind === "buy" ? "买入提醒" : "做T提醒",
            `${period.period.toUpperCase()} ${signal.name}`, signal.note,
            period.time || baseTime, "high", stale, item.price);
        }
      }
      for (const signal of item.weekly?.items || []) {
        const kind = actionReminderKind(signal.name, signal.note);
        if (!kind || !signal.side) continue;
        add(item.code, item.name, kind === "sell" ? "卖出提醒" : kind === "buy" ? "买入提醒" : "做T提醒",
          signal.name.startsWith("周线") ? signal.name : `周线 ${signal.name}`,
          signal.note, item.weekly?.last_week || baseTime,
          "high", stale, item.price);
      }
      const quoteDate = signalDateKey(item.quote_time) || signalDateKey(item.data_quality?.intraday_last_time);
      for (const row of item.t0_boll || []) {
        for (const signal of row.recent_signals || []) {
          if (!quoteDate || signalDateKey(signal.dt) !== quoteDate) continue;
          const kind = actionReminderKind(signal.kind);
          if (kind !== "sell" && kind !== "buy") continue;
          const sellSignal = kind === "sell";
          add(
            item.code,
            item.name,
            sellSignal ? "布林卖出提醒" : "布林买入提醒",
            `${bollPeriodLabel(row.period)}布林${sellSignal ? "上轨卖出" : "下轨买入"}提醒`,
            sellSignal
              ? `周期K线最高价上穿布林2σ上轨；触发价 ${fmt(signal.price, 2)}，信号参考非自动下单`
              : `周期K线下探3σ下轨，且满足放量或底背离过滤；触发价 ${fmt(signal.price, 2)}，信号参考非自动下单`,
            signal.dt || row.last_dt || baseTime,
            "high",
            stale,
            signal.price,
          );
        }
      }
    }

    for (const item of entryItems) {
      for (const alert of item.alerts || []) {
        const kind = actionReminderKind(alert.label, alert.signal, alert.action, alert.detail);
        if (!kind) continue;
        const label = /EMOTION_FADE|情绪退潮/i.test(`${alert.signal} ${alert.label}`)
          ? "情绪退潮预警"
          : /SECTOR_FADE|题材退潮/i.test(`${alert.signal} ${alert.label}`)
            ? "题材退潮预警"
            : alert.label || alert.signal;
        add(item.code, item.name, kind === "sell" ? "卖出提醒" : kind === "t0" ? "做T提醒" : "买入提醒",
          label, [alert.action, alert.detail].filter(Boolean).join(" · "),
          entryAsOf, alert.level === "confirm" ? "high" : "mid", false, alert.price);
      }
      for (const event of item.events || []) {
        const kind = actionReminderKind(event.level, event.msg);
        if (!kind) continue;
        add(item.code, item.name, kind === "sell" ? "卖出提醒" : kind === "t0" ? "做T提醒" : "买入提醒",
          `[${event.level}${event.grade ? `·${event.grade}` : ""}] ${event.msg}`, "",
          event.time, kind === "sell" ? "high" : "mid", false, event.price ?? null);
      }
    }

    return feed.sort((a, b) => {
      if (a.time === "时间未知") return 1;
      if (b.time === "时间未知") return -1;
      return b.time.localeCompare(a.time);
    });
  }, [alerts, data, entryAsOf, entryItems]);

  // 分时卖点信号（analysis/sell_watch.py）：按 code 归集，供每只票的卡片直接展示
  const sellByCode = useMemo(() => {
    const m = new Map<string, TechAlert[]>();
    for (const a of alerts) {
      if (!a?.code || a.side !== -1) continue;
      if (!String(a.msg || "").includes("【卖出")) continue;
      const list = m.get(a.code) || [];
      list.push(a);
      m.set(a.code, list);
    }
    return m;
  }, [alerts]);

  const filteredItems = useMemo(() => (data?.items || []).filter((it) => {
    if (!codeList.includes(it.code)) return false;
    const holding = holdingCodes.includes(it.code);
    if (viewScope === "holding" && !holding) return false;
    if (viewScope === "watch" && holding) return false;
    const sellActive = Boolean(it.sell?.signals?.length || sellByCode.get(it.code)?.length);
    const entryActive = it.tjudge?.verdict === "可以买";
    const t0Active = Boolean(it.t0 && /正T|倒T|不做T/.test(it.t0.verdict));
    if (signalScope === "entry") return Boolean(it.tjudge);
    if (signalScope === "sell") return sellActive;
    if (signalScope === "t0") return t0Active;
    if (signalScope === "alerts") return entryActive || sellActive || t0Active;
    return true;
  }), [codeList, data, holdingCodes, viewScope, signalScope, sellByCode]);

  // 监控池以服务端为权威源（paper/tech_monitor_pool.json）：Python 告警进程读同一份，
  // 避免「页面盯 A、后台盯 B」两套口径（天壕能源等池外个股曾被误报）。
  const persist = (next: string[]) => {
    const previous = codeListRef.current;
    codeListRef.current = next;
    setCodeList(next);
    try { localStorage.setItem(CODES_STORAGE_KEY, JSON.stringify(next)); } catch { /* 忽略存储失败 */ }
    api.tools.post<{ ok?: boolean; detail?: string; codes?: string[] }>("/tech-watch/pool", { codes: next })
      .then((r) => {
        if (r.ok !== true) throw new Error("detail" in r ? String(r.detail || "保存失败") : "保存失败");
      })
      .catch((error: unknown) => {
        if (codeListRef.current.length === next.length && codeListRef.current.every((code, i) => code === next[i])) {
          codeListRef.current = previous;
          setCodeList(previous);
          try { localStorage.setItem(CODES_STORAGE_KEY, JSON.stringify(previous)); } catch { /* 忽略存储失败 */ }
        }
        toast.error(`监控池保存失败：${error instanceof Error ? error.message : "请检查后端连接"}`);
      });
  };

  // 首次挂载：从服务端拉权威池；服务端尚无池文件时用本地/默认池落盘一次
  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const r = await api.tools.get<{ codes?: string[]; holdings?: string[]; source?: string }>("/tech-watch/pool");
        if (dead) return;
        const holdings = Array.isArray(r.holdings)
          ? r.holdings.map(normalizeCode).filter((c): c is string => !!c)
          : [];
        setHoldingCodes(holdings);
        const serverCodes = Array.isArray(r.codes) ? r.codes : [];
        if (r.source === "file") {
          // 服务端已有权威池 → 页面跟随服务端
          const norm = serverCodes.map((c) => normalizeCode(c)).filter((c): c is string => !!c);
          codeListRef.current = norm;
          setCodeList(norm);
          try { localStorage.setItem(CODES_STORAGE_KEY, JSON.stringify(norm)); } catch { /* ignore */ }
        } else {
          // 服务端无池文件（回退持仓表口径）→ 以当前页面池为准并落盘，建立唯一权威源
          api.tools.post<{ codes?: string[] }>("/tech-watch/pool", { codes: codeList })
            .catch(() => { /* ignore */ });
        }
      } catch { /* 接口不可用时沿用本地池 */ }
    })();
    return () => { dead = true; };
    // 仅首次挂载执行一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const addCodes = (rawCodes?: string[]) => {
    // 传入已解析的代码（来自中文联想点选），否则从输入框解析
    const parsed = rawCodes
      ? rawCodes.map(normalizeCode).filter((c): c is string => !!c)
      : input.split(/[,，\s]+/).map(normalizeCode).filter((c): c is string => !!c);
    // 输入中文名直接回车：取联想结果首项
    if (parsed.length === 0 && !rawCodes && suggestions.length > 0) {
      parsed.push(suggestions[0].code);
    }
    if (parsed.length === 0) {
      setErr("未识别到有效输入：可输入中文名称（下方联想点选）或 6 位数字代码，多个用逗号分隔");
      return;
    }
    const next = [...new Set([...codeList, ...parsed])];
    persist(next);
    setInput("");
    setSuggestions([]);
    setActiveSuggestion(-1);
    setErr("");
  };
  const removeCode = (code: string) => persist(codeList.filter((c) => c !== code));

  // 输入中文/代码时联想股票（复用 expectations/search，命中 code 或 name）
  const suggestTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onInputChange = (val: string) => {
    setInput(val);
    setActiveSuggestion(-1);
    if (suggestTimer.current) clearTimeout(suggestTimer.current);
    const q = val.trim();
    const requestId = ++suggestRequest.current;
    if (!q || /^[\d,，\s]+$/.test(q)) { setSuggestions([]); return; }  // 纯代码输入不联想
    suggestTimer.current = setTimeout(async () => {
      try {
        const r = await api.tools.get<{ results: { code: string; name: string }[] }>(
          `/expectations/search?q=${encodeURIComponent(q)}`,
        );
        if (requestId !== suggestRequest.current) return;
        setSuggestions((r.results || []).map((s) => ({ code: normalizeCode(s.code) || s.code, name: s.name })));
      } catch {
        if (requestId === suggestRequest.current) setSuggestions([]);
      }
    }, 180);
  };
  useEffect(() => () => { if (suggestTimer.current) clearTimeout(suggestTimer.current); }, []);

  const load = useCallback(async () => {
    if (!codes) {  // 列表为空：直接清空，不请求默认股票
      loadController.current?.abort();
      loadController.current = null;
      setData({ available: true, items: [] });
      setErr("");
      setLoading(false);
      setLastUpdated(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
      return;
    }
    if (loadController.current && !loadController.current.signal.aborted) return;
    const controller = new AbortController();
    loadController.current = controller;
    setLoading(true);
    try {
      const r = await api.tools.get<TechPayload>(
        `/vibe/stats/tech-monitor?codes=${encodeURIComponent(codes)}&intraday=m30,m60`,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (typeof r.is_live === "boolean") {
        liveRef.current = r.is_live;
        setLive(r.is_live);
      }
      if (!r.available) {
        setErr(r.error || "接口返回不可用");
      } else {
        setErr("");
        setData(r);
        setLastUpdated(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setErr(error instanceof Error ? `指标快照加载失败：${error.message}` : "指标快照加载失败");
      }
    } finally {
      if (loadController.current === controller) {
        loadController.current = null;
        setLoading(false);
      }
    }
  }, [codes]);

  useEffect(() => {
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (stopped || inFlight) return;
      if (document.visibilityState === "hidden") {
        timer = setTimeout(poll, 15000);
        return;
      }
      inFlight = true;
      await load();
      inFlight = false;
      if (stopped) return;
      timer = setTimeout(poll, liveRef.current === false ? msUntilNextMarketOpen() : 15000);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      clearTimeout(timer);
      void poll();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    void poll();
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearTimeout(timer);
      loadController.current?.abort();
    };
  }, [load]);

  useEffect(() => {
    let dead = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout>;
    const pull = async () => {
      if (dead || inFlight) return;
      if (document.visibilityState === "hidden") {
        timer = setTimeout(pull, 20000);
        return;
      }
      inFlight = true;
      try {
        const r = await api.tools.get<{ alerts?: TechAlert[]; is_live?: boolean }>("/tech-watch/alerts?limit=20");
        if (typeof r.is_live === "boolean") {
          liveRef.current = r.is_live;
          setLive(r.is_live);
        }
        if (!dead) setAlerts(Array.isArray(r.alerts) ? r.alerts.slice(-20).reverse() : []);
      } catch { /* 告警接口失败不影响指标刷新 */ }
      inFlight = false;
      if (!dead) timer = setTimeout(pull, liveRef.current === false ? msUntilNextMarketOpen() : 20000);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      clearTimeout(timer);
      void pull();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    pull();
    return () => {
      dead = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearTimeout(timer);
    };
  }, []);

  // Entry A 卖出信号：对监控池中的自选持仓实时判定
  useEffect(() => {
    let dead = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout>;
    const pull = async () => {
      if (dead || inFlight) return;
      if (document.visibilityState === "hidden") {
        timer = setTimeout(pull, 15000);
        return;
      }
      inFlight = true;
      try {
        const r = await api.tools.get<{ available: boolean; items?: EntryAItem[]; as_of?: string; is_live?: boolean }>(
          `/vibe/stats/entry-a-alerts?codes=${encodeURIComponent(codes)}`,
        );
        if (typeof r.is_live === "boolean") {
          liveRef.current = r.is_live;
          setLive(r.is_live);
        }
        if (!dead && r.available) {
          setEntryItems(Array.isArray(r.items) ? r.items : []);
          setEntryAsOf(r.as_of || "");
        }
      } catch { /* 告警接口失败不影响指标刷新 */ }
      inFlight = false;
      if (!dead) timer = setTimeout(pull, liveRef.current === false ? msUntilNextMarketOpen() : 15000);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      clearTimeout(timer);
      void pull();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    pull();
    return () => {
      dead = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearTimeout(timer);
    };
  }, [codes]);

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-3 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <Activity className="h-6 w-6 text-amber-500" />
          技术指标监控
          <span className="text-sm font-normal text-muted-foreground">
            {lastUpdated && `上次成功刷新 ${lastUpdated} · ${live === false ? "非盘中已暂停自动刷新" : "15 秒自动刷新"}`}
          </span>
        </h1>
        <div className="relative flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <input
            value={input}
            onChange={(e) => onInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" && suggestions.length > 0) {
                e.preventDefault();
                setActiveSuggestion((i) => (i + 1) % suggestions.length);
              } else if (e.key === "ArrowUp" && suggestions.length > 0) {
                e.preventDefault();
                setActiveSuggestion((i) => (i <= 0 ? suggestions.length - 1 : i - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (activeSuggestion >= 0 && suggestions[activeSuggestion]) {
                  addCodes([suggestions[activeSuggestion].code]);
                } else {
                  addCodes();
                }
              } else if (e.key === "Escape") {
                setSuggestions([]);
                setActiveSuggestion(-1);
              }
            }}
            placeholder="加股票：输入中文名或代码，可逗号批量"
            aria-label="搜索并添加监控股票"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={suggestions.length > 0}
            aria-controls="tech-monitor-stock-suggestions"
            aria-activedescendant={activeSuggestion >= 0 ? `tech-monitor-stock-option-${activeSuggestion}` : undefined}
            className="w-full min-w-0 rounded-md border bg-transparent px-3 py-2 font-mono text-sm outline-none focus:ring-1 focus:ring-ring sm:w-64"
          />
          {suggestions.length > 0 && (
            <div id="tech-monitor-stock-suggestions" role="listbox" className="absolute left-0 top-full z-20 mt-1 max-h-56 w-full overflow-y-auto rounded-md border bg-background shadow-lg sm:w-72">
              {suggestions.map((s, i) => (
                <button
                  key={s.code}
                  id={`tech-monitor-stock-option-${i}`}
                  role="option"
                  aria-selected={i === activeSuggestion}
                  onClick={() => addCodes([s.code])}
                  className={cn("flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-accent", i === activeSuggestion && "bg-accent")}
                >
                  <span>{s.name}</span>
                  <span className="font-mono text-muted-foreground">{s.code}</span>
                </button>
              ))}
            </div>
          )}
          <button
            onClick={() => addCodes()}
            aria-label="添加股票"
            className="flex items-center gap-1 rounded-md border px-3 py-2 text-sm hover:bg-accent"
          >
            <Plus className="h-4 w-4" />
            添加
          </button>
          <button
            onClick={load}
            aria-label="刷新指标"
            className="flex items-center gap-1 rounded-md border px-3 py-2 text-sm hover:bg-accent"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            刷新
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">监控 {codeList.length} 只：</span>
        {codeList.map((code) => {
          const name = data?.items?.find((it) => it.code === code)?.name;
          return (
            <span key={code} className="flex items-center gap-1 rounded-full border bg-muted/40 py-0.5 pl-2.5 pr-1 text-xs">
              {name && <span className="text-foreground/90">{name}</span>}
              <span className="font-mono text-muted-foreground">{code}</span>
              <button
                onClick={() => removeCode(code)}
                title={`移除 ${name || code}`}
                aria-label={`移除 ${name || code}`}
                className="rounded-full p-0.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          );
        })}
        {codeList.length === 0 && (
          <span className="text-xs text-muted-foreground">未添加股票，在上方输入中文名或代码后点「添加」</span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1 text-xs text-muted-foreground">
          股票范围
          <select
            aria-label="股票范围"
            value={viewScope}
            onChange={(e) => setViewScope(e.target.value as typeof viewScope)}
            className="rounded border bg-background px-2 py-1 text-foreground"
          >
            <option value="all">全部监控</option>
            <option value="holding">仅持仓</option>
            <option value="watch">非持仓自选</option>
          </select>
        </label>
        <label className="flex items-center gap-1 text-xs text-muted-foreground">
          信号类型
          <select
            aria-label="信号类型"
            value={signalScope}
            onChange={(e) => setSignalScope(e.target.value as typeof signalScope)}
            className="rounded border bg-background px-2 py-1 text-foreground"
          >
            <option value="all">全部</option>
            <option value="alerts">当前触发/可操作</option>
            <option value="entry">分时开仓判断</option>
            <option value="sell">卖点/离场风险</option>
            <option value="t0">底仓做T</option>
          </select>
        </label>
        <span className="text-xs text-muted-foreground">显示 {filteredItems.length} / {data?.items?.length || 0} 只</span>
      </div>

      {err && (
        <div className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-500">
          {err}{data && `；以下仍为上次成功数据（${lastUpdated || "时间未知"}）`}
        </div>
      )}

      {!data && !err && (
        <div className="p-6 text-sm text-muted-foreground">
          <Loader2 className="inline h-4 w-4 animate-spin" /> 加载中…
        </div>
      )}

      <section className="rounded-lg border p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-semibold">买入 / 卖出 / 做T提醒</span>
          <span className="text-xs text-muted-foreground">当前判定及历史提醒 · {signalFeed.length} 条</span>
        </div>
        {signalFeed.length === 0 ? (
          <div className="text-xs text-muted-foreground">当前没有已触发的技术信号。</div>
        ) : (
          <div className="max-h-[28rem] space-y-1 overflow-y-auto">
            {signalFeed.map((signal) => {
              const isSell = signal.category.includes("卖") || isSellOrStopAlert(signal.label, signal.detail);
              const sellSignal = isSell && signal.level === "high";
              const buySignal = signal.category.includes("买");
              const tone: "red" | "emerald" | "sky" | "amber" = sellSignal ? "red" : buySignal ? "emerald" :
                signal.level === "low" ? "sky" : "amber";
              const toneClasses: Record<typeof tone, string> = {
                red: "border-red-500/30 bg-red-500/10 text-red-600",
                emerald: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700",
                sky: "border-sky-500/30 bg-sky-500/10 text-sky-600",
                amber: "border-amber-500/30 bg-amber-500/10 text-amber-700",
              };
              const toneText: Record<typeof tone, string> = {
                red: "text-red-600",
                emerald: "text-emerald-700",
                sky: "text-sky-600",
                amber: "text-amber-700",
              };
              const toneBorder: Record<typeof tone, string> = {
                red: "border-l-red-500",
                emerald: "border-l-emerald-500",
                sky: "border-l-sky-500",
                amber: "border-l-amber-500",
              };
              const levelLabel = isSell
                ? sellSignal ? "卖出/离场" : "观察/预警"
                : buySignal ? "买入提醒"
                  : signal.level === "high" ? "高" : signal.level === "low" ? "低" : "中";
              return (
              <div key={signal.key} className={cn(
                "flex items-start justify-between gap-3 border-b border-l-2 py-1.5 pl-2 last:border-b-0",
                toneBorder[tone],
              )}>
                <span className="flex min-w-0 items-start gap-1.5 text-[11px]">
                  <span className={cn("mt-0.5 shrink-0 font-mono font-bold", toneText[tone])}>
                    {sellSignal ? "!" : buySignal ? "+" : signal.level === "low" ? "·" : "~"}
                  </span>
                  <span className="min-w-0">
                    <span className="font-medium">{signal.name} <span className="font-mono text-muted-foreground">{signal.code}</span></span>
                    <span className="ml-1 rounded bg-muted px-1 py-0.5 text-[9px] text-muted-foreground">{signal.category}</span>
                    <span className={cn("ml-1 rounded border px-1 py-0.5 text-[9px] font-semibold", toneClasses[tone])}>{levelLabel}</span>
                    {signal.stale && <span className="ml-1 rounded bg-amber-500/10 px-1 py-0.5 text-[9px] text-amber-600">行情过期，仍保留</span>}
                    <span className="mt-0.5 block text-foreground/90">{signal.label}</span>
                    {signal.detail && <span className="block leading-snug text-muted-foreground">{signal.detail}</span>}
                  </span>
                </span>
                <span className="shrink-0 whitespace-nowrap text-right font-mono text-[10px] text-muted-foreground">
                  <span className="block">价 {signal.price != null ? fmt(signal.price, 2) : "未知"}</span>
                  <span className="block">{signal.time}</span>
                </span>
              </div>
            );
            })}
          </div>
        )}
      </section>

      <div className="grid gap-4 md:grid-cols-2">
        {filteredItems.map((it) => (
          <section key={it.code} className="rounded-lg border p-4">
            <div className="mb-3 flex items-baseline justify-between">
              <div className="flex items-baseline gap-2">
                <span className="text-lg font-semibold">{it.name}</span>
                <span className="font-mono text-xs text-muted-foreground">{it.code}</span>
              </div>
              {!it.available ? (
                <span className="text-xs text-muted-foreground">{it.error || "无数据"}</span>
              ) : (
                <div className={cn("font-mono text-lg font-bold tabular-nums", pctCls(it.pct))}>
                  {fmt(it.price, 2)}
                  <span className="ml-1 text-xs">
                    {it.pct != null && it.pct > 0 ? "+" : ""}{fmt(it.pct, 2)}%
                  </span>
                </div>
              )}
            </div>
            {it.available && (
              <div className={cn("mb-3 text-xs", it.stale ? "text-amber-600" : "text-muted-foreground")}>
                行情时间 {signalTime(it.quote_time)}
                {it.stale && ` · 行情过期${it.stale_reason ? `：${it.stale_reason}` : ""}`}
              </div>
            )}
            {it.available && (
              <div hidden>
                {/* 提醒只在上方统一区域展示，指标诊断留作后续需要时再启用。 */}
                {/* 开仓准入与持仓退出/做T用途分开显示 */}
                {it.tjudge && (
                  <div className="mb-4 rounded-md border p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">分时买入判定（能否开仓·六规则{it.stale ? "·行情过期" : ""}）</span>
                      <span className={cn("rounded border px-2 py-0.5 text-xs font-bold", sideBadge(verdictSide(it.tjudge.verdict)))}>
                        {it.tjudge.verdict}
                      </span>
                    </div>
                    <div className="mb-2 text-xs text-muted-foreground">
                      {it.tjudge.reason}
                      {it.tjudge.vwap != null && (
                        <> · 分时均价 <span className="font-mono">{it.tjudge.vwap.toFixed(2)}</span></>
                      )}
                      {it.tjudge.time && <> · {signalTime(it.tjudge.time, it.quote_time)}</>}
                    </div>
                    <div className="grid grid-cols-1 gap-1">
                      {it.tjudge.rules.map((r) => (
                        <div key={r.key} className="flex items-start justify-between gap-2 text-xs">
                          <span className="flex items-center gap-1.5 whitespace-nowrap">
                            <span className={cn("font-mono font-bold", stateCls(r.state))}>{stateIcon(r.state)}</span>
                            <span className="font-mono text-xs text-muted-foreground">{r.key.toUpperCase()}</span>
                            <span className="text-foreground/90">{r.name}</span>
                          </span>
                          <span className={cn("text-right text-xs", stateCls(r.state))}>{r.detail}</span>
                        </div>
                      ))}
                    </div>
                    <div className="mt-2 border-t pt-2 text-xs leading-snug text-muted-foreground">
                      分时六规则现成判定（站上均价线/回踩不破/缩量/底部稳/二波/多周期MACD共振），仅分时状态参考，非买卖指令。
                    </div>
                  </div>
                )}

                {/* 分时卖点信号（analysis/sell_watch.py 承接判据）：与上面的买入判定互为对照 */}
                {(() => {
                  if (!isSellAlertExempt(it.code, it.name)) return null;
                  const liveSigs = (it.sell?.signals || []).map((s) => ({
                    key: `live|${s.signal || s.label || ""}`,
                    level: s.level === "confirm" ? "high" : "mid",
                    label: s.label || s.signal || "分时卖点",
                    action: s.action || "",
                    detail: s.detail || "",
                    ts: it.sell?.time || "",
                  }));
                  const sigs = it.sell
                    ? liveSigs
                    : (sellByCode.get(it.code) || []).map((a) => ({
                        key: a.id || a.ts || "",
                        level: a.level === "high" ? "high" : "mid",
                        label: a.label || a.signal || "分时卖点",
                        action: a.action || "",
                        detail: a.detail || "",
                        ts: a.ts || "",
                      }));
                  if (sigs.length === 0) return null;
                  const hard = sigs.filter((s) => s.level === "high");
                  return (
                    <div className={cn("mb-4 rounded-md border p-3",
                      it.stale ? "border-muted-foreground/30 bg-muted/30" :
                      hard.length > 0 ? "border-red-500/40 bg-red-500/5" : "border-amber-500/30 bg-amber-500/5")}>
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold">
                          分时卖点信号（{it.stale ? "历史信号·行情过期" : "持仓离场风险"}）
                        </span>
                        <span className={cn("rounded border px-2 py-0.5 text-xs font-bold",
                          it.stale ? "border-muted-foreground/30 bg-muted text-muted-foreground" :
                          hard.length > 0 ? "border-red-500/40 bg-red-500/10 text-red-500"
                                          : "border-amber-500/40 bg-amber-500/10 text-amber-500")}>
                          {it.stale ? "行情过期·信号仍保留" : hard.length > 0 ? "卖出/离场" : "观察/预警"}
                        </span>
                      </div>
                      <div className="space-y-1">
                        {sigs.map((s) => (
                          <div key={s.key} className="flex items-start justify-between gap-2 text-[11px]">
                            <span className="flex items-start gap-1.5">
                              <span className={cn("mt-0.5 font-mono font-bold",
                                s.level === "high" ? "text-red-500" : "text-amber-500")}>
                                {s.level === "high" ? "!" : "~"}
                              </span>
                              <span className="text-foreground/90">
                                  <span className={cn("mr-1 rounded px-1 py-0.5 text-[9px]",
                                    s.level === "high" ? "bg-red-500/10 text-red-500" : "bg-amber-500/10 text-amber-600")}>
                                    {it.stale
                                      ? s.level === "high" ? "历史卖出/离场" : "历史观察/预警"
                                      : s.level === "high" ? "卖出/离场" : "观察/预警"}
                                  </span>
                                  <span className="font-medium">{s.label}</span>
                                {s.action ? <span className="text-muted-foreground"> · {s.action}</span> : null}
                                {s.detail ? (
                                  <span className="block text-xs leading-snug text-muted-foreground">{s.detail}</span>
                                ) : null}
                              </span>
                            </span>
                            <span className="shrink-0 font-mono text-xs text-muted-foreground">{signalTime(s.ts, it.quote_time)}</span>
                          </div>
                        ))}
                      </div>
                      <div className="mt-2 border-t pt-2 text-xs leading-snug text-muted-foreground">
                        承接判据（均价线破位/全天压均价线/阴跌不止/高低点同步下移/冲高回落/尾盘走弱/拉升缩量）：
                        卖出/离场=按纪律执行；观察/预警=盯盘，收复即撤销。仅提醒，不自动下单。
                      </div>
                    </div>
                  );
                })()}

                {/* 分时能否做T：不T红线 + 正T抄底(负乖离≥1.5%+止跌) / 倒T高抛(正乖离≥2%+近期未放量) */}
                {it.t0 && (
                  <div className="mb-4 rounded-md border p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">分时能否做T（底仓滚动{it.stale ? "·行情过期" : ""}）</span>
                      <span className={cn("rounded border px-2 py-0.5 text-xs font-bold", sideBadge(t0Side(it.t0.verdict)))}>
                        {it.t0.verdict}
                      </span>
                    </div>
                    {it.context && (
                      <div className="mb-2 rounded border bg-muted/30 px-2 py-1.5 text-[11px] leading-snug">
                        <div className="mb-1 flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-foreground/90">大盘 / 板块 / 锚点环境</span>
                          <span className={cn("rounded border px-1.5 py-0.5 text-[10px] font-bold", sideBadge(envSide(it.context.stance)))}>
                            {it.context.stance_label}
                          </span>
                          <span className="text-muted-foreground">系统性下跌不做T · 逆风正T需价格确认+近期量能辅助确认</span>
                        </div>
                        <div className="text-muted-foreground">{it.context.summary}</div>
                        {it.history_capture && (
                          <div className="mt-1 text-muted-foreground">
                            历史快照归档：{it.history_capture.captured ? "已保存" : `未保存（${it.history_capture.reason || "未知原因"}）`}
                            {it.history_capture.quote_time ? ` · ${signalTime(it.history_capture.quote_time)}` : ""}
                            {" · 盘口及环境仅从归档时点起可回放"}
                          </div>
                        )}
                        {it.t0.intraday.positive_t_environment === "unknown" && (
                          <div className="mb-2 rounded border border-amber-500/30 bg-amber-500/5 px-2 py-1.5 text-[11px] text-amber-700">
                            环境未验证：默认不拦截个股做T判定；事件提示可用 `--require-env` 要求大盘和板块数据完整。
                          </div>
                        )}
                      </div>
                    )}
                    <div className="mb-2 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-xs text-muted-foreground">
                      <span title="日线均线是慢变量，仅背景参考；分时支撑看分时均价线 VWAP">日线MA5 <span className="text-foreground/80">{fmt(it.t0.ma.MA5, 2)}</span></span>
                      <span title="日线均线是慢变量，仅背景参考；分时支撑看分时均价线 VWAP">日线MA10 <span className="text-foreground/80">{fmt(it.t0.ma.MA10, 2)}</span></span>
                      <span title="日线均线是慢变量，仅背景参考；分时支撑看分时均价线 VWAP">日线MA20 <span className="text-foreground/80">{fmt(it.t0.ma.MA20, 2)}</span></span>
                      <span title="今日累计量 / (昨日全天量 × 已交易时间占比)，避免早盘恒判缩量">按时段量比 <span className="text-foreground/80">{fmt(it.t0.intraday.vol_ratio, 2)}</span></span>
                      <span>分时乖离 <span className={posCls(it.t0.intraday.bias_vwap > 0 ? "上方" : "下方")}>{it.t0.intraday.bias_vwap > 0 ? "+" : ""}{fmt(it.t0.intraday.bias_vwap, 1)}%</span></span>
                      <span>振幅 <span className="text-foreground/80">{fmt(it.t0.intraday.amplitude, 1)}%</span></span>
                      {it.t0.intraday.vwap != null && <span>VWAP <span className="text-foreground/80">{fmt(it.t0.intraday.vwap, 2)}</span></span>}
                      {it.t0.intraday.vwap_trend && (
                        <span title="当前累计VWAP与10分钟前相比，不单独触发或否决信号">
                          VWAP趋势 <span className="text-foreground/80">{it.t0.intraday.vwap_trend}
                            {it.t0.intraday.vwap_slope_pct != null && ` ${it.t0.intraday.vwap_slope_pct > 0 ? "+" : ""}${fmt(it.t0.intraday.vwap_slope_pct, 2)}%`}
                          </span>
                        </span>
                      )}
                      {it.t0.intraday.recent_volume_ratio != null && (
                        <span title="近5根1分钟K均量 / 前15根均量">短期量能 <span className="text-foreground/80">{fmt(it.t0.intraday.recent_volume_ratio, 2)}倍</span></span>
                      )}
                      {it.t0.intraday.same_time_volume_ratio != null ? (
                        <span title={`当前累计成交量 / 近${it.t0.intraday.same_time_volume_days || 0}个有数据交易日同刻累计量中位数`}>
                          同刻量能 <span className="text-foreground/80">{fmt(it.t0.intraday.same_time_volume_ratio, 2)}倍（{it.t0.intraday.same_time_volume_days}日）</span>
                        </span>
                      ) : (
                        <span title={it.t0.intraday.same_time_volume_issue || "历史分钟数据不可用"}>
                          同刻量能 <span className="text-muted-foreground">样本不足</span>
                        </span>
                      )}
                      {it.t0.intraday.intraday_atr_pct != null && (
                        <span title="近14根1分钟K平均真实波幅 / 现价，仅作波动参考">
                          1分钟ATR <span className="text-foreground/80">{fmt(it.t0.intraday.intraday_atr_pct, 2)}%</span>
                        </span>
                      )}
                      {it.t0.intraday.gross_vwap_space_pct != null && (
                        <span title="按现价回到VWAP的理论空间，扣固定往返成本假设；不代表一定回归">
                          回归空间净值 <span className="text-foreground/80">
                            {fmt(it.t0.intraday.gross_vwap_space_pct, 2)}% − {it.t0.intraday.estimated_round_trip_cost_bps}bps
                            {" = "}{fmt(it.t0.intraday.net_vwap_space_pct, 2)}%
                          </span>
                        </span>
                      )}
                      <span title="分时K线已按当日截断，避免昨日尾盘混入">分时根数 <span className="text-foreground/80">{it.t0.intraday.bars}</span></span>
                    </div>
                    {it.t0.execution?.requires_sellable_inventory && (
                      <div className={cn("mb-2 rounded border px-2 py-1.5 text-[11px] leading-snug",
                        holdingCodes.includes(it.code)
                          ? "border-amber-500/30 bg-amber-500/5 text-amber-700"
                          : "border-red-500/30 bg-red-500/5 text-red-600")}>
                        <strong>A股T+1可执行性：</strong>
                        {holdingCodes.includes(it.code)
                          ? "监控池标记为持仓，但未核验可卖股数或今日买入部分；请确认有昨日及以前买入的可卖底仓。"
                          : "该股不在持仓列表中，当前做T形态不可直接执行；做T必须有可卖底仓。"}
                        {" "}{it.t0.execution.note}
                      </div>
                    )}
                    <div className="space-y-0.5">
                      {it.t0.gates.map((g) => (
                        <div key={g.name} className="flex items-start justify-between gap-2 text-[11px]">
                          <span className="flex items-center gap-1.5 whitespace-nowrap">
                            <span className={cn("font-mono font-bold", stateCls(g.state))}>{stateIcon(g.state)}</span>
                            <span className="text-muted-foreground">红线</span>
                            <span className="text-foreground/90">{g.name}</span>
                          </span>
                          <span className={cn("text-right text-xs", stateCls(g.state))}>{g.detail}</span>
                        </div>
                      ))}
                      {it.t0.signals.map((rawSignal) => {
                        const s = displayT0Signal(rawSignal);
                        return (
                        <div key={s.name} className="flex items-start justify-between gap-2 text-[11px]">
                          <span className="flex items-center gap-1.5 whitespace-nowrap">
                            <span className={cn("font-mono font-bold", stateCls(s.state))}>{stateIcon(s.state)}</span>
                            <span className={cn("rounded px-1 text-[9px]", s.kind === "正T" ? "bg-red-500/10 text-red-500" : s.kind === "倒T" ? "bg-green-500/10 text-green-500" : "bg-muted text-muted-foreground")}>{s.kind}</span>
                            <span className="text-foreground/90">{s.name}</span>
                          </span>
                          <span className={cn("text-right text-xs", stateCls(s.state))}>{s.detail}</span>
                        </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 多周期(1/5/15分)MACD做T判断：复用现成金叉/背离函数 */}
                {!it.stale && it.multi_macd && it.multi_macd.periods.length > 0 && (
                  <div className="mb-4 rounded-md border p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">多周期 MACD 做T判断</span>
                      <span className={cn("rounded border px-2 py-0.5 text-xs font-bold",
                        sideBadge(multiVerdictSide(it.multi_macd.verdict)))}>
                        偏多周期 {it.multi_macd.bull_periods} / 偏空 {it.multi_macd.bear_periods}
                      </span>
                    </div>
                    <div className={cn("mb-2 text-[11px]", sideCls(multiVerdictSide(it.multi_macd.verdict)))}>
                      {it.multi_macd.verdict}
                    </div>
                    <div className="space-y-2">
                      {it.multi_macd.periods.map((p) => (
                        <div key={p.period} className="rounded border px-2 py-1.5">
                          <div className="mb-1 flex items-center justify-between gap-2">
                            <span className="flex items-center gap-2 font-mono text-[11px]">
                              <span className="font-bold">{p.period.toUpperCase()}</span>
                              <span className="text-muted-foreground">
                                DIF {fmt(p.DIF, 4)} · DEA {fmt(p.DEA, 4)} · 柱 {fmt(p.H, 4)}
                              </span>
                            </span>
                            <span className={cn("rounded border px-1.5 py-0.5 text-[10px] font-bold",
                              sideBadge(multiDirSide(p.direction)))}>
                              {p.direction}
                            </span>
                          </div>
                          <div className="space-y-0.5">
                            {p.items.map((s) => (
                              <div key={s.name} className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="flex items-center gap-1.5">
                                  <span className={cn("font-mono font-bold", sideCls(s.side))}>{sideMark(s.side)}</span>
                                  <span className="text-foreground/90">{s.name}</span>
                                </span>
                                <span className={cn("text-right text-[10px]", sideCls(s.side))}>{s.note}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="mt-2 border-t pt-2 text-[10px] leading-snug text-muted-foreground">
                      {it.multi_macd.disclaimer}
                    </div>
                  </div>
                )}

                {/* 多周期(5/15/30/60分)MACD交叉阈值与买卖参考位（analysis/t0_signal.py levels） */}
                {!it.stale && it.t0_levels && it.t0_levels.periods.length > 0 && (
                  <div className="mb-4 rounded-md border p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">多周期 MACD 阈值（5/15/30/60分·做T参考）</span>
                      <span className="font-mono text-[10px] text-muted-foreground">{signalTime(it.t0_levels.as_of, it.quote_time)}</span>
                    </div>
                    <div className="mb-2 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
                      <span>现价 <span className="text-foreground/80">{fmt(it.t0_levels.close, 2)}</span></span>
                      <span>今日 H/L <span className="text-foreground/80">{fmt(it.t0_levels.today_high, 2)}/{fmt(it.t0_levels.today_low, 2)}</span></span>
                      {it.t0_levels.week_high != null && (
                        <span>近5日 H/L <span className="text-foreground/80">{fmt(it.t0_levels.week_high, 2)}/{fmt(it.t0_levels.week_low, 2)}</span></span>
                      )}
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[560px] border-collapse text-left text-[11px]">
                        <thead>
                          <tr className="border-b text-muted-foreground">
                            <th className="px-1.5 py-1">周期</th>
                            <th className="px-1.5 py-1">DIF / DEA / 柱</th>
                            <th className="px-1.5 py-1">下一根交叉</th>
                            <th className="px-1.5 py-1">走平2根</th>
                            <th className="px-1.5 py-1">走平4根</th>
                          </tr>
                        </thead>
                        <tbody>
                          {it.t0_levels.periods.map((p) => (
                            <tr key={p.period} className="border-b font-mono last:border-0">
                              <td className="px-1.5 py-1 font-bold">{p.period.toUpperCase()}</td>
                              <td className="px-1.5 py-1 text-muted-foreground">
                                {fmt(p.dif, 4)} / {fmt(p.dea, 4)} / {fmt(p.hist, 4)}
                              </td>
                              <td className="px-1.5 py-1">{fmt(p.next_cross, 2)}</td>
                              <td className="px-1.5 py-1">{fmt(p.hold2_cross, 2)}</td>
                              <td className="px-1.5 py-1">{fmt(p.hold4_cross, 2)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {(it.t0_levels.buy_refs.length > 0 || it.t0_levels.sell_refs.length > 0) && (
                      <div className="mt-2 space-y-0.5 text-[11px]">
                        {it.t0_levels.buy_refs.map((ref) => (
                          <div key={`buy-${ref.period}`} className="flex items-start justify-between gap-2">
                            <span className="font-mono text-red-500">买点参考 {ref.period.toUpperCase()}</span>
                            <span className="text-right font-mono text-muted-foreground">
                              下一根金叉 &gt;{fmt(ref.next_bar_price, 2)} · 走平4根 &gt;{fmt(ref.hold4_price, 2)}
                            </span>
                          </div>
                        ))}
                        {it.t0_levels.sell_refs.map((ref) => (
                          <div key={`sell-${ref.period}`} className="flex items-start justify-between gap-2">
                            <span className="font-mono text-green-500">卖点参考 {ref.period.toUpperCase()}</span>
                            <span className="text-right font-mono text-muted-foreground">
                              下一根死叉 &lt;{fmt(ref.next_bar_price, 2)} · 走平4根 &lt;{fmt(ref.hold4_price, 2)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                    {it.t0_levels.note && (
                      <div className="mt-2 border-t pt-2 text-[10px] leading-snug text-muted-foreground">{it.t0_levels.note}</div>
                    )}
                  </div>
                )}

                {/* 布林3倍标准差做T（30分/60分/日线）：MA20±2/3σ + 放量/底背离过滤 */}
                {it.t0_boll && it.t0_boll.length > 0 && (
                  <div className="mb-4 rounded-md border p-3">
                    <div className="mb-2 flex items-center justify-between gap-2 text-xs font-semibold">
                      <span>布林3倍标准差做T（MA20±2/3σ·放量/底背离过滤）</span>
                      {it.stale && <span className="font-normal text-amber-600">行情过期·历史信号保留</span>}
                    </div>
                    <div className="space-y-2">
                      {it.t0_boll.map((row) => (
                        <div key={row.period} className="rounded border px-2 py-1.5">
                          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                            <span className="flex items-center gap-2 font-mono text-[11px]">
                              <span className="font-bold">{row.period.toUpperCase()}</span>
                              <span className="text-muted-foreground">收 {fmt(row.close, 2)}</span>
                              <span className={cn(
                                "rounded border px-1.5 py-0.5 text-[10px] font-bold",
                                row.b_cond_now
                                  ? "border-red-500/40 bg-red-500/10 text-red-500"
                                  : row.position === "中轨上方"
                                    ? "border-red-500/30 bg-red-500/5 text-red-500"
                                    : "border-muted-foreground/30 bg-muted/40 text-muted-foreground",
                              )}>
                                {row.position}
                              </span>
                            </span>
                            <span className="font-mono text-[10px] text-muted-foreground">GJ {fmt(row.gj_pct, 2)}%</span>
                          </div>
                          <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
                            <span>中轨 <span className="text-foreground/80">{fmt(row.mid, 2)}</span></span>
                            <span>2σ下轨 <span className="text-foreground/80">{fmt(row.dn2, 2)}</span></span>
                            <span className={row.b_cond_now ? "text-red-500" : ""}>
                              {row.k3 ?? 3}σ下轨 <span className="text-foreground/80">{fmt(row.dn3, 2)}</span>
                            </span>
                            <span>2σ上轨 <span className="text-foreground/80">{fmt(row.top2, 2)}</span></span>
                            <span>带宽 <span className="text-foreground/80">{fmt(row.width, 1)}%</span></span>
                          </div>
                          {(row.recent_signals || []).length > 0 && (
                            <div className="mt-1 space-y-0.5">
                              {(row.recent_signals || []).slice(-3).map((s, i) => (
                                <div key={`${s.dt || ""}-${s.kind}-${i}`} className="flex items-center justify-between gap-2 text-[11px]">
                                  <span className={cn(
                                    "font-mono font-bold",
                                    s.kind === "卖" ? "text-green-500" : s.kind === "强买" ? "text-red-500" : "text-muted-foreground",
                                  )}>
                                    {s.kind} @ {fmt(s.price, 2)}
                                  </span>
                                  <span className="font-mono text-[10px] text-muted-foreground">{signalTime(s.dt, it.quote_time)}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                    <div className="mt-2 border-t pt-2 text-[10px] leading-snug text-muted-foreground">
                      布林顶底公式：MA20±2/3倍标准差；强买=跌破3σ下轨后收回且放量1.5倍或MACD底背离，观察=无放量/背离确认，卖=升破2σ上轨；FILTER去重。仅技术参考，不含买卖点/仓位/止损。
                    </div>
                  </div>
                )}

                {!it.stale && Object.keys(it.intraday_macd || {}).length > 0 && (
                  <div className="mb-4 rounded-md border p-3">
                    <div className="mb-2 text-xs font-semibold">分钟 MACD（1/5/15分·做T参考）</div>
                    <div className="space-y-2">
                      {Object.entries(it.intraday_macd).map(([p, m]) => (
                        <div key={p} className="flex items-center justify-between rounded-md border px-3 py-2">
                          <span className="text-xs text-muted-foreground">{p.toUpperCase()}</span>
                          <div className="flex gap-4 font-mono text-xs tabular-nums">
                            <span>DIF {fmt(m.DIF, 4)}</span>
                            <span>DEA {fmt(m.DEA, 4)}</span>
                            <span className={m.H != null && m.H >= 0 ? "text-red-500" : "text-green-500"}>
                              柱 {fmt(m.H, 4)}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* 日线级别：默认折叠（页面主判断看上方分时信号，点开再看日线） */}
                <Collapsible
                  title="日线级别（共识 · 指标 · 信号方向 · 均线/BOLL/MACD）"
                  badge={it.signals ? (
                    <span className={cn("rounded border px-2 py-0.5 text-[10px] font-bold", sideBadge(it.signals.dir_side))}>
                      {it.signals.direction}
                    </span>
                  ) : it.consensus ? (
                    <span className={cn("rounded border px-2 py-0.5 text-[10px] font-bold",
                      it.consensus.stance === "偏多" ? "text-red-500" :
                      it.consensus.stance === "偏空" ? "text-green-600" : "text-muted-foreground")}>
                      {it.consensus.stance}
                    </span>
                  ) : undefined}
                >
                  {!it.stale && it.consensus && (
                    <div className="mb-3 rounded-md border p-2.5" title={it.consensus.disclaimer}>
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold">面板合议（最多5类）</span>
                        <span className={cn("rounded border px-2 py-0.5 text-xs font-bold",
                          it.consensus.stance === "偏多" ? "text-red-500" :
                          it.consensus.stance === "偏空" ? "text-green-600" : "text-muted-foreground")}>
                          {it.consensus.stance}
                        </span>
                      </div>
                      <div className="mb-1.5 text-xs leading-relaxed text-muted-foreground">
                        {it.consensus.desc}；级别共振已单独展示、不重复计票，分时信号间存在相关性。
                      </div>
                      <div className="mb-1.5 text-xs text-muted-foreground">
                        多 {it.consensus.bull} · 空 {it.consensus.bear} · 中 {it.consensus.neutral}（{it.consensus.total} 类有效面板）
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {it.consensus.votes.map((v, i) => (
                          <span key={i} className={cn("rounded border px-1.5 py-0.5 text-[10px]",
                            v.side > 0 ? "text-red-500" : v.side < 0 ? "text-green-600" : "text-muted-foreground")}>
                            {v.name} {v.side > 0 ? "+" : v.side < 0 ? "−" : "·"}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="mb-3 flex flex-wrap items-center gap-1.5 text-[10px]">
                    {!it.stale && it.resonance && (
                      <span className={cn("rounded border px-1.5 py-0.5 font-bold", sideBadge(it.resonance.score))}>
                        {it.resonance.label}
                      </span>
                    )}
                    {it.RSI != null && <span className="rounded border px-1.5 py-0.5 text-muted-foreground">RSI {fmt(it.RSI, 1)}</span>}
                    {it.KDJ_J != null && <span className="rounded border px-1.5 py-0.5 text-muted-foreground">KDJ J {fmt(it.KDJ_J, 1)}</span>}
                    {it.ADX != null && <span className="rounded border px-1.5 py-0.5 text-muted-foreground">ADX {fmt(it.ADX, 1)}</span>}
                    {it.ATR != null && <span className="rounded border px-1.5 py-0.5 text-muted-foreground">ATR {fmt(it.ATR, 2)}</span>}
                    {it.VOL_RATIO != null && <span className="rounded border px-1.5 py-0.5 text-muted-foreground">量比 {fmt(it.VOL_RATIO, 1)}</span>}
                    {it.VOL_RATIO_5D != null && <span className="rounded border px-1.5 py-0.5 text-muted-foreground">5日量比 {fmt(it.VOL_RATIO_5D, 2)}</span>}
                    {it.TURNOVER != null && <span className="rounded border px-1.5 py-0.5 text-muted-foreground">换手 {fmt(it.TURNOVER, 1)}%</span>}
                    {it.HIGH52_POS != null && <span className="rounded border px-1.5 py-0.5 text-muted-foreground">52周位 {fmt(it.HIGH52_POS, 0)}%</span>}
                    {it.MARKET_REGIME === 1 && <span className="rounded border px-1.5 py-0.5 text-red-500">多头排列</span>}
                    {it.MARKET_REGIME === -1 && <span className="rounded border px-1.5 py-0.5 text-green-600">空头排列</span>}
                    {it.MAIN_COST?.price_vs_vwap_pct != null && (
                      <span className="rounded border px-1.5 py-0.5 text-muted-foreground">距VWAP成本 {it.MAIN_COST.price_vs_vwap_pct > 0 ? "+" : ""}{fmt(it.MAIN_COST.price_vs_vwap_pct, 1)}%</span>
                    )}
                  </div>
                  {it.signals && (
                    <div className="mb-3 rounded-md border p-3">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold">信号方向</span>
                        <span className={cn("rounded border px-2 py-0.5 text-xs font-bold", sideBadge(it.signals.dir_side))}>
                          {it.signals.direction}
                        </span>
                      </div>
                      <div className="mb-2 text-[11px] text-muted-foreground">
                        多 {it.signals.bull} · 空 {it.signals.bear} · 中 {it.signals.neutral}（现成信号多数票）
                      </div>
                      <div className="grid grid-cols-1 gap-1">
                        {it.signals.items.map((s) => (
                          <div key={s.name} className="flex items-center justify-between gap-2 text-xs">
                            <span className="flex items-center gap-1.5">
                              <span className={cn("font-mono font-bold", sideCls(s.side))}>{sideMark(s.side)}</span>
                              <span className="text-foreground/90">{s.name}</span>
                            </span>
                            <span className={cn("text-right text-[11px]", sideCls(s.side))}>{s.note}</span>
                          </div>
                        ))}
                      </div>
                      <div className="mt-2 border-t pt-2 text-xs leading-snug text-muted-foreground">
                        {it.signals.disclaimer}
                      </div>
                    </div>
                  )}

                  <div className="mb-2 text-xs font-medium text-muted-foreground">均线</div>
                  <div className="grid grid-cols-3 gap-2">
                    <Metric label="MA5" value={fmt(it.MA5)} extra={it.MA5_pos || undefined} />
                    <Metric label="MA20" value={fmt(it.MA20)} extra={it.MA20_pos || undefined} />
                    <Metric label="MA60" value={fmt(it.MA60)} />
                  </div>

                  <div className="mb-2 mt-4 text-xs font-medium text-muted-foreground">
                    布林 BOLL(20,2) <span className={cn("ml-1", posCls(it.BOLL_pos))}>{it.BOLL_pos}</span>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <Metric label="下轨" value={fmt(it.BOLL_D)} />
                    <Metric label="中轨" value={fmt(it.BOLL_M)} />
                    <Metric label="上轨" value={fmt(it.BOLL_U)} />
                  </div>

                  <div className="mb-2 mt-4 flex items-center justify-between text-xs font-medium text-muted-foreground">
                    <span>MACD(12,26,9)</span>
                    <span className={cn(it.MACD_cross === "金叉区" ? "text-red-500" : "text-green-500")}>
                      {it.MACD_cross}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <Metric label="DIF" value={fmt(it.MACD_DIF, 4)} />
                    <Metric label="DEA" value={fmt(it.MACD_DEA, 4)} />
                    <Metric label="柱" value={fmt(it.MACD_H, 4)} />
                  </div>
                </Collapsible>

                {/* 周线级别：默认折叠，点击展开 */}
                {it.weekly?.available && (
                  <Collapsible
                    title="周线级别判断"
                    className="border-amber-500/30 bg-amber-500/5"
                    badge={(
                      <span className={cn("rounded border px-2 py-0.5 text-xs font-bold", sideBadge(it.weekly.dir_side ?? 0))}>
                        {it.weekly.direction}
                      </span>
                    )}
                  >
                    <div className={cn("mb-2 text-[11px] font-medium", sideCls(it.weekly.dir_side ?? 0))}>
                      {it.weekly.verdict}
                    </div>
                    <div className="mb-2 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px] text-muted-foreground">
                      <span>DIF <span className="text-foreground/80">{fmt(it.weekly.DIF, 4)}</span></span>
                      <span>DEA <span className="text-foreground/80">{fmt(it.weekly.DEA, 4)}</span></span>
                      <span>柱 <span className={cn((it.weekly.H ?? 0) >= 0 ? "text-red-500" : "text-green-500")}>{fmt(it.weekly.H, 4)}</span></span>
                      <span>{it.weekly.cross_label}</span>
                      <span>{it.weekly.zero}</span>
                      <span>{it.weekly.hist_state}</span>
                      <span>周线MA5 <span className="text-foreground/80">{fmt(it.weekly.MA5, 2)}</span></span>
                      <span>MA10 <span className="text-foreground/80">{fmt(it.weekly.MA10, 2)}</span></span>
                      <span>{it.weekly.weeks}周 · {it.weekly.partial ? "本周未收" : it.weekly.last_week}</span>
                    </div>
                    <div className="space-y-0.5">
                      {(it.weekly.items || []).map((s) => (
                        <div key={s.name} className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="flex items-center gap-1.5">
                            <span className={cn("font-mono font-bold", sideCls(s.side))}>{sideMark(s.side)}</span>
                            <span className="text-foreground/90">{s.name}</span>
                          </span>
                          <span className={cn("text-right text-[10px]", sideCls(s.side))}>{s.note}</span>
                        </div>
                      ))}
                    </div>
                    <div className="mt-2 border-t pt-2 text-[10px] leading-snug text-muted-foreground">
                      {it.weekly.disclaimer}
                    </div>
                  </Collapsible>
                )}
              </div>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
