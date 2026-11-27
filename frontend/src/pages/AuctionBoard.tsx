import { useEffect, useState, useCallback, Fragment, useRef, type ReactNode } from "react";
import { toast } from "sonner";
import { RefreshCw, Zap, TrendingUp, TrendingDown, BarChart3, Calendar, Plus, Trash2, Sparkles, Camera, Search, Bot, ArrowUpRight, ChevronDown, ExternalLink, Flame } from "lucide-react";
import { api } from "@/lib/api";
import { RunLogPanel } from "@/components/RunLogPanel";
import { useLLMWebAsk } from "@/hooks/useLLMWebAsk";
import { SENTIMENT_PROMPT, LLM_OPTIONS } from "@/lib/auctionAi";

interface DateInfo {
  date: string; count: number; total_vol: number;
}

interface CompareStock {
  code: string; name: string; vol_today: number; vol_prev: number;
  vol_chg: number; vol_pct: number; price_today: number;
  auction_chg_today: number | null;
}

interface ExpectStock {
  code: string; name: string; prev_close: number; status: string; E?: number; stop?: number;
}

interface ExpectAuctionItem {
  code: string; name: string; auction_price: number; auction_change_pct: number;
  today_vol: number; prev_vol: number; vol_ratio: number; expectation: string; suggestion: string;
}

interface GapUpStock {
  code: string; name: string; auction_price: number; prev_close: number;
  chg_pct: number; auction_vol: number; auction_amount_wan: number;
  prev_auction_vol: number; vol_ratio: number | null;
  prev_high: number | null; gap_break_prev_high: boolean;
  top_industry?: string | null; top_industry_chg?: number | null;
}

interface HotStock {
  rank: number; code: string; name: string;
  price: number | null; chg: number | null;
  gap: number | null; verdict: string; action: string;
  zone_name: string; hub: [number, number] | null;
  r: number | null; lianban: boolean;
  score?: Record<string, unknown> | null;
}

interface StrategyColumn {
  key: string; label: string; num?: boolean;
}
interface StrategyStat { label: string; value: string | number; tone?: string; }
interface StrategyData {
  ok: boolean; date: string; strategy: string; title: string; conditions: string;
  stats: StrategyStat[]; columns: StrategyColumn[]; rows: Record<string, any>[];
  error: string; note?: string; extra?: Record<string, any>; judge_counts?: Record<string, number>;
}
const STRATEGY_KEYS = ["firstboard", "sanbanfu", "yijin2", "erjin3"] as const;
type StrategyKey = typeof STRATEGY_KEYS[number];
const STRATEGY_TABS: { key: StrategyKey; label: string }[] = [
  { key: "firstboard", label: "首板公式" },
  { key: "sanbanfu", label: "竞价三板斧" },
  { key: "yijin2", label: "一进二" },
  { key: "erjin3", label: "二进三" },
];

function UmCurve({ points }: { points: any[] }) {
  // 竞价图（仿通达信竞价界面）：
  //   上区=未匹配量，红绿柱一律从轴"向下"垂（红=买单未匹配，绿=卖单未匹配）；
  //   下区=已匹配量，红绿柱一律从轴"向上"长（红=买成交，绿=卖成交）。
  //   红绿只表方向，不决定朝向。柱紧密相连成连续面积。
  if (!points || points.length === 0) return <span className="text-xs text-muted-foreground">无红绿柱数据</span>;
  const W = 640, H = 168;
  const priceTop = 2, priceH = 26;                    // 顶部价格线区
  const umBase = 32, mtBase = 158;                    // 上区轴(向下垂) / 下区轴(向上长)
  const areaH = 55;                                   // 两区共用标尺下的满格像素高度(一致才可比)
  const t0 = 9 * 3600 + 15 * 60, t1 = 9 * 3600 + 25 * 60;
  const secOf = (ts: string) => { const [h, m, s] = ts.split(':').map(Number); return h * 3600 + m * 60 + (s || 0); };
  const xOf = (ts: string) => ((secOf(ts) - t0) / (t1 - t0)) * W;
  const ums = points.map(p => Number(p.unmatched) || 0);
  const matched = points.map(p => Number(p.matched) || 0);
  const prices = points.map(p => Number(p.price) || 0);
  const validPrices = prices.filter(x => x > 0);
  const pMin = Math.min(...validPrices), pMax = Math.max(...validPrices);
  const pRange = pMax - pMin || 1;
  const n = points.length;
  const step = W / n;
  const barW = step + 0.6;
  // matched 是国内竞价快照的"虚拟匹配量"(时点值,非累计——实测有20次下降)，直接用原值画。
  // 两区共用同一标尺：取未匹配峰值与匹配峰值的较大者，满格高度都是 areaH。
  // 九阳尾段：未匹配1951 vs 匹配47852(24.5倍)→下柱远高于上柱，与软件图一致。
  const umMax = Math.max(1, ...ums.map(Math.abs));
  const matchMax = Math.max(1, ...matched);
  const sharedMax = Math.max(umMax, matchMax);
  // 上区未匹配：一律向下；颜色红买绿卖
  const umBars = points.map((_, i) => {
    const um = ums[i];
    const h = (Math.abs(um) / sharedMax) * areaH;
    return <rect key={`u${i}`} x={i * step} y={umBase} width={barW} height={Math.max(0.4, h)}
      fill={um > 0 ? "#dc2626" : um < 0 ? "#16a34a" : "#999"} opacity={0.8} />;
  });
  // 下区已匹配：一律向上，高度=matched时点原值/共用标尺；颜色跟随未匹配方向(红买/绿卖)
  const matchBars = points.map((_, i) => {
    const h = (matched[i] / sharedMax) * areaH;
    const um = ums[i];
    return <rect key={`m${i}`} x={i * step} y={mtBase - h} width={barW} height={Math.max(0.4, h)}
      fill={um > 0 ? "#dc2626" : um < 0 ? "#16a34a" : "#999"} opacity={0.7} />;
  });
  const line = points.map((_, i) => {
    const price = prices[i];
    if (price <= 0) return null;
    const x = i * step + step / 2;
    const y = priceTop + ((pMax - price) / pRange) * priceH;
    return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
  }).filter(Boolean).join(" ");
  const x920 = xOf('09:20:00');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none"
      role="img" aria-label="竞价图：上区未匹配量向下，下区已匹配量向上，红买绿卖">
      <rect x={0} y={0} width={W} height={priceTop + priceH + 2} fill="#fafafa" />
      <line x1={0} x2={W} y1={umBase} y2={umBase} stroke="#666" strokeWidth={0.7} />
      <line x1={0} x2={W} y1={mtBase} y2={mtBase} stroke="#666" strokeWidth={0.7} />
      <line x1={x920} x2={x920} y1={0} y2={mtBase} stroke="#e24b4a" strokeWidth={0.8} strokeDasharray="3 2" />
      {umBars}
      {matchBars}
      <path d={line} fill="none" stroke="#2563eb" strokeWidth={1.1} />
      <text x={x920 + 3} y={priceTop + 8} fontSize={9} fill="#c0392b">9:20 不可撤单</text>
      <text x={2} y={umBase + 9} fontSize={8} fill="#888">未匹配量(一律向下 · 红买单/绿卖单) 峰值{umMax.toLocaleString()}手</text>
      <text x={2} y={mtBase - areaH - 2} fontSize={8} fill="#888">已匹配量(一律向上 · 红买/绿卖) 时点峰值{matchMax.toLocaleString()}手 · 共用标尺满格{sharedMax.toLocaleString()}手</text>
      <text x={2} y={H - 2} fontSize={9} fill="#888">9:15</text>
      <text x={x920 - 10} y={H - 2} fontSize={9} fill="#888">9:20</text>
      <text x={W - 24} y={H - 2} fontSize={9} fill="#888">9:25</text>
    </svg>
  );
}

function volClass(v: number) {
  if (v > 0) return "text-red-600";
  if (v < 0) return "text-green-600";
  return "text-muted-foreground";
}

function auctionChgCell(v: number | null) {
  if (v == null) return <td className="px-3 py-2 text-right text-muted-foreground">-</td>;
  const cls = v >= 0 ? "text-red-600" : "text-green-600";
  return <td className={`px-3 py-2 text-right font-medium ${cls}`}>{v >= 0 ? "+" : ""}{v.toFixed(2)}%</td>;
}

