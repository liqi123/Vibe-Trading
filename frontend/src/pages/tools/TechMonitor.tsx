import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, Loader2, Plus, RefreshCw, X } from "lucide-react";
import { api } from "@/lib/api";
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

interface T0Judge {
  verdict: string; // 不做T / 可正T(低吸) / 可倒T(高抛) / 观察·暂无T点
  reason: string;
  gates: { name: string; state: string; detail: string }[];
  signals: { name: string; kind: string; state: string; detail: string }[];
  ma: { MA5: number; MA10: number; MA20: number; bias20: number };
  intraday: { high: number; low: number; amplitude: number; vwap: number | null; vol_ratio: number; bias_vwap: number; bars: number };
  disclaimer: string;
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
  signals?: SignalPanel | null;
  tjudge?: TJudgement | null;
  multi_macd?: MultiMacdPanel | null;
  t0?: T0Judge | null;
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
const t0Side = (v: string) => (v.includes("可") ? 1 : v.includes("不做T") ? -1 : 0);
const stateIcon = (s: string) => (s === "pass" ? "✓" : s === "fail" ? "✗" : s === "weak" ? "⚠" : "○");
const stateCls = (s: string) =>
  s === "pass" ? "text-red-500" : s === "fail" ? "text-green-500" : "text-muted-foreground";

function Metric({ label, value, extra }: { label: string; value: string; extra?: string }) {
  return (
    <div className="rounded-md border p-2">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="font-mono text-sm tabular-nums">
        {value}
        {extra && <span className={cn("ml-1 text-[11px]", posCls(extra))}>{extra}</span>}
      </div>
    </div>
  );
}

export function TechMonitor() {
  const [codeList, setCodeList] = useState<string[]>(loadCodes);
  const [input, setInput] = useState("");
  const [suggestions, setSuggestions] = useState<{ code: string; name: string }[]>([]);
  const [data, setData] = useState<TechPayload | null>(null);
  const [now, setNow] = useState("");
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [alerts, setAlerts] = useState<TechAlert[]>([]);
  const [entryItems, setEntryItems] = useState<EntryAItem[]>([]);
  const [entryAsOf, setEntryAsOf] = useState("");
  const codes = useMemo(() => codeList.join(","), [codeList]);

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

  // 监控池以服务端为权威源（paper/tech_monitor_pool.json）：Python 告警进程读同一份，
  // 避免「页面盯 A、后台盯 B」两套口径（天壕能源等池外个股曾被误报）。
  const persist = (next: string[]) => {
    setCodeList(next);
    try { localStorage.setItem(CODES_STORAGE_KEY, JSON.stringify(next)); } catch { /* 忽略存储失败 */ }
    api.tools.post<{ codes?: string[] }>("/tech-watch/pool", { codes: next })
      .catch(() => { /* 服务端不可用时保留本地状态 */ });
  };

  // 首次挂载：从服务端拉权威池；服务端尚无池文件时用本地/默认池落盘一次
  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const r = await api.tools.get<{ codes?: string[]; source?: string }>("/tech-watch/pool");
        if (dead) return;
        const serverCodes = Array.isArray(r.codes) ? r.codes : [];
        if (r.source === "file") {
          // 服务端已有权威池 → 页面跟随服务端
          if (serverCodes.length > 0) {
            const norm = serverCodes.map((c) => normalizeCode(c)).filter((c): c is string => !!c);
            setCodeList(norm);
            try { localStorage.setItem(CODES_STORAGE_KEY, JSON.stringify(norm)); } catch { /* ignore */ }
          }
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
    setErr("");
  };
  const removeCode = (code: string) => persist(codeList.filter((c) => c !== code));

  // 输入中文/代码时联想股票（复用 expectations/search，命中 code 或 name）
  const suggestTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onInputChange = (val: string) => {
    setInput(val);
    if (suggestTimer.current) clearTimeout(suggestTimer.current);
    const q = val.trim();
    if (!q || /^[\d,，\s]+$/.test(q)) { setSuggestions([]); return; }  // 纯代码输入不联想
    suggestTimer.current = setTimeout(async () => {
      try {
        const r = await api.tools.get<{ results: { code: string; name: string }[] }>(
          `/expectations/search?q=${encodeURIComponent(q)}`,
        );
        setSuggestions((r.results || []).map((s) => ({ code: normalizeCode(s.code) || s.code, name: s.name })));
      } catch { setSuggestions([]); }
    }, 180);
  };
  useEffect(() => () => { if (suggestTimer.current) clearTimeout(suggestTimer.current); }, []);

  const load = useCallback(async () => {
    if (!codes) {  // 列表为空：直接清空，不请求默认股票
      setData({ available: true, items: [] });
      setErr("");
      setNow(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
      return;
    }
    setLoading(true);
    try {
      const r = await api.tools.get<TechPayload>(
        `/vibe/stats/tech-monitor?codes=${encodeURIComponent(codes)}&intraday=m30,m60`,
      );
      if (!r.available) {
        setErr(r.error || "接口返回不可用");
      } else {
        setErr("");
        setData(r);
        setNow(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
      }
    } catch {
      setErr("指标快照加载失败");
    } finally {
      setLoading(false);
    }
  }, [codes]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 15000);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => {
    let dead = false;
    const pull = async () => {
      try {
        const r = await api.tools.get<{ alerts?: TechAlert[] }>("/tech-watch/alerts?limit=20");
        if (!dead) setAlerts(Array.isArray(r.alerts) ? r.alerts.slice(-20).reverse() : []);
      } catch { /* 告警接口失败不影响指标刷新 */ }
    };
    pull();
    const t = setInterval(pull, 20000);
    return () => { dead = true; clearInterval(t); };
  }, []);

  // Entry A 卖出信号：对监控池中的自选持仓实时判定
  useEffect(() => {
    let dead = false;
    const pull = async () => {
      try {
        const r = await api.tools.get<{ available: boolean; items?: EntryAItem[]; as_of?: string }>(
          `/vibe/stats/entry-a-alerts?codes=${encodeURIComponent(codes)}`,
        );
        if (!dead && r.available) {
          setEntryItems(Array.isArray(r.items) ? r.items : []);
          setEntryAsOf((r.as_of || "").slice(11, 19));
        }
      } catch { /* 告警接口失败不影响指标刷新 */ }
    };
    pull();
    const t = setInterval(pull, 15000);
    return () => { dead = true; clearInterval(t); };
  }, [codes]);

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <Activity className="h-6 w-6 text-amber-500" />
          技术指标监控
          <span className="text-sm font-normal text-muted-foreground">
            {now && `${now} · 15 秒刷新`}
          </span>
        </h1>
        <div className="relative flex items-center gap-2">
          <input
            value={input}
            onChange={(e) => onInputChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") addCodes(); if (e.key === "Escape") setSuggestions([]); }}
            placeholder="加股票：输入中文名或代码，可逗号批量"
            className="w-64 rounded-md border bg-transparent px-3 py-1.5 font-mono text-xs outline-none focus:ring-1 focus:ring-ring"
          />
          {suggestions.length > 0 && (
            <div className="absolute left-0 top-full z-20 mt-1 max-h-56 w-72 overflow-y-auto rounded-md border bg-background shadow-lg">
              {suggestions.map((s) => (
                <button
                  key={s.code}
                  onClick={() => addCodes([s.code])}
                  className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs hover:bg-accent"
                >
                  <span>{s.name}</span>
                  <span className="font-mono text-muted-foreground">{s.code}</span>
                </button>
              ))}
            </div>
          )}
          <button
            onClick={() => addCodes()}
            className="flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm hover:bg-accent"
          >
            <Plus className="h-4 w-4" />
            添加
          </button>
          <button
            onClick={load}
            className="flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm hover:bg-accent"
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

      <p className="text-xs text-muted-foreground">
        日线口径 + 现价接一根临时 K 线的盘中动态值，收盘前会变。「分时买入判定」=intraday_judge 六规则（能否开仓）；「分时能否做T」=项目干货库两篇方法论合成（不T红线+分时回踩/高抛信号，均线准入硬闸已移除，判底仓滚动、需有底仓）；「多周期 MACD」复用现成金叉/背离函数；「周线级别判断」由本地日线按周聚合，含本周动态价，看周线 MACD 交叉/零轴/柱动能/背离与 MA10。均为技术状态参考：不含仓位/止损，背离须结构确认。红涨绿跌、偏多红偏空绿。
      </p>

      {err && (
        <div className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-500">{err}</div>
      )}

      {!data && !err && (
        <div className="p-6 text-sm text-muted-foreground">
          <Loader2 className="inline h-4 w-4 animate-spin" /> 加载中…
        </div>
      )}

      {entryItems.length > 0 && (
        <section className="rounded-lg border p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold">Entry A 卖出信号</span>
            <span className="text-[10px] text-muted-foreground">15 秒刷新 · {entryAsOf || "--:--:--"}</span>
          </div>
          <div className="space-y-2">
            {entryItems.map((it) => (
              <div key={it.code} className="rounded border p-2">
                <div className="flex items-baseline justify-between text-xs">
                  <span className="font-medium">
                    {it.name} <span className="font-mono text-[10px] text-muted-foreground">{it.code}</span>
                  </span>
                  <span className={cn("font-mono font-bold", pctCls(it.pnl))}>
                    {it.pnl >= 0 ? "+" : ""}{it.pnl.toFixed(2)}%
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap gap-1">
                  {it.alerts.length === 0 ? (
                    <span className="text-[11px] text-muted-foreground">无信号 · 继续持有</span>
                  ) : it.alerts.map((a, i) => (
                    <span
                      key={i}
                      title={`${a.signal} · ${a.detail}`}
                      className={cn(
                        "rounded px-1.5 py-0.5 text-[10px]",
                        a.level === "confirm"
                          ? "bg-red-500/15 text-red-500"
                          : "bg-amber-500/15 text-amber-500",
                      )}
                    >
                      {a.level === "confirm" ? "!" : "~"} {a.label}
                    </span>
                  ))}
                </div>
                <div className="mt-1 text-[10px] text-muted-foreground">
                  成本 {it.cost_price.toFixed(2)} · 证伪低点 {it.entry_low.toFixed(2)} · 题材 {it.sector || "-"}
                </div>
                {it.adaptive && (
                  <div className="mt-1 rounded bg-muted/30 px-1.5 py-1 text-[10px]">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span title={it.adaptive.strength_why}>
                        昨强 <span className={cn("font-medium",
                          it.adaptive.strength === "strong" ? "text-red-500" :
                          it.adaptive.strength === "weak" ? "text-green-600" : "text-muted-foreground")}>
                          {it.adaptive.strength === "strong" ? "强" : it.adaptive.strength === "weak" ? "弱" : "中"}
                        </span>
                      </span>
                      <span>自适应止损 <span className="font-mono">{fmt(it.adaptive.stop_px, 2)}</span>
                        <span className="text-muted-foreground"> ({it.adaptive.stop_pct}%)</span></span>
                      <span>止盈目标 <span className="font-mono">{fmt(it.adaptive.target_px, 2)}</span></span>
                      {it.adaptive.gap_pct != null && Math.abs(it.adaptive.gap_pct) >= 2 && (
                        <span className={cn(it.adaptive.gap_pct < 0 ? "text-green-600" : "text-red-500")}>
                          开盘{it.adaptive.gap_pct > 0 ? "+" : ""}{it.adaptive.gap_pct.toFixed(1)}%{it.adaptive.gap_note ? `·${it.adaptive.gap_note}` : ""}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-muted-foreground">
                      移动止盈：浮盈+{it.adaptive.trail_start}%启动 / 自高点回撤{it.adaptive.trail_pullback}%清仓 · 尾盘{it.adaptive.time_exit}无条件走
                    </div>
                  </div>
                )}
                {it.alerts.some((a) => a.level === "confirm") && (
                  <div className="mt-1 text-[11px] font-medium text-red-500">硬确认：立即取关</div>
                )}
                {it.events && it.events.length > 0 && (
                  <div className="mt-2 border-t pt-1.5">
                    <div className="mb-1 text-[10px] font-medium text-muted-foreground">分时提醒（当日）</div>
                    <div className="space-y-1">
                      {it.events.map((e, i) => (
                        <div key={i} className="flex items-start justify-between gap-2 text-[10px]">
                          <span className={cn("leading-4",
                            e.level === "止损" ? "text-red-500" : e.level === "止盈" ? "text-amber-500" : "text-foreground/80")}>
                            <span className="font-mono mr-1">{e.time?.slice(11, 19) || e.time}</span>
                            <span className="font-medium">[{e.level}{e.grade ? `·${e.grade}` : ""}]</span> {e.msg}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {alerts.length > 0 && (
        <section className="rounded-lg border p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold">最近告警</span>
            <span className="text-[10px] text-muted-foreground">20 秒刷新 · 共 {alerts.length} 条</span>
          </div>
          <div className="space-y-1">
            {alerts.slice(0, 8).map((a, i) => {
              const isSell = a.side === -1 && String(a.msg || "").includes("【卖出");
              return (
                <div key={a.id || i} className="flex items-start justify-between gap-2 text-[11px]">
                  <span className="flex items-start gap-1.5">
                    <span className={cn("mt-0.5 font-mono font-bold",
                      a.level === "high" ? "text-red-500" : a.level === "low" ? "text-sky-500" : "text-amber-500")}>
                      {a.level === "high" ? "!" : a.level === "low" ? "·" : "~"}
                    </span>
                    {isSell && (
                      <span className="mt-0.5 shrink-0 rounded bg-red-500/15 px-1 text-[9px] font-bold text-red-500">
                        卖出
                      </span>
                    )}
                    <span>{a.msg}</span>
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{a.ts?.slice(11, 19)}</span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        {(data?.items || []).map((it) => (
          <section key={it.code} className="rounded-lg border p-4">
            <div className="mb-3 flex items-baseline justify-between">
              <div className="flex items-baseline gap-2">
                <span className="text-lg font-semibold">{it.name}</span>
                <span className="font-mono text-[11px] text-muted-foreground">{it.code}</span>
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
              <>
                {it.consensus && (
                  <div className="mb-3 rounded-md border p-2.5" title={it.consensus.disclaimer}>
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">六面共识</span>
                      <span className={cn("rounded border px-2 py-0.5 text-xs font-bold",
                        it.consensus.stance === "偏多" ? "text-red-500" :
                        it.consensus.stance === "偏空" ? "text-green-600" : "text-muted-foreground")}>
                        {it.consensus.stance}
                      </span>
                    </div>
                    <div className="mb-1.5 text-[11px] text-muted-foreground">
                      多 {it.consensus.bull} · 空 {it.consensus.bear} · 中 {it.consensus.neutral}（共 {it.consensus.total} 面）— {it.consensus.desc}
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
                  {it.resonance && (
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
                {/* 方向意见 + 信号清单（复用项目现成 signal_* 函数） */}
                {it.signals && (
                  <div className="mb-4 rounded-md border p-3">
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
                    <div className="mt-2 border-t pt-2 text-[10px] leading-snug text-muted-foreground">
                      {it.signals.disclaimer}
                    </div>
                  </div>
                )}

                {/* 周线级别判断（本地日线聚合，含本周动态值） */}
                {it.weekly?.available && (
                  <div className="mb-4 rounded-md border border-amber-500/30 bg-amber-500/5 p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">周线级别判断</span>
                      <span className={cn("rounded border px-2 py-0.5 text-xs font-bold", sideBadge(it.weekly.dir_side ?? 0))}>
                        {it.weekly.direction}
                      </span>
                    </div>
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
                  </div>
                )}

                {/* 分时做T判定（复用 intraday_judge 六规则） */}
                {it.tjudge && (
                  <div className="mb-4 rounded-md border p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">分时买入判定（能否开仓·六规则）</span>
                      <span className={cn("rounded border px-2 py-0.5 text-xs font-bold", sideBadge(verdictSide(it.tjudge.verdict)))}>
                        {it.tjudge.verdict}
                      </span>
                    </div>
                    <div className="mb-2 text-[11px] text-muted-foreground">
                      {it.tjudge.reason}
                      {it.tjudge.vwap != null && (
                        <> · 分时均价 <span className="font-mono">{it.tjudge.vwap.toFixed(2)}</span></>
                      )}
                      {it.tjudge.time && <> · {it.tjudge.time}</>}
                    </div>
                    <div className="grid grid-cols-1 gap-1">
                      {it.tjudge.rules.map((r) => (
                        <div key={r.key} className="flex items-start justify-between gap-2 text-xs">
                          <span className="flex items-center gap-1.5 whitespace-nowrap">
                            <span className={cn("font-mono font-bold", stateCls(r.state))}>{stateIcon(r.state)}</span>
                            <span className="font-mono text-[10px] text-muted-foreground">{r.key.toUpperCase()}</span>
                            <span className="text-foreground/90">{r.name}</span>
                          </span>
                          <span className={cn("text-right text-[11px]", stateCls(r.state))}>{r.detail}</span>
                        </div>
                      ))}
                    </div>
                    <div className="mt-2 border-t pt-2 text-[10px] leading-snug text-muted-foreground">
                      分时六规则现成判定（站上均价线/回踩不破/缩量/底部稳/二波/多周期MACD共振），仅分时状态参考，非买卖指令。
                    </div>
                  </div>
                )}

                {/* 分时卖点信号（analysis/sell_watch.py 承接判据）：与上面的买入判定互为对照 */}
                {(() => {
                  const sigs = sellByCode.get(it.code) || [];
                  if (sigs.length === 0) return null;
                  const hard = sigs.filter((s) => s.level === "high");
                  return (
                    <div className={cn("mb-4 rounded-md border p-3",
                      hard.length > 0 ? "border-red-500/40 bg-red-500/5" : "border-amber-500/30 bg-amber-500/5")}>
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold">分时卖点信号（该不该卖）</span>
                        <span className={cn("rounded border px-2 py-0.5 text-xs font-bold",
                          hard.length > 0 ? "border-red-500/40 bg-red-500/10 text-red-500"
                                          : "border-amber-500/40 bg-amber-500/10 text-amber-500")}>
                          {hard.length > 0 ? "承接失效·可离场" : "盯盘预警"}
                        </span>
                      </div>
                      <div className="space-y-1">
                        {sigs.map((s, i) => (
                          <div key={s.id || i} className="flex items-start justify-between gap-2 text-[11px]">
                            <span className="flex items-start gap-1.5">
                              <span className={cn("mt-0.5 font-mono font-bold",
                                s.level === "high" ? "text-red-500" : "text-amber-500")}>
                                {s.level === "high" ? "!" : "~"}
                              </span>
                              <span className="text-foreground/90">
                                <span className="font-medium">{s.label || s.signal}</span>
                                {s.action ? <span className="text-muted-foreground"> · {s.action}</span> : null}
                              </span>
                            </span>
                            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{s.ts?.slice(11, 19)}</span>
                          </div>
                        ))}
                      </div>
                      <div className="mt-2 border-t pt-2 text-[10px] leading-snug text-muted-foreground">
                        承接判据（均价线破位/全天压均价线/阴跌不止/冲高回落/尾盘走弱/拉升缩量）：
                        硬确认=承接已失效可执行离场；盯盘预警=收复即撤销。仅提醒，不自动下单。
                      </div>
                    </div>
                  );
                })()}

                {/* 分时能否做T：不T红线 + 分时回踩/高抛信号（非买入判定，均线准入硬闸已移除） */}
                {it.t0 && (
                  <div className="mb-4 rounded-md border p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">分时能否做T（底仓滚动）</span>
                      <span className={cn("rounded border px-2 py-0.5 text-xs font-bold", sideBadge(t0Side(it.t0.verdict)))}>
                        {it.t0.verdict}
                      </span>
                    </div>
                    <div className="mb-2 text-[11px] text-muted-foreground">{it.t0.reason}</div>
                    <div className="mb-2 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px] text-muted-foreground">
                      <span>MA5 <span className="text-foreground/80">{fmt(it.t0.ma.MA5, 2)}</span></span>
                      <span>MA10 <span className="text-foreground/80">{fmt(it.t0.ma.MA10, 2)}</span></span>
                      <span>MA20 <span className="text-foreground/80">{fmt(it.t0.ma.MA20, 2)}</span></span>
                      <span>分时乖离 <span className={posCls(it.t0.intraday.bias_vwap > 0 ? "上方" : "下方")}>{it.t0.intraday.bias_vwap > 0 ? "+" : ""}{fmt(it.t0.intraday.bias_vwap, 1)}%</span></span>
                      <span>振幅 <span className="text-foreground/80">{fmt(it.t0.intraday.amplitude, 1)}%</span></span>
                      {it.t0.intraday.vwap != null && <span>VWAP <span className="text-foreground/80">{fmt(it.t0.intraday.vwap, 2)}</span></span>}
                      <span title="分时K线已按当日截断，避免昨日尾盘混入">分时根数 <span className="text-foreground/80">{it.t0.intraday.bars}</span></span>
                    </div>
                    <div className="space-y-0.5">
                      {it.t0.gates.map((g) => (
                        <div key={g.name} className="flex items-start justify-between gap-2 text-[11px]">
                          <span className="flex items-center gap-1.5 whitespace-nowrap">
                            <span className={cn("font-mono font-bold", stateCls(g.state))}>{stateIcon(g.state)}</span>
                            <span className="text-muted-foreground">红线</span>
                            <span className="text-foreground/90">{g.name}</span>
                          </span>
                          <span className={cn("text-right text-[10px]", stateCls(g.state))}>{g.detail}</span>
                        </div>
                      ))}
                      {it.t0.signals.map((s) => (
                        <div key={s.name} className="flex items-start justify-between gap-2 text-[11px]">
                          <span className="flex items-center gap-1.5 whitespace-nowrap">
                            <span className={cn("font-mono font-bold", stateCls(s.state))}>{stateIcon(s.state)}</span>
                            <span className={cn("rounded px-1 text-[9px]", s.kind === "正T" ? "bg-red-500/10 text-red-500" : s.kind === "倒T" ? "bg-green-500/10 text-green-500" : "bg-muted text-muted-foreground")}>{s.kind}</span>
                            <span className="text-foreground/90">{s.name}</span>
                          </span>
                          <span className={cn("text-right text-[10px]", stateCls(s.state))}>{s.detail}</span>
                        </div>
                      ))}
                    </div>
                    <div className="mt-2 border-t pt-2 text-[10px] leading-snug text-muted-foreground">
                      {it.t0.disclaimer}
                    </div>
                  </div>
                )}

                {/* 多周期(1/5/15分)MACD做T判断：复用现成金叉/背离函数 */}
                {it.multi_macd && it.multi_macd.periods.length > 0 && (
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

                {Object.keys(it.intraday_macd || {}).length > 0 && (
                  <>
                    <div className="mb-2 mt-4 text-xs font-medium text-muted-foreground">分钟 MACD</div>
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
                  </>
                )}
              </>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