export function AuctionBoard() {
  const { askOne, askMany } = useLLMWebAsk();
  const [dates, setDates] = useState<DateInfo[]>([]);
  const [selectedDate, setSelectedDate] = useState("");
  const [loading, setLoading] = useState(true);
  const [collecting, setCollecting] = useState(false);
  const [snapshotting, setSnapshotting] = useState(false);
  const [tab, setTab] = useState<"limitup" | "compare" | "expectation" | "concept" | "ai" | "gapup" | "hot100" | "firstboard" | "sanbanfu" | "yijin2" | "erjin3">("limitup");
  const [limitUpData, setLimitUpData] = useState<{
    prev_limitup: any[];
    today_limitup: any[];
    both_limitup: any[];
    yizi_leaders: any[];
    non_limitup_surprise: any[];
    date1: string;
    date2: string;
    prev_count: number;
    today_count: number;
    both_count: number;
    non_limitup_surprise_count: number;
  } | null>(null);
  const [limitUpLoading, setLimitUpLoading] = useState(false);
  const [limitUpSubTab, setLimitUpSubTab] = useState<"both" | "yesterday" | "today" | "yizi">("both");
  const [compareData, setCompareData] = useState<{ date1: string; date2: string; gainers: CompareStock[]; losers: CompareStock[]; increase: number; decrease: number; total: number } | null>(null);
  const [expectStocks, setExpectStocks] = useState<ExpectStock[]>([]);
  const [expectItems, setExpectItems] = useState<ExpectAuctionItem[]>([]);
  const [expectLoading, setExpectLoading] = useState(false);
  const [showAddModal, setShowAddModal] = useState(false);
  const [newCode, setNewCode] = useState("");
  const [conceptLoading, setConceptLoading] = useState(false);
  const [sectorData, setSectorData] = useState<any[]>([]);
  const [expandedSector, setExpandedSector] = useState<string | null>(null);
  const [analysisSource, setAnalysisSource] = useState<"ths_industry" | "ths_concept">("ths_industry");
  const [searchKeyword, setSearchKeyword] = useState("");
  const [searchResults, setSearchResults] = useState<any[] | null>(null);
  const [searchMeta, setSearchMeta] = useState<any>(null);
  const [searching, setSearching] = useState(false);
  const [aiReport, setAiReport] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState("");
  const [showLlmMenu, setShowLlmMenu] = useState(false);
  const [pastedAnswer, setPastedAnswer] = useState("");
  const [askTarget, setAskTarget] = useState("");
  const [askLogs, setAskLogs] = useState<string[]>([]);
  const [webAnswers, setWebAnswers] = useState<{ target: string; label: string; answer: string }[]>([]);
  const [sendingAll, setSendingAll] = useState(false);
  const [auctionPreview, setAuctionPreview] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [selectedStage, setSelectedStage] = useState<string>("auto");
  const [useFile, setUseFile] = useState<boolean>(false);
  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const previewReqRef = useRef(0);
  const previewCacheRef = useRef<Record<string, { date: string; text: string }>>({});

  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [askLogs]);

  const handleLlmLogin = async (key: string, label: string) => {
    setShowLlmMenu(false);
    setAskTarget(key);
    toast.info(`正在打开 ${label} 登录窗口，请在浏览器中完成登录后关闭该窗口`);
    try {
      const res = await api.tools.post<any>("/llm-web/login", { target: key });
      if (res.ok) {
        toast.success(`${label} 登录态已保存`);
      } else {
        throw new Error(res.detail || "登录保存失败");
      }
    } catch (e: any) {
      toast.error(`${label} 登录失败: ${e?.message || e}`);
    } finally {
      setAskTarget("");
    }
  };

  const fetchAuctionStage = async (stage?: string): Promise<string> => {
    try {
      const q = stage && stage !== "auto" ? `?stage=${stage}` : "";
      const info = await api.tools.get<any>(`/llm-web/auction-prompt${q}`);
      return info?.stage ?? "";
    } catch {
      return "";
    }
  };

  const fetchAuctionPreview = useCallback(async (stage?: string, force = false) => {
    // 自动/未选：留空，等用户手动选择阶段后再填充（不自动拉取，避免覆盖手动选择）
    if (!stage || stage === "auto") {
      setAuctionPreview("");
      return;
    }
    // 复用缓存时校验日期一致（本地信号/附件都是按日期算的），force 时忽略缓存重新拉
    const cached = previewCacheRef.current[stage];
    if (cached && cached.date === selectedDate && !force) {
      setAuctionPreview(cached.text);
      return;
    }
    setPreviewLoading(true);
    const reqId = ++previewReqRef.current;
    try {
      const dateQ = selectedDate ? `&date=${encodeURIComponent(selectedDate)}` : "";
      const info = await api.tools.get<any>(`/llm-web/auction-prompt?stage=${stage}${dateQ}`);
      // 仅采纳最新一次请求的结果
      if (reqId === previewReqRef.current && info?.prompt) {
        previewCacheRef.current[stage] = { date: selectedDate, text: info.prompt };
        setAuctionPreview(info.prompt);
      }
    } catch {
      /* ignore */
    } finally {
      if (reqId === previewReqRef.current) setPreviewLoading(false);
    }
  }, [selectedDate]);

  // 挂载时静默预取 ①~④（仅暖缓存，不填充/发送），手动点选即可秒出
  useEffect(() => {
    ["0", "1", "2", "3"].forEach((s) => {
      api.tools.get<any>(`/llm-web/auction-prompt?stage=${s}`)
        .then((info) => { if (info?.prompt) previewCacheRef.current[s] = { date: "", text: info.prompt }; })
        .catch(() => {});
    });
  }, []);

  useEffect(() => {
    fetchAuctionPreview(selectedStage);
  }, [selectedStage, fetchAuctionPreview]);

  const handleSendToLlm = async (key: string, label: string, url: string) => {
    setShowLlmMenu(false);
    if (selectedStage === "auto") {
      toast.warning("请先在阶段下拉中选择具体阶段（①~④）后再发送");
      return;
    }
    setAskTarget(key);
    const stage = await fetchAuctionStage(selectedStage);
    setAskLogs([`[${new Date().toLocaleTimeString()}] 提交任务到 ${label}${stage ? `（${stage}）` : ""}...`]);
    fetchAuctionPreview(selectedStage);
    try {
      const r = await askOne(
        {
          target: key,
          use_template: true,
          use_file: useFile,
          timeout_s: 120,
          stage: selectedStage !== "auto" ? Number(selectedStage) : undefined,
          date: selectedDate,
        },
        { pollMs: 1500, onLogs: (_t, logs) => setAskLogs(logs) },
      );
      setPastedAnswer(r.answer);
      toast.success(`${label} 回答已获取（${r.elapsed_s ?? "?"}s）`);
    } catch (e: any) {
      const msg = e?.message || String(e);
      setAskLogs((prev) => [...prev, `[${new Date().toLocaleTimeString()}] ✗ ${msg}`]);
      // 兜底：复制「带本地数据的预览」并打开网页手动粘贴（不再用无数据的旧 SENTIMENT_PROMPT）
      toast.warning(`自动获取失败，已复制含本地数据的 prompt 并打开网页。可在下方日志查看原因`);
      try {
        await navigator.clipboard.writeText(
          auctionPreview || previewCacheRef.current[selectedStage]?.text || SENTIMENT_PROMPT,
        );
      } catch { /* ignore */ }
      window.open(url, "_blank");
    } finally {
      setAskTarget("");
    }
  };
  const handleSendAll = async () => {
    setShowLlmMenu(false);
    if (selectedStage === "auto") {
      toast.warning("请先在阶段下拉中选择具体阶段（①~④）后再一键发送");
      return;
    }
    const targets = LLM_OPTIONS;
    setSendingAll(true);
    setAskTarget("all");
    setWebAnswers([]);
    const stage = await fetchAuctionStage(selectedStage);
    setAskLogs([`[${new Date().toLocaleTimeString()}] 开始一键发送 ${targets.map((t) => t.label).join(" + ")}${stage ? `（${stage}）` : ""}...`]);
    fetchAuctionPreview(selectedStage);
    await askMany(
      targets.map((opt) => ({
        target: opt.key,
        label: opt.label,
        use_template: true,
        use_file: useFile,
        timeout_s: 120,
        stage: selectedStage !== "auto" ? Number(selectedStage) : undefined,
        date: selectedDate,
      })),
      {
        pollMs: 1500,
        onDone: (r) => {
          const label = targets.find((o) => o.key === r.target)?.label ?? r.target;
          if (r.error) {
            setWebAnswers((prev) => [...prev, { target: r.target, label, answer: `✗ ${label} 失败: ${r.error}` }]);
            setAskLogs((prev) => [...prev, `[${new Date().toLocaleTimeString()}] ✗ ${label}: ${r.error}`]);
            toast.warning(`${label} 自动获取失败`);
          } else {
            setWebAnswers((prev) => [...prev, { target: r.target, label, answer: r.answer }]);
            setAskLogs((prev) => [...prev, `[${new Date().toLocaleTimeString()}] ✓ ${label} 完成（${r.answer.length} 字）`]);
            toast.success(`${label} 回答已获取`);
          }
        },
      },
    );
    setAskLogs((prev) => [...prev, `[${new Date().toLocaleTimeString()}] 全部完成`]);
    setSendingAll(false);
    setAskTarget("");
  };

  const [gapUpData, setGapUpData] = useState<{ date: string; stocks: GapUpStock[] } | null>(null);
  const [gapUpLoading, setGapUpLoading] = useState(false);
  const [hotData, setHotData] = useState<HotStock[] | null>(null);
  const [hotLoading, setHotLoading] = useState(false);
  // 四大策略选股
  const [strategyData, setStrategyData] = useState<StrategyData | null>(null);
  const [strategyLoading, setStrategyLoading] = useState(false);
  const [strategyForceRunning, setStrategyForceRunning] = useState(false);
  const [pipelining, setPipelining] = useState(false);
  // 三板斧逐只 LLM 竞价分析
  const [llmAnalysis, setLlmAnalysis] = useState<Record<string, any>>({});
  const [llmLoading, setLlmLoading] = useState(false);
  // 红绿柱完整曲线：code -> 点序列；默认全部展开
  const [umDetail, setUmDetail] = useState<Record<string, any[]>>({});
  const [umCollapsed, setUmCollapsed] = useState<Record<string, boolean>>({});

  const fetchDates = async (selectLatest = false): Promise<string | null> => {
    try {
      const data = await api.tools.get<any>("/auction/dates");
      setDates(data.dates || []);
      const latest = data.dates?.[0]?.date ?? null;
      if (latest && (selectLatest || !selectedDate)) {
        setSelectedDate(latest);
      }
      return latest;
    } catch (e) { /* ignore */ }
    return null;
  };

  const fetchCompare = async () => {
    if (dates.length < 2) return;
    const d1 = selectedDate || dates[0].date;
    const d2 = dates.find(d => d.date !== d1)?.date || dates[1]?.date;
    if (!d2) return;
    setLoading(true);
    try {
      const data = await api.tools.get<any>(`/auction/compare?date1=${encodeURIComponent(d1)}&date2=${encodeURIComponent(d2)}&top=30`);
      setCompareData(data);
    } catch (e) { /* ignore */ }
    finally { setLoading(false); }
  };

  const fetchLimitUp = async () => {
    if (dates.length < 2) return;
    const d1 = selectedDate || dates[0].date;
    const d2 = dates.find(d => d.date !== d1)?.date || dates[1]?.date;
    if (!d2) return;
    setLimitUpLoading(true);
    try {
      const data = await api.tools.get<any>(`/auction/limit-up-compare?date1=${encodeURIComponent(d1)}&date2=${encodeURIComponent(d2)}`);
      setLimitUpData(data);
      if (data.both_limitup?.length > 0) setLimitUpSubTab("both");
    } catch (e) { /* ignore */ }
    finally { setLimitUpLoading(false); }
  };

  const handleSearch = useCallback(async () => {
    const kw = searchKeyword.trim();
    if (!kw || dates.length < 2) return;
    const d1 = selectedDate || dates[0].date;
    const d2 = dates.find(d => d.date !== d1)?.date || dates[1]?.date;
    if (!d2) return;
    setSearching(true);
    try {
      const data = await api.tools.get<any>(`/auction/search?keyword=${encodeURIComponent(kw)}&date1=${encodeURIComponent(d1)}&date2=${encodeURIComponent(d2)}&top=30`);
      setSearchResults(data.results || []);
      setSearchMeta(data);
    } catch (e) { /* ignore */ }
    finally { setSearching(false); }
  }, [searchKeyword, selectedDate, dates]);

  const handleCollect = async () => {
    setCollecting(true);
    try {
      const data = await api.tools.post<any>("/auction/collect");
        if (data.status === "exists") {
          toast.info("已使用今日已有竞价数据");
        } else if (data.status === "no_data") {
          toast.error(data.error || "今日尚无竞价数据（09:30后无法采集）");
        } else if (data.status === "collected") {
          toast.success(`已采集 ${data.count} 只股票竞价数据`);
        }
        await fetchDates(true);
        fetchCompare();
        fetchExpectData();
        fetchConceptAnalysis();
    } catch (e) { /* ignore */ }
    finally { setCollecting(false); }
  };

  const handleSnapshot = async () => {
    setSnapshotting(true);
    try {
      const data = await api.tools.post<any>("/auction/snapshot");
      if (data.ok) {
        toast.success(data.message || "竞价快照定时任务已注册");
      } else {
        toast.error(data.error || "注册失败");
      }
    } catch (e) { toast.error("请求失败"); }
    finally { setSnapshotting(false); }
  };

  const fetchExpectData = async () => {
    setExpectLoading(true);
    try {
      const data = await api.tools.get<any>("/expectations");
      const pos = data.positions || [];
      setExpectStocks(pos);
      if (pos.length > 0) {
        const codes = pos.map((s: ExpectStock) => s.code).join(",");
        const aData = await api.tools.get<any>(`/watchlist-auction?codes=${codes}`);
        const merged: Record<string, any> = { ...(aData.auction || {}) };
        const saved = data.auction_data || {};
        for (const [code, v] of Object.entries(saved)) {
          if (!merged[code]) merged[code] = {};
          merged[code].today_vol = (v as any).today_vol ?? merged[code].today_vol;
          merged[code].prev_vol = (v as any).prev_vol ?? merged[code].prev_vol;
          merged[code].auction_price = (v as any).auction_price ?? merged[code].auction_price;
        }
        const items: ExpectAuctionItem[] = pos.map((s: ExpectStock) => {
          const a = merged[s.code] || {};
          const todayVol = Math.round(a.today_vol || 0);
          const prevVol = Math.round(a.prev_vol || 0);
          const volRatio = prevVol > 0 ? todayVol / prevVol : 0;
          const auctionChg = s.prev_close > 0 && (a.auction_price ?? 0) > 0
            ? ((a.auction_price - s.prev_close) / s.prev_close * 100)
            : 0;
          const exp = calcExpectation(auctionChg, volRatio);
          return {
            code: s.code, name: s.name,
            auction_price: a.auction_price || 0,
            auction_change_pct: auctionChg,
            today_vol: todayVol, prev_vol: prevVol,
            vol_ratio: volRatio,
            expectation: exp.type, suggestion: calcSuggestion(exp.type),
  };

        });
        setExpectItems(items);
      } else {
        setExpectItems([]);
      }
    } catch { /* ignore */ }
    finally { setExpectLoading(false); }
  };

  const fetchConceptAnalysis = async (d?: string, src?: "ths_industry" | "ths_concept") => {
    setConceptLoading(true);
    try {
      const date = d || selectedDate || dates[0]?.date;
      if (!date) { toast.warning("请先选择日期"); return; }
      const s = src || analysisSource;
      // 最强行业 / 最强概念 共用 sector-strength 端点，source 区分口径；basket 对照昨晚备选池标注 备/新机会
      const data = await api.tools.get<any>(
        `/auction/sector-strength?date=${encodeURIComponent(date)}&top_sectors=15&top_stocks=5&source=${s}&basket=1`
      );
      if (data.error) { toast.error(`分析失败: ${data.error}`); return; }
      setSectorData(data.sectors || []);
      if (!data.sectors?.length) toast.info("该日期无数据");
    } catch (e: any) { toast.error(`请求失败: ${e.message || e}`); }
    finally { setConceptLoading(false); }
  };

  const fetchAiAnalysis = async () => {
    const d = selectedDate || dates[0]?.date;
    if (!d) { toast.warning("请先选择日期"); return; }
    setAiLoading(true);
    setAiReport("");
    setAiError("");
    try {
      const res = await api.tools.post<any>("/auction/ai-analysis", {
        date: d,
        concept_source: analysisSource === "ths_industry" ? "industry" : "concept",
        web_answers: webAnswers
          .filter((w) => w.answer && w.answer.trim())
          .map((w) => ({ target: w.target, label: w.label, answer: w.answer })),
      });
      if (res.error) {
        setAiError(res.error);
      } else {
        setAiReport(res.report || "");
      }
    } catch (e: any) {
      setAiError(e.message || String(e));
    } finally {
      setAiLoading(false);
    }
  };

  const fetchGapUp = async () => {
    if (!selectedDate) return;
    setGapUpLoading(true);
    try {
      const data = await api.tools.get<any>(`/auction/gap-up?date=${encodeURIComponent(selectedDate)}&min_chg=3&max_chg=9&min_vol_ratio=1&limit=100`);
      setGapUpData(data);
    } catch (e) { /* ignore */ }
    finally { setGapUpLoading(false); }
  };

  const fetchHot100 = async () => {
    setHotLoading(true);
    try {
      const data = await api.tools.get<any>("/auction/hot100?top=100");
      setHotData(data.ok === false ? [] : (data.items || []));
    } catch (e) { setHotData([]); }
    finally { setHotLoading(false); }
  };

  const fetchStrategy = async (key: StrategyKey, force = false) => {
    // 仅在主动「重新计算」(force=true) 时清空数据并展示 loading；
    // 进页面/切日期(force=false) 只读缓存，保留旧数据，
    // 避免每次进入都闪出「正在运行策略脚本」的误导提示。
    if (force) { setStrategyData(null); setStrategyForceRunning(true); }
    else setStrategyForceRunning(false);
    setStrategyLoading(true);
    try {
      const dArg0 = selectedDate || dates[0]?.date || "";

      // 三板斧：仅点「重新计算」(force=true) 时才检查并补采选池快照——
      // 若当日尚无逐笔判定缓存（9:15-25 快照未采集），先跑全链路：
      // 筛出选池 → 采集选池个股快照 → 逐笔判定，让表格带上每只票的具体判断描述。
      // 进入页面/切换日期(force=false) 只读已有缓存，不触发耗时采集。
      if (force && key === "sanbanfu") {
        let hasJudge = false;
        try {
          const jd = await api.tools.get<any>(
            `/auction/tick-judge?date=${encodeURIComponent(dArg0)}`);
          hasJudge = !!(jd?.ok !== false && jd?.rows?.length);
        } catch { hasJudge = false; }
        if (!hasJudge) {
          // 无判定缓存 → 先采集选池快照（幂等，已有则跳过）
          try {
            const pipe = await api.tools.post<any>("/auction/pipeline", dArg0 ? { date: dArg0 } : {});
            if (pipe?.ok === false || pipe?.error) {
              toast.warning(`选池快照采集未完成：${pipe?.error || pipe?.detail || "未知原因"}，判定描述可能缺失`);
            }
          } catch { toast.warning("选池快照采集失败，判定描述可能缺失"); }
        }
      }

      const q = selectedDate ? `?date=${encodeURIComponent(selectedDate)}` : "";
      const forceQ = force ? `${q ? "&" : "?"}force=1` : "";
      const data = await api.tools.get<StrategyData>(`/auction/strategy/${key}${q}${forceQ}`);
      setStrategyData(data);
      // 三板斧：并发拉取每只票的红绿柱完整曲线（默认展开面板）
      if (key === "sanbanfu" && data?.ok && data.rows?.length) {
        const dArg = data.date || selectedDate;
        const results = await Promise.all(data.rows.map(async (r: any) => {
          try {
            const det = await api.tools.get<any>(
              `/auction/tick-judge/detail?date=${encodeURIComponent(dArg)}&code=${encodeURIComponent(r.code)}`);
            return [r.code, det?.points || []] as [string, any[]];
          } catch { return [r.code, []] as [string, any[]]; }
        }));
        setUmDetail(Object.fromEntries(results));
        setUmCollapsed({}); // 默认全部展开
        // 只读 LLM 分析缓存，不触发生成（生成需点按钮）
        if (dArg) fetchLlmAnalysis(dArg);
      }
    } catch (e: any) {
      setStrategyData({ ok: false, date: selectedDate, strategy: key, title: "", conditions: "",
        stats: [], columns: [], rows: [], error: e?.message || String(e) });
    }
    finally { setStrategyLoading(false); }
  };

  // 读取三板斧逐只 LLM 竞价分析缓存（进页面只读，不触发生成）
  const fetchLlmAnalysis = async (d: string) => {
    if (!d) return;
    try {
      const data = await api.tools.get<any>(`/auction/tick-judge/llm?date=${encodeURIComponent(d)}`);
      if (data?.ok !== false) {
        setLlmAnalysis(Object.fromEntries((data.rows || []).map((r: any) => [r.code, r])));
      } else {
        setLlmAnalysis({});
      }
    } catch { setLlmAnalysis({}); }
  };

  // 点按钮才跑 LLM 逐只分析（30-60秒），完成后刷新缓存
  const runLlmAnalysis = async () => {
    setLlmLoading(true);
    try {
      const data = await api.tools.post<any>(
        `/auction/tick-judge/llm/run?date=${encodeURIComponent(selectedDate || "")}`);
      if (data?.ok === false) {
        toast.error(data.error || "LLM 分析失败");
      } else {
        toast.success(`LLM 分析完成 ${data.rows?.length || 0} 只`);
        setLlmAnalysis(Object.fromEntries((data.rows || []).map((r: any) => [r.code, r])));
      }
    } catch (e: any) { toast.error(`LLM 分析请求失败: ${e.message || e}`); }
    finally { setLlmLoading(false); }
  };

  const renderStrategyTable = (rows: any[], groupLabel: string, isElim: boolean) => {
    const cols = strategyData?.columns || [];
    return (
<div className={'border rounded-lg bg-card overflow-hidden ' + (isElim ? 'opacity-70' : '')}>
        <div className="border rounded-lg bg-card overflow-hidden">
          <div className="px-4 py-3 border-b bg-muted/30 text-sm font-medium">
            {groupLabel}（{rows.length} 只）
            <span className="ml-2 text-xs font-normal text-muted-foreground">涨为红 / 跌为绿</span>
          </div>
          {rows.length === 0 ? (
            <div className="p-10 text-center text-muted-foreground text-sm">当日无符合该策略条件的候选股</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 text-xs">
                  <tr>
                    {cols.map(col => (
                      <th key={col.key} className={`px-3 py-2 font-medium ${col.num ? "text-right" : "text-left"}`}>{col.label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, i) => (
                    <Fragment key={`${row.code}-${i}`}>
                    <tr onClick={() => setUmCollapsed(p => ({ ...p, [row.code]: !p[row.code] }))}
                      className="border-t hover:bg-muted/30 transition-colors cursor-pointer">
                      {cols.map(col => {
                        const v = row[col.key];
                        const isNum = col.num;
                        const isPct = col.label.includes("%");
                        // 涨跌着色：涨幅类字段按正负着色
                        const colorize = isNum && (col.key === "g" || col.key === "gain" || col.key === "ychg" || col.key === "close_gain");
                        const numCls = colorize && typeof v === "number"
                          ? (v >= 0 ? "text-red-600" : "text-green-600") : "";
                        let cell: ReactNode;
                        if (col.key === "code") cell = <span className="font-mono">{v ?? "-"}</span>;
                        else if (col.key === "name") cell = <span className="font-medium">{v ?? "-"}</span>;
                        else if (col.key === "verdict") {
                          const cls = v === "排除" ? "bg-red-50 text-red-600"
                            : v === "瑕疵" ? "bg-amber-50 text-amber-700"
                            : v === "干净" ? "bg-green-50 text-green-700" : "bg-muted text-muted-foreground";
                          cell = <span title={row.judge_signals || ""} className={`text-xs px-1.5 py-0.5 rounded ${cls}`}>{v || "-"}</span>;
                        }
                        else if (col.key === "space_verdict") {
                          const scls = v === "红" ? "bg-red-50 text-red-600"
                            : v === "黄" ? "bg-amber-50 text-amber-700"
                            : v === "绿" ? "bg-green-50 text-green-700" : "bg-muted text-muted-foreground";
                          const tip = `${row.space_zs || ""}｜最近阻力${row.space_binding ?? "-"}%｜获利盘${row.space_profit ?? "-"}%｜${row.space_flags || "无压力标记"}`;
                          cell = <span title={tip} className={`text-xs px-1.5 py-0.5 rounded ${scls}`}>{v || "-"}</span>;
                        }
                        else if (col.key === "um_bars") {
                          const segs = [row.um_pre, row.um_post, row.um_tail];
                          const has = segs.some(x => typeof x === "number");
                          const barH = (x: number) => Math.min(18, x === 0 ? 1 : 3 + Math.log10(Math.abs(x) + 1) * 3.4);
                          cell = !has ? <span className="text-muted-foreground/50">-</span> : (
                            <span className="inline-flex items-end gap-0.5 align-middle" title={`前 ${row.um_pre ?? "-"} / 后 ${row.um_post ?? "-"} / 尾 ${row.um_tail ?? "-"} 手（红=买盘排队 绿=卖压）`}>
                              {segs.map((x, k) => (
                                <span key={k} style={{ width: 7, height: typeof x === "number" ? barH(x) : 1,
                                  background: typeof x !== "number" ? "#ccc" : x > 0 ? "#dc2626" : x < 0 ? "#16a34a" : "#999",
                                  borderRadius: 1 }} />
                              ))}
                            </span>
                          );
                        }
                        else if (col.key === "judge_signals") {
                          const sigs = String(v || "").split("、").filter(Boolean);
                          cell = sigs.length ? (
                            <span className="inline-block text-xs text-muted-foreground whitespace-normal max-w-[280px] align-top">
                              {sigs.map((s, si) => (
                                <span key={si} className="block leading-snug">· {s}</span>
                              ))}
                            </span>
                          ) : <span className="text-muted-foreground">-</span>;
                        }
                        else if (col.key === "main_hit" || col.key === "flags") {
                          const arr = Array.isArray(v) ? v : [];
                          cell = <span className="text-xs text-muted-foreground">{arr.length ? arr.join("、") : "-"}</span>;
                        } else if (col.key === "near_limit") {
                          cell = v ? <span className="text-xs px-1.5 py-0.5 rounded bg-orange-50 text-orange-600">近一字</span> : <span className="text-muted-foreground/50">-</span>;
                        } else if (isNum) {
                          cell = <span>{typeof v === "number" ? (isPct ? `${v >= 0 ? "+" : ""}${v.toFixed(2)}%` : v.toFixed(2)) : "-"}</span>;
                        } else {
                          cell = <span className="text-xs">{v ?? "-"}</span>;
                        }
                        return (
                          <td key={col.key} className={`px-3 py-2 ${isNum ? "text-right font-medium" : "text-left"} ${numCls}`}>
                            {cell}
                          </td>
                        );
                      })}
                    </tr>
                    {tab === "sanbanfu" && !umCollapsed[row.code] && (
                      <tr className="border-t bg-muted/20">
                        <td colSpan={cols.length} className="px-4 py-2">
                          <div className="flex gap-4 items-stretch">
                            {/* 左：缩小的竞价过程图 */}
                            <div className="shrink-0" style={{ width: 400 }}>
                              <div className="text-xs font-medium mb-1">{row.name} · 9:15-9:25 过程图</div>
                              <UmCurve points={umDetail[row.code] || []} />
                            </div>
                            {/* 右：按博主逻辑的详细文字解析 */}
                            <div className="flex-1 min-w-0 text-xs leading-relaxed">
                              <div className="mb-1.5 flex items-center gap-2 flex-wrap">
                                <span className="font-medium">判定：</span>
                                <span className={row.verdict === "排除" ? "text-red-600 font-medium"
                                  : row.verdict === "瑕疵" ? "text-amber-700 font-medium"
                                  : row.verdict === "干净" ? "text-green-700 font-medium" : ""}>
                                  {row.verdict || "-"}
                                </span>
                                {row.weak_to_strong && (
                                  <span title={row.w2s_reason || ""}
                                    className="text-blue-700 bg-blue-50 border border-blue-200 rounded px-1.5 py-0.5 font-medium text-[11px]">
                                    弱转强
                                  </span>
                                )}
                                {llmAnalysis[row.code] && (
                                  <span className="text-violet-700 font-medium">
                                    · LLM {llmAnalysis[row.code].llm_judge || "-"}
                                    {llmAnalysis[row.code].one_line ? `：${llmAnalysis[row.code].one_line}` : ""}
                                  </span>
                                )}
                                {typeof row.real_open_pct === "number" && (
                                  <span className="text-muted-foreground">真实开盘 {row.real_open_pct >= 0 ? "+" : ""}{row.real_open_pct.toFixed(2)}%</span>
                                )}
                              </div>
                              {llmAnalysis[row.code] ? (
                                <div className="space-y-1.5">
                                  <p className="text-violet-800 whitespace-normal leading-relaxed">
                                    {llmAnalysis[row.code].analysis || "-"}
                                  </p>
                                  {llmAnalysis[row.code].action && (
                                    <p className="text-xs">
                                      <span className="font-medium">LLM 操作建议：</span>{llmAnalysis[row.code].action}
                                    </p>
                                  )}
                                </div>
                              ) : (
                              <div className="space-y-1">
                                {(row.narration ? String(row.narration).split("\n").filter(Boolean) : []).map((seg: string, k: number) => {
                                  const m = seg.match(/^【([^】]+)】(.*)$/);
                                  const head = m ? m[1] : "";
                                  const body = m ? m[2] : seg;
                                  const headCls = head.includes("结论") ? (row.verdict === "排除" ? "text-red-600" : row.verdict === "瑕疵" ? "text-amber-700" : "text-green-700")
                                    : head.includes("分水岭") ? "text-blue-700" : "text-foreground";
                                  return (
                                    <p key={k} className="text-muted-foreground">
                                      {head && <span className={`font-medium ${headCls}`}>【{head}】</span>}
                                      {body}
                                    </p>
                                  );
                                })}
                              </div>
                              )}
                              {row.space_verdict && (
                                <div className="mt-2 pt-1.5 border-t text-xs">
                                  <span className="font-medium">日K空间/压力：</span>
                                  <span className={row.space_verdict === "红" ? "text-red-600 font-medium"
                                    : row.space_verdict === "黄" ? "text-amber-700 font-medium"
                                    : "text-green-700 font-medium"}>{row.space_verdict}</span>
                                  <span className="text-muted-foreground ml-2">
                                    {row.space_zs || "-"}｜最近阻力 {row.space_binding ?? "-"}%｜获利盘 {row.space_profit ?? "-"}%
                                    {row.space_flags ? `｜${row.space_flags}` : "｜上方无明显压力"}
                                  </span>
                                </div>
                              )}
                              <div className="text-[11px] text-muted-foreground border-t pt-1.5 mt-2">
                                图例：上区未匹配量(红绿一律向下,红买单/绿卖单) · 下区已匹配量(红绿一律向上,红买/绿卖) · 蓝线=虚拟价 · 红虚线=9:20分水岭
                              </div>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
</div>
    );
  };  const handlePipeline = async () => {
    setPipelining(true);
    try {
      const d = selectedDate || dates[0]?.date;
      const res = await api.tools.post<any>("/auction/pipeline", d ? { date: d } : {});
      if (res.error || res.ok === false) {
        toast.error(res.detail || res.error || "全链路执行失败");
        return;
      }
      const skipped: string[] = res.skipped || [];
      if (skipped.length) {
        const label: Record<string, string> = {
          too_early: "早于09:26，竞价段未完整",
          no_auction_after_930: "竞价快照缺失且已过09:30",
          empty_codes: "候选池为空",
        };
        toast.warning(`全链路部分跳过：${skipped.map(s => label[s] || s).join("、")}`);
      } else {
        toast.success(`全链路完成：竞价 ${res.auction_rows} / 三板斧 ${res.sanbanfu_n} / 逐笔 ${res.tick_n} / 红绿柱 ${res.unmatched_n ?? 0}`);
      }
      // 刷新日期（可能出现今日），再跳到三板斧页签展示候选池；tab 变化会由 useEffect 自动重拉
      const latest = await fetchDates(true);
      if (latest && latest !== selectedDate && latest !== d) {
        setSelectedDate(latest);
      }
      setTab("sanbanfu");
      // 若日期与页签都未变，useEffect 不会触发，手动补一次拉取
      if (tab === "sanbanfu" && (!latest || latest === d)) fetchStrategy("sanbanfu");
    } catch (e: any) {
      toast.error(`请求失败: ${e.message || e}`);
    } finally {
      setPipelining(false);
    }
  };

  const handleAddStock = async () => {
    if (!newCode.trim()) return;
    try {
      await api.tools.post<any>("/expectations/add", { code: newCode.trim() });
      setNewCode("");
      setShowAddModal(false);
      fetchExpectData();
    } catch { /* ignore */ }
  };

  const handleRemoveStock = async (code: string) => {
    try {
      await api.tools.post<any>("/expectations/remove", { code });
      fetchExpectData();
    } catch { /* ignore */ }
  };

  const calcExpectation = (changePct: number, volRatio: number) => {
    if (changePct > 3 && volRatio >= 1.5) return { type: "超预期", color: "text-red-600" };
    if (changePct >= -1 && changePct <= 1 && volRatio >= 0.8 && volRatio <= 1.2) return { type: "符合预期", color: "text-green-600" };
    if (changePct < -1 || volRatio < 0.7) return { type: "不及预期", color: "text-yellow-600" };
    return { type: "正常", color: "text-muted-foreground" };
  };

  const calcSuggestion = (expectation: string) => {
    switch (expectation) {
      case "超预期": return "加仓/持有";
      case "符合预期": return "观察3-5分钟";
      case "不及预期": return "反抽减亏";
      default: return "观望";
    }
  };

  const SectorStrengthView = ({
    source, sectors, loading, expanded, setExpanded,
  }: {
    source: "ths_industry" | "ths_concept";
    sectors: any[];
    loading: boolean;
    expanded: string | null;
    setExpanded: (s: string | null) => void;
  }) => {
    const groupLabel = source === "ths_concept" ? "概念" : "行业";
    const groupFull = source === "ths_concept" ? "概念（同花顺概念）" : "行业（同花顺行业）";
    if (loading) return <div className="p-8 text-center text-muted-foreground">加载中...</div>;
    if (!sectors || sectors.length === 0)
      return <div className="p-8 text-center text-muted-foreground">暂无数据（该日期无竞价或映射缺失）</div>;
    return (
      <div className="space-y-4">
        <div className="border rounded-lg bg-card p-3 text-xs text-muted-foreground leading-relaxed">
          按同花顺{groupLabel}分组。{groupLabel}强度分 = 均价涨幅45% + 上涨占比25% + 涨停开盘占比20% + 竞价金额10%（各分量在分组间归一加权）。
          个股取该{groupLabel}最强前 5（排除 ST，含涨停开盘——只看强度不限是否可交易），按 竞价涨幅 &gt; 量比 &gt; 金额 排序。点击{groupLabel}行展开查看。
          <br />
          标记对照昨晚备选池：<span className="text-blue-500 font-semibold">备</span>=池内覆盖板块；<span className="text-amber-500 font-semibold">新机会</span>=无覆盖且竞价强（涨停开盘≥3家，或红盘率≥70%且均涨≥2%且放量）。
        </div>
        <div className="border rounded-lg bg-card overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left font-medium">排名</th>
                <th className="px-3 py-2 text-left font-medium">{groupFull}</th>
                <th className="px-3 py-2 text-right font-medium">强度分</th>
                <th className="px-3 py-2 text-right font-medium">均涨幅</th>
                <th className="px-3 py-2 text-right font-medium">上涨家数</th>
                <th className="px-3 py-2 text-right font-medium">上涨占比</th>
                <th className="px-3 py-2 text-right font-medium">涨停开盘</th>
                <th className="px-3 py-2 text-right font-medium">竞价金额(万)</th>
                <th className="px-3 py-2 text-right font-medium">量比</th>
                <th className="px-3 py-2 text-center font-medium">标记</th>
              </tr>
            </thead>
            <tbody>
              {sectors.map((s, i) => {
                const isOpen = expanded === s.industry;
                return (
                  <Fragment key={s.industry}>
                    <tr
                      className={`border-t hover:bg-muted/30 cursor-pointer transition-colors ${
                        s.mark === "新机会" ? "bg-amber-50 dark:bg-amber-950/30" : ""
                      }`}
                      onClick={() => setExpanded(isOpen ? null : s.industry)}
                    >
                      <td className="px-3 py-2 text-muted-foreground">{i + 1}</td>
                      <td className="px-3 py-2 font-medium">{s.industry}</td>
                      <td className="px-3 py-2 text-right font-bold text-primary">{s.score.toFixed(1)}</td>
                      <td className={`px-3 py-2 text-right font-medium ${s.avg_chg >= 0 ? "text-red-600" : "text-green-600"}`}>
                        {s.avg_chg >= 0 ? "+" : ""}{s.avg_chg.toFixed(2)}%
                      </td>
                      <td className="px-3 py-2 text-right">{s.rising_n}/{s.n}</td>
                      <td className="px-3 py-2 text-right">{(s.rising_ratio * 100).toFixed(0)}%</td>
                      <td className="px-3 py-2 text-right font-medium text-amber-600">{s.limit_up_open_n}</td>
                      <td className="px-3 py-2 text-right">{s.total_amount_wan.toLocaleString()}</td>
                      <td className="px-3 py-2 text-right">{s.avg_vol_ratio.toFixed(2)}</td>
                      <td className="px-3 py-2 text-center">
                        {s.mark === "新机会" && (
                          <span className="inline-block px-1.5 py-0.5 rounded text-[11px] font-bold bg-amber-500 text-white">新机会</span>
                        )}
                        {s.mark === "备" && (
                          <span className="inline-block px-1.5 py-0.5 rounded text-[11px] font-medium bg-blue-500/80 text-white">备</span>
                        )}
                        {!s.mark && <span className="text-muted-foreground/40 text-[11px]">—</span>}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="bg-muted/20">
                        <td colSpan={10} className="px-6 py-3">
                          <div className="text-xs text-muted-foreground mb-2">该{groupLabel}最强个股（Top {s.top_stocks.length}）</div>
                          <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                              <thead className="text-xs text-muted-foreground">
                                <tr>
                                  <th className="px-2 py-1 text-left font-medium">代码</th>
                                  <th className="px-2 py-1 text-left font-medium">名称</th>
                                  <th className="px-2 py-1 text-right font-medium">竞价涨幅</th>
                                  <th className="px-2 py-1 text-right font-medium">量比</th>
                                  <th className="px-2 py-1 text-right font-medium">竞价金额(万)</th>
                                  <th className="px-2 py-1 text-left font-medium">板块/属性</th>
                                </tr>
                              </thead>
                              <tbody>
                                {s.top_stocks.map((st: any) => (
                                  <tr key={st.code} className="border-t border-muted/40">
                                    <td className="px-2 py-1 font-mono">{st.code}</td>
                                    <td className="px-2 py-1">
                                      <span className="flex items-center gap-1.5">
                                        {st.name}
                                        {st.limit_up_open && (
                                          <span className="px-1 py-0.5 text-[10px] font-semibold rounded bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300">
                                            涨停
                                          </span>
                                        )}
                                      </span>
                                    </td>
                                    <td className={`px-2 py-1 text-right font-medium ${st.chg >= 0 ? "text-red-600" : "text-green-600"}`}>
                                      {st.chg >= 0 ? "+" : ""}{st.chg.toFixed(2)}%
                                    </td>
                                    <td className="px-2 py-1 text-right">{st.vol_ratio != null ? st.vol_ratio.toFixed(2) : "—"}</td>
                                    <td className="px-2 py-1 text-right">{st.amount_wan.toLocaleString()}</td>
                                    <td className="px-2 py-1 text-xs text-muted-foreground">{st.board || ""}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  useEffect(() => { fetchDates(); }, []);

  useEffect(() => {
    if (selectedDate) {
      if (tab === "compare") fetchCompare();
      else if (tab === "expectation") fetchExpectData();
      else if (tab === "concept") fetchConceptAnalysis(selectedDate);
      else if (tab === "limitup") fetchLimitUp();
      else if (tab === "gapup") fetchGapUp();
      else if (tab === "hot100") fetchHot100();
      else if (STRATEGY_KEYS.includes(tab as StrategyKey)) fetchStrategy(tab as StrategyKey);
    }
  }, [selectedDate, tab, analysisSource]);

  const renderLimitUpRow = (s: any) => (
    <tr key={s.code} className="border-t hover:bg-muted/30 transition-colors">
      <td className="px-3 py-2 font-mono">{s.code}</td>
      <td className="px-3 py-2">{s.name}</td>
      <td className="px-3 py-2 max-w-[240px]">
        {s.concepts && s.concepts.length > 0 ? (
          <span className="flex flex-wrap gap-1">
            {s.concepts.slice(0, 4).map((c: string) => (
              <span key={c} className="text-xs px-1.5 py-0.5 rounded bg-muted/60 text-muted-foreground whitespace-nowrap">{c}</span>
            ))}
            {s.concepts.length > 4 && (
              <span className="text-xs text-muted-foreground">+{s.concepts.length - 4}</span>
            )}
          </span>
        ) : (
          <span className="text-muted-foreground text-xs">—</span>
        )}
      </td>
      <td className="px-3 py-2 text-right font-medium">{s.vol_today.toLocaleString()}</td>
      {limitUpSubTab === "yesterday" ? (
        <td className={`px-3 py-2 text-right font-medium ${(s.realtime_chg_pct ?? 0) >= 0 ? "text-red-600" : "text-green-600"}`}>
          {s.realtime_chg_pct != null ? `${s.realtime_chg_pct >= 0 ? "+" : ""}${s.realtime_chg_pct.toFixed(2)}%` : "-"}
        </td>
      ) : (
        <td className={`px-3 py-2 text-right font-medium ${s.vol_chg > 0 ? "text-red-600" : s.vol_chg < 0 ? "text-green-600" : ""}`}>
          {s.vol_chg > 0 ? "+" : ""}{s.vol_chg.toLocaleString()}
        </td>
      )}
      <td className={`px-3 py-2 text-right font-medium ${s.vol_pct >= 999 ? "" : s.vol_pct >= 100 ? "text-red-600" : "text-green-600"}`}>
        {s.vol_pct >= 999 ? "新" : `${s.vol_pct.toFixed(0)}%`}
      </td>
      <td className="px-3 py-2 text-right">{s.amt_today > 0 ? s.amt_today.toLocaleString() : "-"}</td>
      <td className={`px-3 py-2 text-right font-medium ${(s.auction_chg_today ?? 0) >= 0 ? "text-red-600" : "text-green-600"}`}>
        {s.auction_chg_today != null ? `${s.auction_chg_today >= 0 ? "+" : ""}${s.auction_chg_today.toFixed(2)}%` : "-"}
      </td>
      {(() => {
        const biz = s.auction_expectation || null;
        if (!biz) {
          return (
            <>
              <td colSpan={5} className="px-3 py-2 text-center text-muted-foreground">—</td>
            </>
          );
        }
        const combo = biz.combo || {};
        const colorMap: Record<string, string> = {
          red: "bg-red-600/15 text-red-600 border-red-600/30",
          orange: "bg-orange-600/15 text-orange-600 border-orange-600/30",
          blue: "bg-blue-600/15 text-blue-600 border-blue-600/30",
          gray: "bg-muted text-muted-foreground border-muted",
          purple: "bg-purple-600/15 text-purple-600 border-purple-600/30",
          black: "bg-zinc-900 text-zinc-100 border-zinc-700",
        };
        const badgeCls = colorMap[combo.color] || colorMap.gray;
        const pjColor = biz.price_level === "超预期" ? "text-red-600"
          : biz.price_level === "不及预期" ? "text-green-600"
          : "text-muted-foreground/70";
        return (
          <>
            <td className="px-3 py-2 text-center font-mono">{biz.consec_boards > 0 ? biz.consec_boards : "-"}</td>
            <td className="px-3 py-2 text-center">
              <span className="text-xs text-muted-foreground">{biz.band || "-"}</span>
              <span className="block text-[10px] text-muted-foreground/70">{biz.first_seal ? `${biz.first_seal.slice(0, 2)}:${biz.first_seal.slice(2, 4)}` : ""}</span>
            </td>
            <td className="px-3 py-2 text-right font-medium">
              {biz.vol_pct_auction != null ? (
                <span className={(biz.vol_level === "达标" || biz.vol_level === "强") ? "text-red-600" 
                  : (biz.vol_level === "天量" ? "text-orange-600" : "text-muted-foreground")}>
                  {biz.vol_pct_auction.toFixed(1)}%
                  {biz.prev_yizi && <span className="block text-[9px] text-muted-foreground/70 font-normal">占5日均量</span>}
                </span>
              ) : "-"}
            </td>
            <td className="px-3 py-2 text-center">
              {combo.combo ? (
                <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-xs font-medium ${badgeCls}`}>
                  {combo.combo} {combo.label}
                </span>
              ) : <span className="text-muted-foreground text-xs">—</span>}
              <span className={`block text-[10px] ${pjColor}`}>
                {biz.price_level}
                {biz.surprise != null ? ` ${biz.surprise > 0 ? "+" : ""}${biz.surprise.toFixed(1)}` : ""}
              </span>
            </td>
            <td className="px-3 py-2 text-left text-xs text-muted-foreground min-w-[280px] max-w-[420px] whitespace-normal">
              {combo.action ? (
                <div className="space-y-1">
                  <div className="font-semibold text-foreground text-[11px]">{combo.action}</div>
                  <div className="leading-relaxed">{combo.detail || "-"}</div>
                </div>
              ) : "-"}
            </td>
          </>
        );
      })()}
    </tr>
  );

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">集合竞价看板</h1>
          <p className="text-sm text-muted-foreground mt-1">每日竞价量能监控与对比分析</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={handlePipeline}
            disabled={pipelining}
            title="采集竞价 → 三板斧海选 → 候选池逐笔（替代原定时自动化，手动点击触发）"
            className="flex items-center gap-2 px-3 py-1.5 text-sm bg-blue-600 text-white rounded-md hover:opacity-90 transition-colors disabled:opacity-50"
          >
            <Sparkles className={`h-4 w-4 ${pipelining ? "animate-spin" : ""}`} />
            {pipelining ? "全链路执行中..." : "一键全链路"}
          </button>
          <button
            onClick={handleCollect}
            disabled={collecting}
            className="flex items-center gap-2 px-3 py-1.5 text-sm bg-purple-600 text-white rounded-md hover:opacity-90 transition-colors disabled:opacity-50"
          >
            <Zap className={`h-4 w-4 ${collecting ? "animate-spin" : ""}`} />
            {collecting ? "采集中..." : "采集竞价"}
          </button>
          <button
            onClick={handleSnapshot}
            disabled={snapshotting}
            className="flex items-center gap-2 px-3 py-1.5 text-sm bg-orange-600 text-white rounded-md hover:opacity-90 transition-colors disabled:opacity-50"
          >
            <Camera className={`h-4 w-4 ${snapshotting ? "animate-spin" : ""}`} />
            {snapshotting ? "采集中..." : "采集快照"}
          </button>
          <button
            onClick={async () => {
              const prev = selectedDate;
              const latest = await fetchDates(true);
              // 日期切到最新（如竞价采集后出现今日）→ useEffect [selectedDate, tab] 自动重拉
              if (latest && latest !== prev) return;
              if (!selectedDate) return;
              if (tab === "compare") fetchCompare();
              else if (tab === "expectation") fetchExpectData();
              else if (tab === "concept") fetchConceptAnalysis(selectedDate);
              else if (tab === "limitup") fetchLimitUp();
              else if (tab === "gapup") fetchGapUp();
              else if (tab === "hot100") fetchHot100();
              else if (STRATEGY_KEYS.includes(tab as StrategyKey)) fetchStrategy(tab as StrategyKey);
            }}
            disabled={loading}
            className="flex items-center gap-2 px-3 py-1.5 text-sm border rounded-md hover:bg-muted transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            刷新
          </button>
        </div>
      </div>

      {/* Date Selector + Stats */}
      <div className="flex flex-wrap items-center gap-3">
        <Calendar className="h-4 w-4 text-muted-foreground" />
        <select
          value={selectedDate}
          onChange={(e) => setSelectedDate(e.target.value)}
          className="border rounded-md px-3 py-1.5 text-sm bg-background"
        >
          {dates.map((d) => (
            <option key={d.date} value={d.date}>
              {d.date}（{d.count}只）
            </option>
          ))}
        </select>
        <span className="text-xs text-muted-foreground">
          共 {dates.length} 个交易日
        </span>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 border-b">
        {[
          { key: "limitup" as const, label: "涨停竞价", icon: BarChart3 },
          // 暂隐藏：热度前100竞价 / 竞价对比 / 预期管理（需要时取消注释即可恢复）
          // { key: "hot100" as const, label: "热度前100竞价", icon: Flame },
          { key: "gapup" as const, label: "跳空高开", icon: ArrowUpRight },
          // { key: "compare" as const, label: "竞价对比", icon: TrendingDown },
          // { key: "expectation" as const, label: "预期管理", icon: Eye },
          { key: "concept" as const, label: "竞价分析", icon: Sparkles },
          ...STRATEGY_TABS.map(s => ({ key: s.key as StrategyKey, label: s.label, icon: TrendingUp })),
          { key: "ai" as const, label: "AI分析", icon: Bot },
        ].map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`flex items-center gap-2 px-4 py-2 text-sm border-b-2 transition-colors ${
              tab === key
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <Icon className="h-4 w-4" />
            {label}
          </button>
        ))}
      </div>

      {tab === "gapup" && gapUpData ? (
        <div className="space-y-4">
          {/* Header summary */}
          <div className="grid grid-cols-4 gap-4 text-sm">
            <div className="border rounded-lg bg-card p-3">
              <div className="text-muted-foreground">竞价日期</div>
              <div className="text-xl font-bold">{gapUpData.date || "-"}</div>
            </div>
            <div className="border rounded-lg bg-card p-3">
              <div className="text-muted-foreground">跳空高开（≥3%）</div>
              <div className="text-xl font-bold text-red-600">{gapUpData.stocks.length}只</div>
            </div>
            <div className="border rounded-lg bg-card p-3">
              <div className="text-muted-foreground">跳空突破前高🔥</div>
              <div className="text-xl font-bold text-orange-600">
                {gapUpData.stocks.filter(s => s.gap_break_prev_high).length}只
              </div>
            </div>
            <div className="border rounded-lg bg-card p-3">
              <div className="text-muted-foreground">放量幅度（量比均值）</div>
              <div className="text-xl font-bold">
                {gapUpData.stocks.filter(s => s.vol_ratio).length > 0
                  ? (gapUpData.stocks.reduce((a, s) => a + (s.vol_ratio || 0), 0) /
                     gapUpData.stocks.filter(s => s.vol_ratio).length).toFixed(2)
                  : "-"}×
              </div>
            </div>
          </div>

          <div className="border rounded-lg bg-card overflow-hidden">
            <div className="px-4 py-3 border-b bg-muted/30 flex items-center gap-2 justify-between">
              <div className="flex items-center gap-2">
                <ArrowUpRight className="h-4 w-4 text-red-500" />
                <h2 className="font-semibold">
                  跳空高开（竞价涨幅 3%~9%，量比≥1）
                </h2>
              </div>
              <span className="text-xs text-muted-foreground">按同花顺行业板块涨幅倒序</span>
            </div>
            {gapUpLoading ? (
              <div className="p-8 text-center text-muted-foreground animate-pulse">加载中...</div>
            ) : gapUpData.stocks.length === 0 ? (
              <div className="p-8 text-center text-muted-foreground">当日无符合条件的跳空高开股票</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-muted/40 text-xs text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">排名</th>
                      <th className="px-3 py-2 text-left font-medium">代码</th>
                      <th className="px-3 py-2 text-left font-medium">名称</th>
                      <th className="px-3 py-2 text-right font-medium">竞价价</th>
                      <th className="px-3 py-2 text-right font-medium">竞价涨幅</th>
                      <th className="px-3 py-2 text-right font-medium">昨收</th>
                      <th className="px-3 py-2 text-right font-medium">昨日高点</th>
                      <th className="px-3 py-2 text-right font-medium">竞价量(手)</th>
                      <th className="px-3 py-2 text-right font-medium">竞价金额</th>
                      <th className="px-3 py-2 text-right font-medium">量比(vs昨)</th>
                      <th className="px-3 py-2 text-left font-medium">同花顺行业</th>
                      <th className="px-3 py-2 text-center font-medium">标签</th>
                    </tr>
                  </thead>
                  <tbody>
                    {gapUpData.stocks.map((s, i) => (
                      <tr key={s.code} className={`border-t hover:bg-muted/30 ${
                        s.gap_break_prev_high ? "bg-orange-50/40 dark:bg-orange-950/20" : ""
                      }`}>
                        <td className="px-3 py-2 text-muted-foreground">{i + 1}</td>
                        <td className="px-3 py-2 font-mono">{s.code}</td>
                        <td className="px-3 py-2 font-medium">{s.name}</td>
                        <td className="px-3 py-2 text-right font-medium text-red-600">
                          {s.auction_price.toFixed(2)}
                        </td>
                        <td className="px-3 py-2 text-right font-medium text-red-600">
                          +{s.chg_pct.toFixed(2)}%
                        </td>
                        <td className="px-3 py-2 text-right text-muted-foreground">
                          {s.prev_close.toFixed(2)}
                        </td>
                        <td className="px-3 py-2 text-right text-muted-foreground">
                          {s.prev_high != null ? s.prev_high.toFixed(2) : "-"}
                        </td>
                        <td className="px-3 py-2 text-right">{s.auction_vol.toLocaleString()}</td>
                        <td className="px-3 py-2 text-right">
                          {s.auction_amount_wan >= 10000
                            ? `${(s.auction_amount_wan / 10000).toFixed(2)}亿`
                            : `${s.auction_amount_wan.toFixed(0)}万`}
                        </td>
                        <td className={`px-3 py-2 text-right font-medium ${
                          s.vol_ratio == null ? "text-muted-foreground" :
                          s.vol_ratio >= 2 ? "text-red-600" :
                          s.vol_ratio >= 1.5 ? "text-orange-600" : "text-muted-foreground"
                        }`}>
                          {s.vol_ratio == null ? "-" : `${s.vol_ratio.toFixed(2)}×`}
                        </td>
                        <td className="px-3 py-2">
                          {s.top_industry ? (
                            <span className={`text-xs px-2 py-0.5 rounded ${
                              (s.top_industry_chg || 0) >= 3
                                ? "bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-400 font-medium"
                                : (s.top_industry_chg || 0) >= 1
                                ? "bg-orange-50 text-orange-700 dark:bg-orange-950/30 dark:text-orange-400"
                                : (s.top_industry_chg || 0) < 0
                                ? "bg-green-50 text-green-700 dark:bg-green-950/30 dark:text-green-400"
                                : "bg-muted/40 text-muted-foreground"
                            }`}>
                              {s.top_industry}
                              {s.top_industry_chg != null ? ` ${s.top_industry_chg >= 0 ? "+" : ""}${s.top_industry_chg.toFixed(2)}%` : ""}
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">-</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-center">
                          {s.gap_break_prev_high ? (
                            <span className="text-xs px-2 py-0.5 rounded-full bg-orange-100 text-orange-700 dark:bg-orange-950/50 dark:text-orange-400 font-medium">
                              突破前高🔥
                            </span>
                          ) : (
                            <span className="text-xs px-2 py-0.5 rounded-full bg-red-50 text-red-600 dark:bg-red-950/20 dark:text-red-400">
                              跳空高开
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      ) : tab === "hot100" ? (
        (() => {
          const verdictCls = (v: string) =>
            v === "强超预期" ? "bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-400 font-semibold"
            : v === "超预期" ? "bg-red-50 text-red-600 dark:bg-red-950/30 dark:text-red-400"
            : v === "弱超预期" ? "bg-orange-50 text-orange-700 dark:bg-orange-950/30 dark:text-orange-400"
            : v === "放量出清待确认" ? "bg-blue-50 text-blue-700 dark:bg-blue-950/40 dark:text-blue-400"
            : v === "出货加速" ? "bg-red-50 text-red-600 dark:bg-red-950/30 dark:text-red-400 font-semibold"
            : v === "不及预期" || v === "抛压未释放" ? "bg-green-50 text-green-700 dark:bg-green-950/30 dark:text-green-400"
            : "bg-muted/40 text-muted-foreground";
          const OPP = new Set(["强超预期", "超预期", "弱超预期"]);
          const RISK = new Set(["不及预期", "出货加速", "抛压未释放"]);
          const scored = (hotData || []).filter((h) => h.score);
          const oppN = scored.filter((h) => OPP.has(h.verdict)).length;
          const riskN = scored.filter((h) => RISK.has(h.verdict)).length;
          return (
            <div className="space-y-4">
              <div className="grid grid-cols-4 gap-4 text-sm">
                <div className="border rounded-lg bg-card p-3">
                  <div className="text-muted-foreground">东财人气榜</div>
                  <div className="text-xl font-bold">{hotData ? `${hotData.length}只` : "-"}</div>
                </div>
                <div className="border rounded-lg bg-card p-3">
                  <div className="text-muted-foreground">可评分（有竞价+昨K）</div>
                  <div className="text-xl font-bold">{hotData ? `${scored.length}只` : "-"}</div>
                </div>
                <div className="border rounded-lg bg-card p-3">
                  <div className="text-muted-foreground">机会（超预期系）</div>
                  <div className="text-xl font-bold text-red-600">{hotData ? `${oppN}只` : "-"}</div>
                </div>
                <div className="border rounded-lg bg-card p-3">
                  <div className="text-muted-foreground">风险（回避/离场）</div>
                  <div className="text-xl font-bold text-green-600">{hotData ? `${riskN}只` : "-"}</div>
                </div>
              </div>
              <div className="border rounded-lg bg-card overflow-hidden">
                <div className="px-4 py-3 border-b bg-muted/30 flex items-center gap-2 justify-between">
                  <div className="flex items-center gap-2">
                    <Flame className="h-4 w-4 text-orange-500" />
                    <h2 className="font-semibold">热度前100竞价（东财人气榜 × 非涨停股预期）</h2>
                  </div>
                  <span className="text-xs text-muted-foreground">机会组在前，按判定排序；打分取最近竞价日</span>
                </div>
                {hotLoading ? (
                  <div className="p-8 text-center text-muted-foreground animate-pulse">加载中（拉取东财人气榜约 2~5 秒）...</div>
                ) : !hotData || hotData.length === 0 ? (
                  <div className="p-8 text-center text-muted-foreground">暂无数据（人气榜获取失败或接口不可用）</div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="bg-muted/40 text-xs text-muted-foreground">
                        <tr>
                          <th className="px-3 py-2 text-left font-medium">人气排名</th>
                          <th className="px-3 py-2 text-left font-medium">代码</th>
                          <th className="px-3 py-2 text-left font-medium">名称</th>
                          <th className="px-3 py-2 text-right font-medium">竞价gap</th>
                          <th className="px-3 py-2 text-left font-medium">形态档</th>
                          <th className="px-3 py-2 text-center font-medium">非涨停股预期判定</th>
                          <th className="px-3 py-2 text-left font-medium">预期中枢</th>
                          <th className="px-3 py-2 text-right font-medium">量能比R</th>
                          <th className="px-3 py-2 text-left font-medium">操作建议</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...scored].sort((a, b) => {
                          const w = (v: string) =>
                            v === "强超预期" ? 0 : v === "超预期" ? 1 : v === "弱超预期" ? 2
                            : v === "偏强" ? 3 : v === "正常" ? 4 : v === "放量出清待确认" ? 5
                            : v === "不及预期" ? 6 : v === "出货加速" ? 7 : v === "抛压未释放" ? 8 : 9;
                          return w(a.verdict) - w(b.verdict) || a.rank - b.rank;
                        }).map((h) => (
                          <tr key={h.code} className="border-t hover:bg-muted/30">
                            <td className="px-3 py-2 text-muted-foreground">#{h.rank}</td>
                            <td className="px-3 py-2 font-mono">{h.code}</td>
                            <td className="px-3 py-2 font-medium">
                              {h.name}
                              {h.lianban && (
                                <span className="ml-1 text-xs px-1.5 py-0.5 rounded bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-400">连板</span>
                              )}
                            </td>
                            <td className={`px-3 py-2 text-right font-medium ${h.gap == null ? "text-muted-foreground" : h.gap >= 0 ? "text-red-600" : "text-green-600"}`}>
                              {h.gap == null ? "-" : `${h.gap >= 0 ? "+" : ""}${h.gap.toFixed(2)}%`}
                            </td>
                            <td className="px-3 py-2 text-xs text-muted-foreground">{h.zone_name || "-"}</td>
                            <td className="px-3 py-2 text-center">
                              <span className={`text-xs px-2 py-0.5 rounded-full ${verdictCls(h.verdict)}`}>{h.verdict}</span>
                            </td>
                            <td className="px-3 py-2 text-xs text-muted-foreground">
                              {h.hub ? `${h.hub[0] >= 0 ? "+" : ""}${h.hub[0]}~+${h.hub[1]}%` : "-"}
                            </td>
                            <td className={`px-3 py-2 text-right ${h.r == null ? "text-muted-foreground" : h.r >= 5 ? "text-red-600" : ""}`}>
                              {h.r == null ? "-" : `${h.r.toFixed(2)}%`}
                            </td>
                            <td className="px-3 py-2 text-xs">{h.action || "-"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {(hotData || []).filter((h) => !h.score).length > 0 && (
                      <div className="px-4 py-2 text-xs text-muted-foreground border-t">
                        另有 {(hotData || []).filter((h) => !h.score).length} 只缺竞价/昨K线未评分（已隐藏）
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })()
      ) : tab === "compare" && compareData ? (
        <div className="space-y-6">
          {/* Search Bar */}
          <div className="border rounded-lg bg-card p-4">
            <div className="flex items-center gap-3">
              <Search className="h-4 w-4 text-muted-foreground" />
              <input
                type="text"
                value={searchKeyword}
                onChange={(e) => setSearchKeyword(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") handleSearch(); }}
                placeholder="搜索股票代码或名称（回车搜索）"
                className="flex-1 border rounded-md px-3 py-1.5 text-sm bg-background"
              />
              <button
                onClick={handleSearch}
                disabled={searching || !searchKeyword.trim()}
                className="flex items-center gap-2 px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded-md hover:opacity-90 transition-colors disabled:opacity-50"
              >
                <Search className={`h-4 w-4 ${searching ? "animate-spin" : ""}`} />
                {searching ? "搜索中..." : "搜索"}
              </button>
              {searchResults && (
                <button
                  onClick={() => { setSearchResults(null); setSearchKeyword(""); }}
                  className="px-3 py-1.5 text-sm border rounded-md hover:bg-muted"
                >
                  清除
                </button>
              )}
            </div>
          </div>

          {/* Search Results */}
          {searchResults && (
            <div className="border rounded-lg bg-card overflow-hidden">
              <div className="px-4 py-3 border-b bg-muted/30 flex items-center gap-2">
                <Search className="h-4 w-4" />
                <h2 className="font-semibold">搜索结果: "{searchMeta?.keyword}"</h2>
                <span className="text-xs text-muted-foreground ml-auto">
                  共 {searchMeta?.total} 只  |  新增 {searchMeta?.new_count}  |  消失 {searchMeta?.gone_count}  |  放量 {searchMeta?.up}  |  缩量 {searchMeta?.down}
                </span>
              </div>
              {searchResults.length === 0 ? (
                <div className="p-8 text-center text-muted-foreground">未找到匹配股票</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-muted/40 text-xs text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2 text-left font-medium">代码</th>
                        <th className="px-3 py-2 text-left font-medium">名称</th>
                        <th className="px-3 py-2 text-right font-medium">今竞价量</th>
                        <th className="px-3 py-2 text-right font-medium">昨竞价量</th>
                        <th className="px-3 py-2 text-right font-medium">变化%</th>
                        <th className="px-3 py-2 text-right font-medium">今金额(万)</th>
                        <th className="px-3 py-2 text-right font-medium">竞价价</th>
                        <th className="px-3 py-2 text-center font-medium">状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {searchResults.map((r) => {
                        const pct = r.is_new ? 999 : r.vol_pct;
                        const status = r.is_new ? "新增" : r.is_gone ? "消失" : pct > 120 ? "放量↑" : pct < 80 ? "缩量↓" : "持平→";
                        const isHighlight = !r.is_new && !r.is_gone && pct > 150;
                        return (
                          <tr key={r.code} className={`border-t hover:bg-muted/30 ${isHighlight ? "bg-red-50/30" : ""}`}>
                            <td className="px-3 py-2 font-mono">{r.code}</td>
                            <td className="px-3 py-2 font-medium">{r.name}</td>
                            <td className="px-3 py-2 text-right">{r.vol_today > 0 ? r.vol_today.toLocaleString() : "—"}</td>
                            <td className="px-3 py-2 text-right text-muted-foreground">{r.vol_prev > 0 ? r.vol_prev.toLocaleString() : "—"}</td>
                            <td className={`px-3 py-2 text-right font-medium ${r.is_new ? "text-blue-600" : r.is_gone ? "text-muted-foreground" : r.vol_pct > 100 ? "text-red-600" : "text-green-600"}`}>
                              {r.is_new ? "NEW" : r.is_gone ? "—" : `${r.vol_pct >= 0 ? "+" : ""}${r.vol_pct.toFixed(1)}%`}
                              {isHighlight && " ★"}
                            </td>
                            <td className="px-3 py-2 text-right">{r.amt_today > 0 ? r.amt_today.toLocaleString() : "—"}</td>
                            <td className="px-3 py-2 text-right">{r.price_today > 0 ? r.price_today.toFixed(2) : "—"}</td>
                            <td className="px-3 py-2 text-center">
                              <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                                status === "新增" ? "bg-blue-100 text-blue-700" :
                                status === "消失" ? "bg-gray-100 text-gray-500" :
                                status === "放量↑" ? "bg-red-100 text-red-700" :
                                status === "缩量↓" ? "bg-green-100 text-green-700" :
                                "bg-gray-50 text-gray-400"
                              }`}>{status}</span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          <div className="grid gap-4 grid-cols-4">
            <div className="border rounded-lg p-4 bg-card">
              <div className="text-sm text-muted-foreground mb-1">对比日期</div>
              <p className="text-sm font-medium">{compareData.date2} → {compareData.date1}</p>
            </div>
            <div className="border rounded-lg p-4 bg-card">
              <div className="text-sm text-muted-foreground mb-1">共同股票</div>
              <p className="text-xl font-bold">{compareData.total}</p>
            </div>
            <div className="border rounded-lg p-4 bg-card">
              <div className="flex items-center gap-2 text-sm text-muted-foreground mb-1">
                <TrendingUp className="h-4 w-4 text-red-500" /> 放量
              </div>
              <p className="text-xl font-bold text-red-600">{compareData.increase}</p>
            </div>
            <div className="border rounded-lg p-4 bg-card">
              <div className="flex items-center gap-2 text-sm text-muted-foreground mb-1">
                <TrendingDown className="h-4 w-4 text-green-500" /> 缩量
              </div>
              <p className="text-xl font-bold text-green-600">{compareData.decrease}</p>
            </div>
          </div>

          {/* Gainers */}
          <div className="border rounded-lg bg-card overflow-hidden">
            <div className="px-4 py-3 border-b bg-muted/30 flex items-center gap-2">
              <TrendingUp className="h-4 w-4 text-red-500" />
              <h2 className="font-semibold">放量排行（竞价量增幅最大）</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted/40 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">排名</th>
                    <th className="px-3 py-2 text-left font-medium">代码</th>
                    <th className="px-3 py-2 text-left font-medium">名称</th>
                    <th className="px-3 py-2 text-right font-medium">今日竞价量（手）</th>
                    <th className="px-3 py-2 text-right font-medium">昨日竞价量（手）</th>
                    <th className="px-3 py-2 text-right font-medium">变化量</th>
                    <th className="px-3 py-2 text-right font-medium">变化%</th>
                    <th className="px-3 py-2 text-right font-medium">竞价价</th>
                    <th className="px-3 py-2 text-right font-medium">竞价涨幅</th>
                  </tr>
                </thead>
                <tbody>
                  {compareData.gainers.map((s, i) => (
                    <tr key={s.code} className="border-t hover:bg-muted/30">
                      <td className="px-3 py-2 text-muted-foreground">{i + 1}</td>
                      <td className="px-3 py-2 font-mono">{s.code}</td>
                      <td className="px-3 py-2">{s.name}</td>
                      <td className="px-3 py-2 text-right">{s.vol_today.toLocaleString()}</td>
                      <td className="px-3 py-2 text-right text-muted-foreground">{s.vol_prev.toLocaleString()}</td>
                      <td className={`px-3 py-2 text-right ${volClass(s.vol_chg)}`}>
                        {(s.vol_chg > 0 ? "+" : "") + Math.abs(s.vol_chg).toLocaleString()}
                      </td>
                      <td className={`px-3 py-2 text-right font-medium ${volClass(s.vol_pct)}`}>
                        {s.vol_pct >= 999 ? "NEW" : `${s.vol_pct >= 0 ? "+" : ""}${s.vol_pct.toFixed(1)}%`}
                      </td>
                      <td className="px-3 py-2 text-right">{s.price_today?.toFixed(2)}</td>
                      {auctionChgCell(s.auction_chg_today)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Losers */}
          <div className="border rounded-lg bg-card overflow-hidden">
            <div className="px-4 py-3 border-b bg-muted/30 flex items-center gap-2">
              <TrendingDown className="h-4 w-4 text-green-500" />
              <h2 className="font-semibold">缩量排行（竞价量降幅最大）</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted/40 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">排名</th>
                    <th className="px-3 py-2 text-left font-medium">代码</th>
                    <th className="px-3 py-2 text-left font-medium">名称</th>
                    <th className="px-3 py-2 text-right font-medium">今日竞价量（手）</th>
                    <th className="px-3 py-2 text-right font-medium">昨日竞价量（手）</th>
                    <th className="px-3 py-2 text-right font-medium">变化量</th>
                    <th className="px-3 py-2 text-right font-medium">变化%</th>
                    <th className="px-3 py-2 text-right font-medium">竞价价</th>
                    <th className="px-3 py-2 text-right font-medium">竞价涨幅</th>
                  </tr>
                </thead>
                <tbody>
                  {compareData.losers.map((s, i) => (
                    <tr key={s.code} className="border-t hover:bg-muted/30">
                      <td className="px-3 py-2 text-muted-foreground">{i + 1}</td>
                      <td className="px-3 py-2 font-mono">{s.code}</td>
                      <td className="px-3 py-2">{s.name}</td>
                      <td className="px-3 py-2 text-right">{Math.round(s.vol_today / 100).toLocaleString()}</td>
                      <td className="px-3 py-2 text-right text-muted-foreground">{Math.round(s.vol_prev / 100).toLocaleString()}</td>
                      <td className={`px-3 py-2 text-right ${volClass(s.vol_chg)}`}>
                        {(s.vol_chg > 0 ? "+" : "") + Math.round(Math.abs(s.vol_chg) / 100).toLocaleString()}
                      </td>
                      <td className={`px-3 py-2 text-right font-medium ${volClass(s.vol_pct)}`}>
                        {s.vol_pct >= 999 ? "NEW" : `${s.vol_pct >= 0 ? "+" : ""}${s.vol_pct.toFixed(1)}%`}
                      </td>
                      <td className="px-3 py-2 text-right">{s.price_today?.toFixed(2)}</td>
                      {auctionChgCell(s.auction_chg_today)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : tab === "expectation" ? (
        <div className="space-y-4">
          {/* 预期管理工具条 */}
          <div className="flex items-center gap-2 justify-end">
            <button
              onClick={() => setShowAddModal(true)}
              className="flex items-center gap-2 px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded-md hover:opacity-90 transition-colors"
            >
              <Plus className="h-4 w-4" />
              添加自选股
            </button>
            <button
              onClick={fetchExpectData}
              disabled={expectLoading}
              className="flex items-center gap-2 px-3 py-1.5 text-sm border rounded-md hover:bg-muted transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`h-4 w-4 ${expectLoading ? "animate-spin" : ""}`} />
              刷新
            </button>
          </div>

          {/* 预期管理表格 */}
          <div className="border rounded-lg bg-card overflow-hidden">
            <div className="px-4 py-3 border-b bg-muted/30">
              <h2 className="font-semibold">自选股竞价监控</h2>
            </div>
            {expectLoading ? (
              <div className="p-8 text-center text-muted-foreground">加载中...</div>
            ) : expectStocks.length === 0 ? (
              <div className="p-8 text-center text-muted-foreground">
                暂无自选股，点击"添加自选股"开始
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-muted/40 text-xs text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">代码</th>
                      <th className="px-3 py-2 text-left font-medium">名称</th>
                      <th className="px-3 py-2 text-right font-medium">竞价价</th>
                      <th className="px-3 py-2 text-right font-medium">竞价涨幅</th>
                      <th className="px-3 py-2 text-right font-medium">今竞价量（手）</th>
                      <th className="px-3 py-2 text-right font-medium">昨竞价量（手）</th>
                      <th className="px-3 py-2 text-right font-medium">量比</th>
                      <th className="px-3 py-2 text-center font-medium">预期</th>
                      <th className="px-3 py-2 text-center font-medium">建议</th>
                      <th className="px-3 py-2 text-center font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {expectItems.map((item) => {
                      const exp = calcExpectation(item.auction_change_pct, item.vol_ratio);
                      const suggestion = calcSuggestion(exp.type);
                      return (
                        <tr key={item.code} className="border-t hover:bg-muted/30">
                          <td className="px-3 py-2 font-mono">{item.code}</td>
                          <td className="px-3 py-2">{item.name}</td>
                          <td className="px-3 py-2 text-right">{item.auction_price > 0 ? item.auction_price.toFixed(2) : "-"}</td>
                          <td className={`px-3 py-2 text-right font-medium ${item.auction_change_pct >= 0 ? "text-red-600" : "text-green-600"}`}>
                            {item.auction_price > 0 ? `${item.auction_change_pct >= 0 ? "+" : ""}${item.auction_change_pct.toFixed(2)}%` : "-"}
                          </td>
                          <td className="px-3 py-2 text-right font-medium">{item.today_vol ? item.today_vol.toLocaleString() : "-"}</td>
                          <td className="px-3 py-2 text-right text-muted-foreground">{item.prev_vol ? item.prev_vol.toLocaleString() : "-"}</td>
                          <td className={`px-3 py-2 text-right font-medium ${item.vol_ratio > 1 ? "text-red-600" : item.vol_ratio > 0 && item.vol_ratio < 1 ? "text-green-600" : ""}`}>
                            {item.vol_ratio > 0 ? item.vol_ratio.toFixed(2) : "-"}
                          </td>
                          <td className={`px-3 py-2 text-center font-medium ${exp.color}`}>{exp.type}</td>
                          <td className="px-3 py-2 text-center">{suggestion}</td>
                          <td className="px-3 py-2 text-center">
                            <button
                              onClick={() => handleRemoveStock(item.code)}
                              className="p-1 text-muted-foreground hover:text-red-600 rounded"
                              title="删除"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* 添加自选股弹窗 */}
          {showAddModal && (
            <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
              <div className="bg-card rounded-lg p-6 w-96 shadow-lg">
                <h3 className="text-lg font-semibold mb-4">添加自选股</h3>
                <input
                  autoFocus
                  value={newCode}
                  onChange={(e) => setNewCode(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") handleAddStock(); if (e.key === "Escape") setShowAddModal(false); }}
                  placeholder="输入股票代码，如 sh600519"
                  className="w-full border rounded-md px-3 py-2 text-sm mb-4"
                />
                <div className="flex justify-end gap-2">
                  <button
                    onClick={() => setShowAddModal(false)}
                    className="px-4 py-2 text-sm border rounded-md hover:bg-muted"
                  >
                    取消
                  </button>
                  <button
                    onClick={handleAddStock}
                    className="px-4 py-2 text-sm bg-primary text-primary-foreground rounded-md hover:opacity-90"
                  >
                    添加
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : tab === "concept" ? (
        <div className="space-y-4">
            <div className="flex items-center gap-2 justify-between">
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setAnalysisSource("ths_industry")}
                  className={`px-3 py-1.5 text-sm rounded-md transition-colors ${
                    analysisSource === "ths_industry"
                      ? "bg-primary text-primary-foreground"
                      : "border text-muted-foreground hover:text-foreground"
                  }`}
                >
                  最强行业
                </button>
                <button
                  onClick={() => setAnalysisSource("ths_concept")}
                  className={`px-3 py-1.5 text-sm rounded-md transition-colors ${
                    analysisSource === "ths_concept"
                      ? "bg-primary text-primary-foreground"
                      : "border text-muted-foreground hover:text-foreground"
                  }`}
                >
                  最强概念
                </button>
              </div>
              <button
                onClick={() => fetchConceptAnalysis(selectedDate, analysisSource)}
                disabled={conceptLoading}
                className="flex items-center gap-2 px-3 py-1.5 text-sm border rounded-md hover:bg-muted transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`h-4 w-4 ${conceptLoading ? "animate-spin" : ""}`} />
                刷新
              </button>
            </div>
            <SectorStrengthView
              source={analysisSource}
              sectors={sectorData}
              loading={conceptLoading}
              expanded={expandedSector}
              setExpanded={setExpandedSector}
            />

        </div>
      ) : tab === "ai" ? (
        <div className="space-y-4">
          <div className="flex items-center gap-2 justify-between">
            <div className="text-sm text-muted-foreground">
              {selectedDate ? `分析日期: ${selectedDate}` : "请先选择日期"}
            </div>
            <div className="flex items-center gap-2">
              {/* 发送到网页LLM */}
              <div className="relative">
                <button
                  onClick={() => setShowLlmMenu(!showLlmMenu)}
                  disabled={!!askTarget}
                  className="flex items-center gap-2 px-4 py-2 text-sm bg-emerald-600 text-white rounded-md hover:bg-emerald-700 transition-colors disabled:opacity-60"
                >
                  <ExternalLink className={`h-4 w-4 ${askTarget ? "animate-pulse" : ""}`} />
                  {askTarget
                    ? `正在获取 ${askTarget === "all" ? "全部" : LLM_OPTIONS.find(o => o.key === askTarget)?.label ?? ""} 回答...`
                    : "发送到网页LLM"}
                  <ChevronDown className="h-3 w-3" />
                </button>
                {showLlmMenu && !askTarget && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setShowLlmMenu(false)} />
                    <div className="absolute right-0 z-50 mt-1 w-52 bg-popover border rounded-md shadow-md">
                      <button
                        onClick={handleSendAll}
                        disabled={sendingAll}
                        className="w-full text-left px-3 py-2 text-sm font-medium text-emerald-600 hover:bg-muted transition-colors disabled:opacity-50"
                      >
                        一键发送（豆包 + DeepSeek）
                      </button>
                      <div className="border-t my-1" />
                      {LLM_OPTIONS.map((opt) => (
                        <button
                          key={opt.key}
                          onClick={() => handleSendToLlm(opt.key, opt.label, opt.url)}
                          className="w-full text-left px-3 py-2 text-sm hover:bg-muted transition-colors"
                        >
                          {opt.label}
                        </button>
                      ))}
                      <div className="border-t my-1" />
                      {LLM_OPTIONS.map((opt) => (
                        <button
                          key={`login-${opt.key}`}
                          onClick={() => handleLlmLogin(opt.key, opt.label)}
                          className="w-full text-left px-3 py-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground transition-colors last:rounded-b-md"
                        >
                          首次使用：登录{opt.label}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
              {/* 内置AI分析 */}
              <button
                onClick={fetchAiAnalysis}
                disabled={aiLoading || !selectedDate}
                className="flex items-center gap-2 px-4 py-2 text-sm bg-primary text-primary-foreground rounded-md hover:opacity-90 transition-colors disabled:opacity-50"
              >
                <Bot className={`h-4 w-4 ${aiLoading ? "animate-pulse" : ""}`} />
                {aiLoading ? "AI分析中..." : "开始AI分析"}
              </button>
              <RunLogPanel subdir="ai_analysis" name="auction_ai_analysis" title="AI分析运行日志" autoRefresh={15000} />
            </div>
          </div>

          {/* 将发送给网页LLM的内容预览（模板 + 本地实盘数据） */}
          <div className="border rounded-lg bg-card p-4 space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-sm font-medium">将发送给豆包的内容（模板 + 本地实盘数据）</p>
              <div className="flex items-center gap-3">
                <button onClick={() => fetchAuctionPreview(selectedStage, true)} className="text-xs text-muted-foreground hover:text-foreground">
                  刷新
                </button>
                {auctionPreview && (
                  <button
                    onClick={() => navigator.clipboard.writeText(auctionPreview)}
                    className="text-xs text-muted-foreground hover:text-foreground"
                  >
                    复制
                  </button>
                )}
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              选择阶段后下方展示该阶段内容；点击发送即把当前阶段内容发给豆包/DeepSeek。
            </p>
            <div className="flex items-center gap-2">
              <label className="text-xs text-muted-foreground">阶段：</label>
              <select
                value={selectedStage}
                onChange={(e) => setSelectedStage(e.target.value)}
                className="text-sm border rounded-md px-2 py-1 bg-background"
              >
                <option value="auto">请选择阶段（手动）</option>
                <option value="0">① 盘前</option>
                <option value="1">② 09:25 情绪总开关</option>
                <option value="2">③ 09:35 验证资金态度</option>
                <option value="3">④ 09:45 确认主线合力</option>
              </select>
              <label
                className={`flex items-center gap-1 text-xs text-muted-foreground cursor-pointer ml-2 ${selectedStage === "0" ? "opacity-50" : ""}`}
                title={selectedStage === "0" ? "盘前不附文件" : "附带竞价数据 xlsx 作为附件"}
              >
                <input
                  type="checkbox"
                  checked={useFile}
                  disabled={selectedStage === "0"}
                  onChange={(e) => setUseFile(e.target.checked)}
                  className="h-3.5 w-3.5"
                />
                传文件(竞价数据xlsx)
              </label>
            </div>
            <textarea
              value={auctionPreview}
              readOnly
              placeholder={previewLoading ? "加载中…（正在从本地数据库 + 腾讯实时行情取数）" : "请先在上方选择阶段（①~④），预览将在此显示"}
              className="w-full h-72 p-3 text-xs font-mono border rounded-md bg-zinc-950 text-zinc-200 resize-y focus:outline-none"
            />
          </div>

          {aiLoading && (
            <div className="border rounded-lg bg-card p-8 text-center">
              <Bot className="h-8 w-8 mx-auto mb-3 animate-pulse text-primary" />
              <p className="text-sm text-muted-foreground">
                正在调用 LLM 分析竞价数据，约需 30~60 秒...
              </p>
            </div>
          )}

          {!aiLoading && aiError && (
            <div className="border border-red-300 rounded-lg bg-red-50 dark:bg-red-950/20 p-4">
              <p className="text-sm text-red-600">
                <span className="font-medium">分析失败: </span>
                {aiError}
              </p>
            </div>
          )}

          {!aiLoading && aiReport && (
            <div className="border rounded-lg bg-card p-6">
              <div className="prose prose-sm dark:prose-invert max-w-none whitespace-pre-wrap">
                {aiReport}
              </div>
            </div>
          )}

          {!aiLoading && !aiReport && !aiError && (
            <div className="border rounded-lg bg-card p-8 text-center text-muted-foreground">
              <Bot className="h-8 w-8 mx-auto mb-3 opacity-40" />
              <p className="text-sm">点击"开始AI分析"调用内置LLM（若已用"一键发送"收到豆包/DeepSeek回答，将自动综合两家观点）；或点击"发送到网页LLM"将三信号框架复制到豆包/DeepSeek</p>
            </div>
          )}

          {/* 网页LLM回答粘贴区 */}
          <div className="border rounded-lg bg-card p-4 space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-sm font-medium">网页LLM回答</p>
              {pastedAnswer && (
                <button
                  onClick={() => setPastedAnswer("")}
                  className="text-xs text-muted-foreground hover:text-foreground"
                >
                  清空
                </button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              从豆包/DeepSeek复制回答后，粘贴到下方（或用上方"一键发送"自动获取）
            </p>
            {pastedAnswer ? (
              <div className="border rounded-md p-4 prose prose-sm dark:prose-invert max-w-none whitespace-pre-wrap text-sm">
                {pastedAnswer}
              </div>
            ) : (
              <textarea
                value={pastedAnswer}
                onChange={(e) => setPastedAnswer(e.target.value)}
                placeholder="在此粘贴网页LLM的回答..."
                className="w-full h-64 p-3 text-sm border rounded-md bg-background resize-y focus:outline-none focus:ring-1 focus:ring-ring"
              />
            )}
          </div>

          {/* 一键发送的网页LLM回答（豆包 + DeepSeek） */}
          {webAnswers.length > 0 && (
            <div className="space-y-3">
              {webAnswers.map((wa) => (
                <div key={wa.target} className="border rounded-lg bg-card p-4">
                  <p className="text-xs font-medium text-muted-foreground mb-2">{wa.label} 回答</p>
                  <div className="prose prose-sm dark:prose-invert max-w-none whitespace-pre-wrap text-sm">
                    {wa.answer}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* 自动化进度日志 */}
          {askLogs.length > 0 && (
            <div
              ref={logBoxRef}
              className="border rounded-lg bg-zinc-950 text-zinc-300 font-mono text-xs p-3 max-h-48 overflow-y-auto"
            >
              {askLogs.map((line, i) => (
                <div key={i} className={line.includes("✗") ? "text-red-400" : line.includes("✓") ? "text-emerald-400" : ""}>
                  {line}
                </div>
              ))}
              {askTarget && <div className="animate-pulse text-zinc-500">▌ 运行中...</div>}
            </div>
          )}
        </div>
      ) : STRATEGY_KEYS.includes(tab as StrategyKey) ? (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-semibold">{STRATEGY_TABS.find(s => s.key === tab)?.label}</h2>
              <p className="text-xs text-muted-foreground mt-1">分析日期: {strategyData?.date || selectedDate || "-"}</p>
              {tab === "sanbanfu" && strategyData?.judge_counts && (
                <p className="text-xs mt-1">
                  <span className="text-muted-foreground">竞价判定(9:15-25)：</span>
                  <span className="text-red-600 font-medium">排除 {strategyData.judge_counts["排除"] || 0}</span>
                  <span className="text-muted-foreground"> · </span>
                  <span className="text-amber-700 font-medium">瑕疵 {strategyData.judge_counts["瑕疵"] || 0}</span>
                  <span className="text-muted-foreground"> · </span>
                  <span className="text-green-700 font-medium">干净 {strategyData.judge_counts["干净"] || 0}</span>
                </p>
              )}
            </div>
            {tab === "sanbanfu" && (
              <button
                onClick={runLlmAnalysis}
                disabled={llmLoading || !selectedDate}
                title="用 LLM 逐只分析竞价快照，生成每只票的具体判断（约30-60秒，结果缓存）"
                className="flex items-center gap-2 px-3 py-1.5 text-sm bg-violet-600 text-white rounded-md hover:opacity-90 disabled:opacity-50"
              >
                <Bot className={`h-4 w-4 ${llmLoading ? "animate-spin" : ""}`} />
                {llmLoading ? "LLM分析中..." : "LLM分析"}
              </button>
            )}
            <button
              onClick={() => fetchStrategy(tab as StrategyKey, true)}
              disabled={strategyLoading}
              className="flex items-center gap-2 px-3 py-1.5 text-sm border rounded-md hover:bg-muted transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`h-4 w-4 ${strategyLoading ? "animate-spin" : ""}`} />
              {strategyLoading ? "策略计算中..." : "重新计算"}
            </button>
          </div>

          {strategyLoading && !strategyData ? (
            <div className="p-12 text-center text-muted-foreground">
              <RefreshCw className="h-6 w-6 animate-spin mx-auto mb-3" />
              {strategyForceRunning
                ? "正在运行策略脚本（三板斧/二进三需联网取行情，可能需数秒）…"
                : "正在读取当日缓存…"}
            </div>
          ) : strategyData?.ok === false || strategyData?.error ? (
            <div className="p-8 text-center border border-red-200 bg-red-50 rounded-lg text-red-700 text-sm">
              {strategyData?.error || "策略执行失败"}
            </div>
          ) : strategyData ? (
            <>
              {/* 条件说明 */}
              <div className="border rounded-lg bg-muted/30 px-4 py-3 text-xs text-muted-foreground leading-relaxed">
                {strategyData.conditions}
              </div>
              {/* 策略备注（如梯队回退提示） */}
              {strategyData.note && (
                <div className="border border-amber-200 bg-amber-50 rounded-lg px-4 py-3 text-xs text-amber-800 leading-relaxed">
                  {strategyData.note}
                </div>
              )}
              {/* 统计卡片 */}
              <div className="grid grid-cols-3 gap-4 text-sm">
                {strategyData.stats.map((st, i) => (
                  <div key={i} className="border rounded-lg bg-card p-3">
                    <div className="text-muted-foreground text-xs">{st.label}</div>
                    <div className={`text-lg font-bold mt-1 ${st.tone === "red" ? "text-red-600" : ""}`}>{st.value}</div>
                  </div>
                ))}
              </div>
              {/* 主线概念附加信息（一进二） */}
              {strategyData.extra?.main_concepts && Object.keys(strategyData.extra.main_concepts).length > 0 && (
                <div className="border rounded-lg bg-card px-4 py-3 text-xs">
                  <span className="text-muted-foreground mr-2">主线概念（首板≥5只）：</span>
                  {Object.entries(strategyData.extra.main_concepts).map(([c, n]) => (
                    <span key={c} className="inline-block mr-2 mb-1 px-2 py-0.5 rounded bg-red-50 text-red-600">
                      {c} {String(n)}
                    </span>
                  ))}
                </div>
              )}
              {/* 分组：候选组 vs 淘汰组（一字/竞价排除/日K红 → 淘汰） */}
              {tab === "sanbanfu" && strategyData && strategyData.rows.length > 0 ? (() => {
                const isElim = (r: any) => !!r.near_limit || r.verdict === "排除" || r.space_verdict === "红";
                const good = strategyData.rows.filter((r: any) => !isElim(r));
                const bad = strategyData.rows.filter((r: any) => isElim(r));
                return (
                  <div className="space-y-4">
                    {good.length > 0 && renderStrategyTable(good, "候选组 · 形态过关", false)}
                    {bad.length > 0 && renderStrategyTable(bad, "淘汰组 · 一字/竞价排除/面临压力", true)}
                  </div>
                );
              })() : (
              <div className="border rounded-lg bg-card overflow-hidden">
                <div className="px-4 py-3 border-b bg-muted/30 text-sm font-medium">
                  候选股（{strategyData.rows.length} 只）
                  <span className="ml-2 text-xs font-normal text-muted-foreground">涨为红 / 跌为绿</span>
                </div>
                {strategyData.rows.length === 0 ? (
                  <div className="p-10 text-center text-muted-foreground text-sm">当日无符合该策略条件的候选股</div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="bg-muted/50 text-xs">
                        <tr>
                          {strategyData.columns.map(col => (
                            <th key={col.key} className={`px-3 py-2 font-medium ${col.num ? "text-right" : "text-left"}`}>{col.label}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {strategyData.rows.map((row, i) => (
                          <Fragment key={`${row.code}-${i}`}>
                          <tr onClick={() => setUmCollapsed(p => ({ ...p, [row.code]: !p[row.code] }))}
                            className="border-t hover:bg-muted/30 transition-colors cursor-pointer">
                            {strategyData.columns.map(col => {
                              const v = row[col.key];
                              const isNum = col.num;
                              const isPct = col.label.includes("%");
                              // 涨跌着色：涨幅类字段按正负着色
                              const colorize = isNum && (col.key === "g" || col.key === "gain" || col.key === "ychg" || col.key === "close_gain");
                              const numCls = colorize && typeof v === "number"
                                ? (v >= 0 ? "text-red-600" : "text-green-600") : "";
                              let cell: ReactNode;
                              if (col.key === "code") cell = <span className="font-mono">{v ?? "-"}</span>;
                              else if (col.key === "name") cell = <span className="font-medium">{v ?? "-"}</span>;
                              else if (col.key === "verdict") {
                                const cls = v === "排除" ? "bg-red-50 text-red-600"
                                  : v === "瑕疵" ? "bg-amber-50 text-amber-700"
                                  : v === "干净" ? "bg-green-50 text-green-700" : "bg-muted text-muted-foreground";
                                cell = <span title={row.judge_signals || ""} className={`text-xs px-1.5 py-0.5 rounded ${cls}`}>{v || "-"}</span>;
                              }
                              else if (col.key === "space_verdict") {
                                const scls = v === "红" ? "bg-red-50 text-red-600"
                                  : v === "黄" ? "bg-amber-50 text-amber-700"
                                  : v === "绿" ? "bg-green-50 text-green-700" : "bg-muted text-muted-foreground";
                                const tip = `${row.space_zs || ""}｜最近阻力${row.space_binding ?? "-"}%｜获利盘${row.space_profit ?? "-"}%｜${row.space_flags || "无压力标记"}`;
                                cell = <span title={tip} className={`text-xs px-1.5 py-0.5 rounded ${scls}`}>{v || "-"}</span>;
                              }
                              else if (col.key === "um_bars") {
                                const segs = [row.um_pre, row.um_post, row.um_tail];
                                const has = segs.some(x => typeof x === "number");
                                const barH = (x: number) => Math.min(18, x === 0 ? 1 : 3 + Math.log10(Math.abs(x) + 1) * 3.4);
                                cell = !has ? <span className="text-muted-foreground/50">-</span> : (
                                  <span className="inline-flex items-end gap-0.5 align-middle" title={`前 ${row.um_pre ?? "-"} / 后 ${row.um_post ?? "-"} / 尾 ${row.um_tail ?? "-"} 手（红=买盘排队 绿=卖压）`}>
                                    {segs.map((x, k) => (
                                      <span key={k} style={{ width: 7, height: typeof x === "number" ? barH(x) : 1,
                                        background: typeof x !== "number" ? "#ccc" : x > 0 ? "#dc2626" : x < 0 ? "#16a34a" : "#999",
                                        borderRadius: 1 }} />
                                    ))}
                                  </span>
                                );
                              }
                              else if (col.key === "judge_signals") {
                                cell = <span className="text-xs text-muted-foreground" title={v || ""}>{v || "-"}</span>;
                              }
                              else if (col.key === "main_hit" || col.key === "flags") {
                                const arr = Array.isArray(v) ? v : [];
                                cell = <span className="text-xs text-muted-foreground">{arr.length ? arr.join("、") : "-"}</span>;
                              } else if (col.key === "near_limit") {
                                cell = v ? <span className="text-xs px-1.5 py-0.5 rounded bg-orange-50 text-orange-600">近一字</span> : <span className="text-muted-foreground/50">-</span>;
                              } else if (isNum) {
                                cell = <span>{typeof v === "number" ? (isPct ? `${v >= 0 ? "+" : ""}${v.toFixed(2)}%` : v.toFixed(2)) : "-"}</span>;
                              } else {
                                cell = <span className="text-xs">{v ?? "-"}</span>;
                              }
                              return (
                                <td key={col.key} className={`px-3 py-2 ${isNum ? "text-right font-medium" : "text-left"} ${numCls}`}>
                                  {cell}
                                </td>
                              );
                            })}
                          </tr>
                          {tab === "sanbanfu" && !umCollapsed[row.code] && (
                            <tr className="border-t bg-muted/20">
                              <td colSpan={strategyData.columns.length} className="px-4 py-2">
                                <div className="flex gap-4 items-stretch">
                                  {/* 左：缩小的竞价过程图 */}
                                  <div className="shrink-0" style={{ width: 400 }}>
                                    <div className="text-xs font-medium mb-1">{row.name} · 9:15-9:25 过程图</div>
                                    <UmCurve points={umDetail[row.code] || []} />
                                  </div>
                                  {/* 右：按博主逻辑的详细文字解析 */}
                                  <div className="flex-1 min-w-0 text-xs leading-relaxed">
                                    <div className="mb-1.5 flex items-center gap-2">
                                      <span className="font-medium">判定：</span>
                                      <span className={row.verdict === "排除" ? "text-red-600 font-medium"
                                        : row.verdict === "瑕疵" ? "text-amber-700 font-medium"
                                        : row.verdict === "干净" ? "text-green-700 font-medium" : ""}>
                                        {row.verdict || "-"}
                                      </span>
                                      {row.weak_to_strong && (
                                        <span title={row.w2s_reason || ""}
                                          className="text-blue-700 bg-blue-50 border border-blue-200 rounded px-1.5 py-0.5 font-medium text-[11px]">
                                          弱转强
                                        </span>
                                      )}
                                      {typeof row.real_open_pct === "number" && (
                                        <span className="text-muted-foreground">真实开盘 {row.real_open_pct >= 0 ? "+" : ""}{row.real_open_pct.toFixed(2)}%</span>
                                      )}
                                    </div>
                                    <div className="space-y-1">
                                      {(row.narration ? String(row.narration).split("\n").filter(Boolean) : []).map((seg: string, k: number) => {
                                        const m = seg.match(/^【([^】]+)】(.*)$/);
                                        const head = m ? m[1] : "";
                                        const body = m ? m[2] : seg;
                                        const headCls = head.includes("结论") ? (row.verdict === "排除" ? "text-red-600" : row.verdict === "瑕疵" ? "text-amber-700" : "text-green-700")
                                          : head.includes("分水岭") ? "text-blue-700" : "text-foreground";
                                        return (
                                          <p key={k} className="text-muted-foreground">
                                            {head && <span className={`font-medium ${headCls}`}>【{head}】</span>}
                                            {body}
                                          </p>
                                        );
                                      })}
                                    </div>
                                    {row.space_verdict && (
                                      <div className="mt-2 pt-1.5 border-t text-xs">
                                        <span className="font-medium">日K空间/压力：</span>
                                        <span className={row.space_verdict === "红" ? "text-red-600 font-medium"
                                          : row.space_verdict === "黄" ? "text-amber-700 font-medium"
                                          : "text-green-700 font-medium"}>{row.space_verdict}</span>
                                        <span className="text-muted-foreground ml-2">
                                          {row.space_zs || "-"}｜最近阻力 {row.space_binding ?? "-"}%｜获利盘 {row.space_profit ?? "-"}%
                                          {row.space_flags ? `｜${row.space_flags}` : "｜上方无明显压力"}
                                        </span>
                                      </div>
                                    )}
                                    <div className="text-[11px] text-muted-foreground border-t pt-1.5 mt-2">
                                      图例：上区未匹配量(红绿一律向下,红买单/绿卖单) · 下区已匹配量(红绿一律向上,红买/绿卖) · 蓝线=虚拟价 · 红虚线=9:20分水岭
                                    </div>
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}
                          </Fragment>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
              )}
              <p className="text-xs text-muted-foreground">
                说明：{tab === "firstboard" ? "首板公式为纯竞价硬条件筛池；" : ""}
                {tab === "sanbanfu" ? "                三板斧市值/量比按腾讯行情折回 9:25；“现价%/收盘%”为事后参考，盘中会随行情变化，非筛选条件；仅静态海选非买入名单；" : ""}
                {tab === "yijin2" ? "一进二为盘前静态筛池，竞价确认与介入需人工判断；" : ""}
                {tab === "erjin3" ? "二进三为 T 日盘后梯队口径，红线和竞价确认需另行复核；" : ""}
                数据源为本地行情库，结果随所选交易日变化。
              </p>
            </>
          ) : null}
        </div>
      ) : (
        /* 涨停竞价对比 */
        <div className="space-y-4">
          {/* Sub-tabs */}
          <div className="flex items-center gap-2">
              {[
              { key: "both" as const, label: "双涨停" },
              { key: "yesterday" as const, label: "昨日连板" },
              { key: "today" as const, label: "竞价涨停" },
              { key: "yizi" as const, label: "一字定方向" },
            ].map(({ key, label }) => (
              <button
                key={key}
                onClick={() => setLimitUpSubTab(key)}
                className={`flex items-center gap-1 px-3 py-1.5 text-sm rounded-md transition-colors ${
                  limitUpSubTab === key
                    ? "bg-primary text-primary-foreground"
                    : "bg-muted/40 text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
                <span className="text-xs opacity-70">
                  {limitUpData ? (key === "yizi" ? ((limitUpData.yizi_leaders?.length ?? 0) + (limitUpData.non_limitup_surprise?.length ?? 0))
                    : key === "today" ? limitUpData.both_limitup.length + limitUpData.today_limitup.length
                    : key === "both" ? limitUpData.both_count
                    : limitUpData.prev_count) : 0}
                </span>
              </button>
            ))}
          </div>

          {limitUpLoading ? (
            <div className="py-12 text-center text-muted-foreground">加载中...</div>
          ) : !limitUpData ? (
            <div className="py-12 text-center text-muted-foreground">请先选择日期</div>
          ) : limitUpSubTab !== "yizi" ? (
            <div className="border rounded-lg bg-card overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-muted/40 text-xs text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">代码</th>
                      <th className="px-3 py-2 text-left font-medium">名称</th>
                      <th className="px-3 py-2 text-left font-medium">概念</th>
                      <th className="px-3 py-2 text-right font-medium">今竞价量</th>
                      <th className="px-3 py-2 text-right font-medium">{limitUpSubTab === "yesterday" ? "实时涨幅" : "量变化"}</th>
                      <th className="px-3 py-2 text-right font-medium">量比</th>
                      <th className="px-3 py-2 text-right font-medium">今竞价额</th>
                      <th className="px-3 py-2 text-right font-medium">竞价涨幅</th>
                      <th className="px-3 py-2 text-center font-medium">连板</th>
                      <th className="px-3 py-2 text-center font-medium">昨封板/预期</th>
                      <th className="px-3 py-2 text-right font-medium">竞价量能</th>
                      <th className="px-3 py-2 text-center font-medium">预期组合</th>
                      <th className="px-3 py-2 text-left font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(() => {
                      if (limitUpSubTab === "yesterday") {
                        // 昨日连板梯队：按连板数分组，组内按「超预期幅度」降序——超预期在前，无预期数据垫底
                        const all = [...limitUpData.prev_limitup, ...limitUpData.both_limitup];
                        const groups = new Map<number, any[]>();
                        for (const s of all) {
                          const b = s.auction_expectation?.consec_boards || 1;
                          if (!groups.has(b)) groups.set(b, []);
                          groups.get(b)!.push(s);
                        }
                        const surpOf = (s: any) => (s?.auction_expectation?.surprise ?? null);
                        const sorted = [...groups.entries()]
                          .sort((a, b) => b[0] - a[0])
                          .map(([board, stocks]) => [board, [...stocks].sort((x, y) => {
                            const sx = surpOf(x), sy = surpOf(y);
                            if (sx == null && sy == null) return y.vol_today - x.vol_today;
                            if (sx == null) return 1;
                            if (sy == null) return -1;
                            return sy - sx || y.vol_today - x.vol_today;
                          })] as const);
                        if (sorted.length === 0) {
                          return (
                            <tr>
                              <td colSpan={13} className="px-3 py-8 text-center text-muted-foreground">暂无数据</td>
                            </tr>
                          );
                        }
                        return sorted.map(([board, stocks]) => (
                          <Fragment key={board}>
                            <tr className="bg-muted/40">
                              <td colSpan={13} className="px-3 py-1.5 text-xs font-bold">
                                {board === 1 ? "首板" : `${board}板`}
                                <span className="font-normal text-muted-foreground">（{stocks.length}只）</span>
                              </td>
                            </tr>
                            {stocks.map((s) => renderLimitUpRow(s))}
                          </Fragment>
                        ));
                      }
                      let items: any[] = [];
                      if (limitUpSubTab === "both") items = limitUpData.both_limitup;
                      else items = [...limitUpData.both_limitup, ...limitUpData.today_limitup];
                      return items.length > 0 ? items.map((s) => renderLimitUpRow(s)) : (
                        <tr>
                          <td colSpan={13} className="px-3 py-8 text-center text-muted-foreground">暂无数据</td>
                        </tr>
                      );
                    })()}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="text-sm text-muted-foreground">
                竞价一字板（开盘即涨停）作为方向标，下列为「同概念 / 同板块」中竞价符合预期或超预期的昨日连板票（按超预期幅度降序）。
              </div>
              {!limitUpData.yizi_leaders || limitUpData.yizi_leaders.length === 0 ? (
                <div className="py-12 text-center text-muted-foreground">今日无竞价一字板</div>
              ) : (
                (() => {
                  // 预计算：涨停诱因(概念) → 非涨停超预期股票
                  const surpriseByTrigger: Record<string, any[]> = {};
                  for (const item of limitUpData.non_limitup_surprise || []) {
                    const trigger = item.matched_yizi_concepts?.[0];
                    if (trigger) (surpriseByTrigger[trigger] ||= []).push(item);
                  }
                  return limitUpData.yizi_leaders.map((lead: any) => {
                    // concepts 已是问财题材（涨停诱因），取第一个
                    const trigger = (lead.concepts || [])[0] || "";
                    const leadSurprise = trigger ? (surpriseByTrigger[trigger] || []) : [];
                    return (
                    <div key={lead.code} className="border rounded-lg bg-card overflow-hidden">
                      {/* 方向标 */}
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 bg-red-50 px-4 py-2.5 border-b">
                        <span className="font-bold text-red-600">{lead.name}</span>
                        <span className="text-xs text-muted-foreground">{lead.code}</span>
                        <span className="text-sm font-semibold text-red-600">
                          竞价{lead.auction_chg_today != null ? `${lead.auction_chg_today > 0 ? "+" : ""}${lead.auction_chg_today.toFixed(2)}%` : "-"}
                        </span>
                        {lead.consec_boards > 0 && (
                          <span className="text-xs px-1.5 py-0.5 rounded bg-red-100 text-red-700">{lead.consec_boards}板</span>
                        )}
                        {lead.industry && (
                          <span className="text-xs px-1.5 py-0.5 rounded bg-zinc-100 text-zinc-600">{lead.industry}</span>
                        )}
                        {lead.concepts?.length > 0 && (
                          <span className="text-xs text-muted-foreground">概念：{lead.concepts.join("、")}</span>
                        )}
                        <span className="ml-auto text-xs text-muted-foreground">跟随 {lead.followers?.length ?? 0} 只{leadSurprise.length > 0 ? ` · 同概念强势 ${leadSurprise.length} 只` : ""}</span>
                      </div>
                      {/* 跟随标的（涨停次日竞价预期） */}
                      {lead.followers?.length > 0 && (
                        <div className="overflow-x-auto">
                          <table className="w-full text-sm">
                            <thead className="bg-muted/40 text-xs text-muted-foreground">
                              <tr>
                                <th className="px-3 py-2 text-left font-medium">代码</th>
                                <th className="px-3 py-2 text-left font-medium">名称</th>
                                <th className="px-3 py-2 text-center font-medium">关联</th>
                                <th className="px-3 py-2 text-right font-medium">竞价涨幅</th>
                                <th className="px-3 py-2 text-center font-medium">连板</th>
                                <th className="px-3 py-2 text-center font-medium">预期</th>
                                <th className="px-3 py-2 text-right font-medium">超预期幅度</th>
                                <th className="px-3 py-2 text-left font-medium">概念</th>
                              </tr>
                            </thead>
                            <tbody>
                              {lead.followers.map((f: any) => {
                                const fexp = f.auction_expectation || {};
                                const pl = fexp.price_level;
                                const plCls = pl === "超预期" ? "text-red-600 font-semibold" : pl === "符合预期" ? "text-orange-600" : "text-muted-foreground";
                                const surp = fexp.surprise;
                                const surpCls = surp == null ? "text-muted-foreground" : surp >= 0 ? "text-red-600" : "text-green-600";
                                return (
                                  <tr key={f.code} className="border-t">
                                    <td className="px-3 py-1.5 font-mono">{f.code}</td>
                                    <td className="px-3 py-1.5">{f.name}</td>
                                    <td className="px-3 py-1.5 text-center">
                                      <span className={`text-xs px-1.5 py-0.5 rounded ${f.match_type === "概念" ? "bg-blue-50 text-blue-600" : "bg-purple-50 text-purple-600"}`}>{f.match_type}</span>
                                    </td>
                                    <td className="px-3 py-1.5 text-right font-semibold text-red-600">
                                      {f.auction_chg_today != null ? `${f.auction_chg_today > 0 ? "+" : ""}${f.auction_chg_today.toFixed(2)}%` : "-"}
                                    </td>
                                    <td className="px-3 py-1.5 text-center">{(fexp.consec_boards || 0) > 0 ? `${fexp.consec_boards}板` : "-"}</td>
                                    <td className={`px-3 py-1.5 text-center ${plCls}`}>{pl}</td>
                                    <td className={`px-3 py-1.5 text-right font-mono ${surpCls}`}>{surp == null ? "-" : `${surp > 0 ? "+" : ""}${surp.toFixed(1)}`}</td>
                                    <td className="px-3 py-1.5 text-xs text-muted-foreground max-w-[280px] truncate">{(f.concepts || []).join("、")}</td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}
                      {!lead.followers || lead.followers.length === 0 && leadSurprise.length === 0 && (
                        <div className="px-4 py-3 text-sm text-muted-foreground">（暂无同概念/板块的符合/超预期标的）</div>
                      )}
                      {/* 同概念非涨停强势股 */}
                      {leadSurprise.length > 0 && (
                        <div className="border-t bg-orange-50/50">
                          <div className="px-4 py-1.5 text-xs font-medium text-orange-700">同概念竞价强势（未涨停）</div>
                          <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                              <thead className="text-xs text-muted-foreground">
                                <tr>
                                  <th className="px-3 py-1.5 text-left font-medium">代码</th>
                                  <th className="px-3 py-1.5 text-left font-medium">名称</th>
                                  <th className="px-3 py-1.5 text-right font-medium">竞价涨幅</th>
                                  <th className="px-3 py-1.5 text-left font-medium">匹配概念</th>
                                </tr>
                              </thead>
                              <tbody>
                                {leadSurprise.map((item: any) => (
                                  <tr key={item.code} className="border-t hover:bg-orange-50">
                                    <td className="px-3 py-1 font-mono">{item.code}</td>
                                    <td className="px-3 py-1 font-medium">{item.name}</td>
                                    <td className="px-3 py-1 text-right font-semibold text-red-600">+{item.auction_chg?.toFixed(2)}%</td>
                                    <td className="px-3 py-1 text-xs text-orange-600">{(item.matched_yizi_concepts || []).join("、")}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                    </div>
                    );
                  });
                })()
              )}
            </div>
          )}

          {/* Summary stats */}
          {limitUpData && (
            <div className="grid grid-cols-3 gap-4 text-sm">
              <div className="border rounded-lg bg-card p-3 text-center">
                <div className="text-muted-foreground">昨日连板</div>
                <div className="text-xl font-bold">{limitUpData.prev_count}只</div>
              </div>
              <div className="border rounded-lg bg-card p-3 text-center">
                <div className="text-muted-foreground">竞价涨停</div>
                <div className="text-xl font-bold">{limitUpData.today_count}只</div>
              </div>
              <div className="border rounded-lg bg-card p-3 text-center">
                <div className="text-muted-foreground">双涨停</div>
                <div className="text-xl font-bold">{limitUpData.both_count}只</div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
