import { Fragment, useEffect, useRef, useState } from "react";
import { Plus, RefreshCw, Trash2, Edit2, Check, X, CandlestickChart as CandleIcon, Network as NetworkIcon, AlertTriangle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useModalStore } from "../stores/modal";
import { api } from "@/lib/api";
import { SMCChart } from "@/components/charts/SMCChart";
import { CzscChart, type CzscBuyPoint, type CzscBi, type CzscZS, type CzscKline } from "@/components/charts/CzscChart";

interface WatchlistItem {
  code: string;
  name: string;
  price: number;
  change_pct: number;
  cost_price?: number;
  stop_loss?: number | null;
  take_profit?: number | null;
  ma5?: number;
  ma10?: number;
  ma20?: number;
  support?: number;
  resistance?: number;
  note?: string;
  category?: string;
  // 观察股专用：竞价 + 同花顺行业
  auction_price?: number;
  prev_close?: number;
  today_vol?: number;
  prev_vol?: number;
  industry?: string;
  concepts?: string[];
  auction_change_pct?: number;
  auction_vol_ratio?: number | null;
  // 候选池专用：竞价预期
  auction_expectation?: string;
  // 打分模型（非涨停股预期，原竞价超预期五步法）
  score?: {
    framework: string;
    cl: number;
    turnover: number | null;
    turnover_assumed?: boolean;
    vr: number | null;
    zone: string;
    zone_name: string;
    lianban: boolean;
    hub: [number, number];
    sup: number;
    sup_ge?: boolean;
    fail: number;
    gap: number;
    r: number | null;
    r_level: string;
    r_thresholds?: number[];
    mcap?: number | null;
    mcap_tier?: string | null;
    burst?: boolean;
    pos60?: number | null;
    pos_note?: string | null;
    verdict: string;
    action: string;
    rule: string;
    sector_signal?: boolean;
    sector_peers?: number;
    sector_desc?: string;
  } | null;
}





interface PositionData {
  code: string;
  name?: string;
  cost_price?: number;
  stop_loss?: number | null;
  take_profit?: number | null;
  ma5?: number;
  ma10?: number;
  ma20?: number;
  support?: number;
  resistance?: number;
  note?: string;
  category?: string;
}

export function Watchlist() {
  const [items, setItems] = useState<WatchlistItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [newCode, setNewCode] = useState("");
  const [searchResults, setSearchResults] = useState<{code: string; name: string}[]>([]);
  const [editingCode, setEditingCode] = useState<string | null>(null);
  const [editValues, setEditValues] = useState({ cost_price: "", stop_loss: "", take_profit: "" });
  const [editingNoteCode, setEditingNoteCode] = useState<string | null>(null);
  const [editNote, setEditNote] = useState("");
  const editNoteRef = useRef("");
  const openStock = useModalStore((s) => s.open);
  const { t } = useTranslation();
  const [smcStock, setSmcStock] = useState<{ code: string; name: string } | null>(null);
  const [smcData, setSmcData] = useState<any>(null);
  const [smcLoading, setSmcLoading] = useState(false);
  // 打分详情弹窗
  const [scoreDetail, setScoreDetail] = useState<{ code: string; name: string; score: NonNullable<WatchlistItem["score"]> } | null>(null);

  const verdictCls = (verdict: string) =>
    verdict === "强超预期" || verdict === "超预期" ? "text-red-600" :
    verdict === "弱超预期" ? "text-orange-500" :
    verdict === "正常" ? "text-green-600" :
    verdict === "偏强" ? "text-blue-600" :
    verdict === "出货加速" ? "text-red-700" :
    verdict === "放量出清待确认" ? "text-sky-600" :
    verdict === "不及预期" || verdict === "抛压未释放" ? "text-yellow-600" :
    "text-gray-600";

  const fmtSigned = (v: number) => `${v >= 0 ? "+" : ""}${v}`;

  const renderScoreCell = (item: WatchlistItem) =>
    item.score ? (
      <span
        className={`text-xs font-medium cursor-pointer underline decoration-dotted underline-offset-2 hover:opacity-70 ${verdictCls(item.score.verdict)}`}
        onClick={() => setScoreDetail({ code: item.code, name: item.name, score: item.score! })}
        title={`点击查看非涨停股预期细节 · gap ${fmtSigned(item.score.gap)}% · R ${item.score.r ?? "-"}% · ${item.score.zone} ${item.score.zone_name}`}
      >
        {item.score.verdict}
      </span>
    ) : (
      "-"
    );

  // 竞价预期计算（与集合竞价看板一致）
  const calcExpectation = (changePct: number, volRatio: number | null) => {
    if (volRatio == null) return null;
    if (changePct > 3 && volRatio >= 1.5) return { type: "超预期", color: "text-red-600" };
    if (changePct >= -1 && changePct <= 1 && volRatio >= 0.8 && volRatio <= 1.2) return { type: "符合预期", color: "text-green-600" };
    if (changePct < -1 || volRatio < 0.7) return { type: "不及预期", color: "text-yellow-600" };
    return { type: "正常", color: "text-muted-foreground" };
  };
  void calcExpectation; // 预留：Watchlist 暂未接入，保留实现供后续使用

  const openSMC = async (code: string, name: string) => {
    setSmcStock({ code, name });
    setSmcData(null);
    setSmcLoading(true);
    try {
      const r = await api.tools.get<any>(`/smc/${code}`);
      if (r?.ok) setSmcData(r);
    } catch {}
    setSmcLoading(false);
  };

  // 缠论弹窗状态
  const [czscStock, setCzscStock] = useState<{ code: string; name: string } | null>(null);
  const [czscData, setCzscData] = useState<any>(null);
  const [czscLoading, setCzscLoading] = useState(false);
  const [addCategory, setAddCategory] = useState<"observation" | "holding" | "candidate">("observation");

  const openCzsc = async (code: string, name: string) => {
    setCzscStock({ code, name });
    setCzscData(null);
    setCzscLoading(true);
    try {
      const r = await api.tools.get<any>(`/czsc/${code}?with_signals=true&limit=300`);
      if (r?.ok) setCzscData(r);
    } catch {}
    setCzscLoading(false);
  };

  const fetchInFlight = useRef(false);

  /** 通知盯盘工作台等页面：自选池已变更（同页事件 + 跨标签页 storage 广播） */
  const notifyWatchlistChanged = () => {
    try {
      window.dispatchEvent(new CustomEvent("watchlist:changed"));
      localStorage.setItem("watchlist:changed", String(Date.now()));
    } catch {
      /* ignore */
    }
  };

  const fetchData = async () => {
    if (fetchInFlight.current) return;
    fetchInFlight.current = true;
    setLoading(true);
    try {
      const data = await api.tools.get<any>("/expectations");
      const positions = data.positions || [];
      if (positions.length === 0) {
        setItems([]);
        return;
      }
      const codes = positions.map((p: PositionData) => p.code).join(",");
      const priceData = await api.tools.get<any>(`/prices?codes=${codes}`);
      let enriched: WatchlistItem[] = positions.map((p: PositionData) => {
        const priceInfo = priceData.prices?.[p.code]
          || priceData.prices?.[p.code.startsWith("6") ? "sh" + p.code : "sz" + p.code]
          || {};
        // 从 note 中提取竞价预期
        const note = p.note || "";
        const expectationMatch = note.match(/\[竞价预期\]([^\n]*)/);
        const auctionExpectation = expectationMatch ? expectationMatch[1].trim() : "";
        const cleanNote = note.replace(/\[竞价预期\][^\n]*/g, "").trim();
        return {
          code: p.code,
          name: p.name || priceInfo.name || "",
          price: priceInfo.price || 0,
          change_pct: priceInfo.change_pct || 0,
          cost_price: p.cost_price || 0,
          stop_loss: p.stop_loss ?? null,
          take_profit: p.take_profit ?? null,
          ma5: p.ma5,
          ma10: p.ma10,
          ma20: p.ma20,
          support: p.support,
          resistance: p.resistance,
          note: cleanNote,
          category: p.category || "holding",
          auction_expectation: auctionExpectation,
        };
      });
      // 先渲染基础行（代码/名称/价格），避免可选的竞价补全卡住导致整表空白
      setItems(enriched);
      // 观察股 + 候选池 + 持仓股：补充竞价数据 + 同花顺行业（可选，失败/超时不影响基础列表）
      const obsCodes = enriched.filter((i) => i.category === "observation" || i.category === "candidate" || i.category === "holding").map((i) => i.code);
      if (obsCodes.length > 0) {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 8000);
          let aData: any;
          try {
            aData = await api.tools.get<any>(`/watchlist-auction?codes=${obsCodes.join(",")}`, ctrl.signal);
          } finally {
            clearTimeout(timer);
          }
          const a = aData.auction || {};
          enriched = enriched.map((it: WatchlistItem) => {
            if (it.category !== "observation" && it.category !== "candidate" && it.category !== "holding") return it;
            const av = a[it.code] || {};
            const auctionPrice = av.auction_price || 0;
            const prevClose = av.prev_close || 0;
            const todayVol = Math.round(av.today_vol || 0);
            const prevVol = Math.round(av.prev_vol || 0);
            const chg = auctionPrice > 0 && prevClose > 0
              ? (auctionPrice - prevClose) / prevClose * 100
              : 0;
            const ratio = prevVol > 0 ? todayVol / prevVol : null;
            return {
              ...it,
              auction_price: auctionPrice,
              prev_close: prevClose,
              today_vol: todayVol,
              prev_vol: prevVol,
              industry: av.industry || "",
              concepts: av.concepts || [],
              auction_change_pct: chg,
              auction_vol_ratio: ratio,
              score: av.score || null,
            };
          });
          setItems(enriched);
        } catch (e) { /* ignore：竞价补全失败/超时不影响基础列表 */ }
      }
    } catch (e) {
    } finally {
      fetchInFlight.current = false;
      setLoading(false);
    }
  };

  const updateSR = async (code: string) => {
    try {
      const r = await api.tools.post<any>("/expectations/update-support-resistance", { code });
      if (r?.ok) {
        fetchData();
        notifyWatchlistChanged();
      }
    } catch (e) { /* ignore */ }
  };

  const updateSRAll = async () => {
    const codes = items.map((it) => it.code);
    for (const c of codes) {
      try {
        await api.tools.post<any>("/expectations/update-support-resistance", { code: c });
      } catch (e) { /* ignore */ }
    }
    fetchData();
    notifyWatchlistChanged();
  };

  const searchStock = async (q: string) => {
    if (!q.trim()) { setSearchResults([]); return; }
    try {
      const data = await api.tools.get<any>(`/expectations/search?q=${encodeURIComponent(q.trim())}`);
      setSearchResults(data.results || []);
    } catch (e) { /* ignore */ }
  };

  const addStock = async (code?: string) => {
    const input = code || newCode.trim();
    if (!input) return;
    try {
      await api.tools.post<any>("/expectations/add", { code: input, category: addCategory });
      setNewCode("");
      setSearchResults([]);
      setShowAddModal(false);
      fetchData();
      notifyWatchlistChanged();
    } catch (e) { /* ignore */ }
  };

  const removeStock = async (code: string) => {
    try {
      await api.tools.post<any>("/expectations/remove", { code });
      fetchData();
      notifyWatchlistChanged();
    } catch (e) { /* ignore */ }
  };

  const startEdit = (item: WatchlistItem) => {
    setEditingCode(item.code);
    setEditValues({
      cost_price: item.cost_price ? String(item.cost_price) : "",
      stop_loss: item.stop_loss != null ? String(item.stop_loss) : "",
      take_profit: item.take_profit != null ? String(item.take_profit) : "",
    });
  };

  const cancelEdit = () => {
    setEditingCode(null);
    setEditValues({ cost_price: "", stop_loss: "", take_profit: "" });
  };

  const saveEdit = async (code: string) => {
    try {
      await api.tools.post<any>("/expectations/update-prices", {
        code,
        cost_price: parseFloat(editValues.cost_price) || 0,
        stop_loss: editValues.stop_loss ? parseFloat(editValues.stop_loss) : null,
        take_profit: editValues.take_profit ? parseFloat(editValues.take_profit) : null,
      });
      setEditingCode(null);
      fetchData();
      notifyWatchlistChanged();
    } catch (e) { /* ignore */ }
  };

  const startEditNote = (item: WatchlistItem) => {
    setEditingNoteCode(item.code);
    setEditNote(item.note || "");
    editNoteRef.current = item.note || "";
  };

  const cancelEditNote = () => {
    setEditingNoteCode(null);
    setEditNote("");
    editNoteRef.current = "";
  };

  const saveNote = async (code: string) => {
    const note = editNoteRef.current.trim();
    try {
      await api.tools.post<any>("/expectations/update-prices", {
        code,
        note,
      });
      setEditingNoteCode(null);
      fetchData();
      notifyWatchlistChanged();
    } catch (e) { /* ignore */ }
  };

  useEffect(() => {
    fetchData();
    const timer = setInterval(fetchData, 10000);
    return () => clearInterval(timer);
  }, []);

  const observationItems = items.filter((i) => i.category === "observation");
  const candidateItems = items.filter((i) => i.category === "candidate");
  const holdingItems = items.filter((i) => i.category !== "observation" && i.category !== "candidate");

  const handleAdd = (category: "observation" | "holding" | "candidate") => {
    setAddCategory(category);
    setNewCode("");
    setSearchResults([]);
    setShowAddModal(true);
  };

  // 止损价/止盈价 单元格：展示 + 内联编辑 + 触及高亮
  const renderPriceCell = (item: WatchlistItem, field: "stop_loss" | "take_profit") => {
    const val = field === "stop_loss" ? item.stop_loss : item.take_profit;
    const editing = editingCode === item.code;
    if (editing) {
      return (
        <input
          type="number"
          step="0.01"
          value={editValues[field]}
          onChange={(e) => setEditValues({ ...editValues, [field]: e.target.value })}
          className="w-20 px-2 py-1 text-right text-sm border rounded bg-background"
          placeholder="—"
        />
      );
    }
    if (val == null) return <span className="text-muted-foreground">—</span>;
    const triggered =
      item.price > 0 && (field === "stop_loss" ? item.price <= val : item.price >= val);
    const cls = triggered
      ? field === "stop_loss"
        ? "text-red-600 font-semibold"
        : "text-green-600 font-semibold"
      : "";
    const badge = triggered ? (field === "stop_loss" ? "触及" : "达标") : "";
    return (
      <span className={`font-mono ${cls}`}>
        {val.toFixed(2)}
        {badge && (
          <span
            className={`ml-1 text-[10px] px-1 py-0.5 rounded ${
              field === "stop_loss" ? "bg-red-100 text-red-600" : "bg-green-100 text-green-600"
            }`}
          >
            {badge}
          </span>
        )}
      </span>
    );
  };

  const renderStockTable = (title: string, category: "observation" | "holding", rows: WatchlistItem[]) => (
    <div className="border rounded-lg bg-card overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b bg-muted/30">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-semibold">{title}</h2>
          <span className="text-xs text-muted-foreground">({rows.length})</span>
        </div>
        <button
          onClick={() => handleAdd(category)}
          className="flex items-center gap-1.5 px-2.5 py-1 text-sm bg-primary text-primary-foreground rounded-md hover:opacity-90 transition-colors"
        >
          <Plus className="h-4 w-4" />
          {t("watchlist.add")}
        </button>
      </div>
      {rows.length === 0 ? (
        <div className="p-8 text-center text-muted-foreground">
          {category === "observation" ? t("watchlist.observationEmpty") : t("watchlist.holdingEmpty")}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="px-4 py-3 text-left font-medium">{t("watchlist.thCode")}</th>
                <th className="px-4 py-3 text-left font-medium">{t("watchlist.thName")}</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thPrice")}</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thChange")}</th>
                <th className="px-4 py-3 text-right font-medium">成本价</th>
                <th className="px-4 py-3 text-right font-medium">止损价</th>
                <th className="px-4 py-3 text-right font-medium">止盈价</th>
                <th className="px-4 py-3 text-right font-medium">盈亏</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thAuctionChange")}</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thAuctionVol")}</th>
                <th className="px-4 py-3 text-right font-medium">打分</th>
                <th className="px-4 py-3 text-left font-medium">备注</th>
                <th className="px-4 py-3 text-center font-medium">{t("watchlist.thAction")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => {
                const isEditing = editingCode === item.code;
                const pnlPct = item.cost_price && item.cost_price > 0 && item.price > 0
                  ? ((item.price - item.cost_price) / item.cost_price * 100)
                  : null;
                return (
                  <tr key={item.code} className="border-t hover:bg-muted/30 transition-colors">
                    <td className="px-4 py-3 font-mono cursor-pointer hover:text-primary" onClick={() => openStock(item.code)}>{item.code}</td>
                    <td className="px-4 py-3">{item.name}</td>
                    <td className={`px-4 py-3 text-right font-medium ${item.change_pct >= 0 ? "text-red-600" : "text-green-600"}`}>
                      {item.price.toFixed(2)}
                    </td>
                    <td className={`px-4 py-3 text-right ${item.change_pct >= 0 ? "text-red-600" : "text-green-600"}`}>
                      {item.change_pct >= 0 ? "+" : ""}{item.change_pct.toFixed(2)}%
                    </td>
                    <td className="px-4 py-3 text-right">
                      {isEditing ? (
                        <input
                          type="number"
                          step="0.01"
                          value={editValues.cost_price}
                          onChange={(e) => setEditValues({ ...editValues, cost_price: e.target.value })}
                          className="w-20 px-2 py-1 text-right text-sm border rounded bg-background"
                        />
                      ) : (
                        <span className="font-mono">{item.cost_price ? item.cost_price.toFixed(2) : "-"}</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {renderPriceCell(item, "stop_loss")}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {renderPriceCell(item, "take_profit")}
                    </td>
                    <td className={`px-4 py-3 text-right font-medium ${pnlPct == null ? "text-muted-foreground" : pnlPct >= 0 ? "text-red-600" : "text-green-600"}`}>
                      {pnlPct != null ? `${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(2)}%` : "-"}
                    </td>
                    <td className={`px-4 py-3 text-right font-medium ${(item.auction_change_pct || 0) >= 0 ? "text-red-600" : "text-green-600"}`}>
                      {item.auction_change_pct ? `${item.auction_change_pct >= 0 ? "+" : ""}${item.auction_change_pct.toFixed(2)}%` : "-"}
                    </td>
                    <td className="px-4 py-3 text-right font-mono">
                      {item.today_vol ? item.today_vol.toLocaleString() : "-"}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {renderScoreCell(item)}
                    </td>
                    <td className="px-4 py-3 text-left">
                      {editingNoteCode === item.code ? (
                        <input
                          autoFocus
                          type="text"
                          value={editNote}
                          onChange={(e) => { setEditNote(e.target.value); editNoteRef.current = e.target.value; }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") saveNote(item.code);
                            if (e.key === "Escape") cancelEditNote();
                          }}
                          onBlur={() => saveNote(item.code)}
                          className="w-48 px-2 py-1 text-sm border rounded bg-background"
                          placeholder="输入备注"
                        />
                      ) : (
                        <span
                          className={`cursor-pointer ${item.note ? "" : "text-muted-foreground"}`}
                          onClick={() => startEditNote(item)}
                          title="点击编辑备注"
                        >
                          {item.note || "添加备注"}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-center">
                      {isEditing ? (
                        <div className="flex items-center justify-center gap-1">
                          <button
                            onClick={() => saveEdit(item.code)}
                            className="p-1 text-green-600 hover:bg-green-100 rounded transition-colors"
                            title={t("watchlist.save")}
                          >
                            <Check className="h-4 w-4" />
                          </button>
                          <button
                            onClick={cancelEdit}
                            className="p-1 text-muted-foreground hover:bg-muted rounded transition-colors"
                            title={t("watchlist.cancel")}
                          >
                            <X className="h-4 w-4" />
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center justify-center gap-1">
                          <button
                            onClick={() => openSMC(item.code, item.name)}
                            className="p-1 text-muted-foreground hover:text-purple-600 rounded transition-colors"
                            title="SMC结构图"
                          >
                            <CandleIcon className="h-4 w-4" />
                          </button>
                          <button
                            onClick={() => openCzsc(item.code, item.name)}
                            className="p-1 text-muted-foreground hover:text-indigo-600 rounded transition-colors"
                            title="缠论结构图（笔/中枢/买卖点）"
                          >
                            <NetworkIcon className="h-4 w-4" />
                          </button>
                          <button
                            onClick={() => updateSR(item.code)}
                            className="p-1 text-muted-foreground hover:text-purple-600 rounded transition-colors"
                            title="计算支撑/压力位写入备注"
                          >
                            <CandleIcon className="h-4 w-4" />
                          </button>
                          <button
                            onClick={() => startEdit(item)}
                            className="p-1 text-muted-foreground hover:text-blue-600 rounded transition-colors"
                            title={t("watchlist.edit")}
                          >
                            <Edit2 className="h-4 w-4" />
                          </button>
                          <button
                            onClick={() => removeStock(item.code)}
                            className="p-1 text-muted-foreground hover:text-red-600 rounded transition-colors"
                            title={t("watchlist.delete")}
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );

  const renderObservationTable = (title: string, rows: WatchlistItem[]) => (
    <div className="border rounded-lg bg-card overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b bg-muted/30">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-semibold">{title}</h2>
          <span className="text-xs text-muted-foreground">({rows.length})</span>
        </div>
        <button
          onClick={() => handleAdd("observation")}
          className="flex items-center gap-1.5 px-2.5 py-1 text-sm bg-primary text-primary-foreground rounded-md hover:opacity-90 transition-colors"
        >
          <Plus className="h-4 w-4" />
          {t("watchlist.add")}
        </button>
      </div>
      {rows.length === 0 ? (
        <div className="p-8 text-center text-muted-foreground">
          {t("watchlist.observationEmpty")}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="px-4 py-3 text-left font-medium">{t("watchlist.thCode")}</th>
                <th className="px-4 py-3 text-left font-medium">{t("watchlist.thName")}</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thPrice")}</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thChange")}</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thAuctionChange")}</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thAuctionVol")}</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thAuctionRatio")}</th>
                <th className="px-4 py-3 text-right font-medium">打分</th>
                <th className="px-4 py-3 text-left font-medium">{t("watchlist.thIndustry")}</th>
                <th className="px-4 py-3 text-left font-medium">{t("watchlist.thConcept")}</th>
                <th className="px-4 py-3 text-left font-medium">备注</th>
                <th className="px-4 py-3 text-center font-medium">{t("watchlist.thAction")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => {
                const aucChg = item.auction_change_pct || 0;
                return (
                  <tr key={item.code} className="border-t hover:bg-muted/30 transition-colors">
                    <td className="px-4 py-3 font-mono cursor-pointer hover:text-primary" onClick={() => openStock(item.code)}>{item.code}</td>
                    <td className="px-4 py-3">{item.name}</td>
                    <td className={`px-4 py-3 text-right font-medium ${item.change_pct >= 0 ? "text-red-600" : "text-green-600"}`}>
                      {item.price.toFixed(2)}
                    </td>
                    <td className={`px-4 py-3 text-right ${item.change_pct >= 0 ? "text-red-600" : "text-green-600"}`}>
                      {item.change_pct >= 0 ? "+" : ""}{item.change_pct.toFixed(2)}%
                    </td>
                    <td className={`px-4 py-3 text-right font-medium ${aucChg >= 0 ? "text-red-600" : "text-green-600"}`}>
                      {item.auction_change_pct ? (aucChg >= 0 ? "+" : "") + aucChg.toFixed(2) + "%" : "-"}
                    </td>
                    <td className="px-4 py-3 text-right font-mono">
                      {item.today_vol ? item.today_vol.toLocaleString() : "-"}
                    </td>
                    <td className="px-4 py-3 text-right font-mono">
                      {item.auction_vol_ratio != null ? item.auction_vol_ratio.toFixed(2) : "-"}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {renderScoreCell(item)}
                    </td>
                    <td className="px-4 py-3">{item.industry || "-"}</td>
                    <td className="px-4 py-3 max-w-[280px]">
                      {item.concepts && item.concepts.length > 0 ? (
                        <span
                          className="text-xs text-foreground/80 leading-relaxed"
                          title={item.concepts.join("、")}
                        >
                          {item.concepts.slice(0, 4).join("、")}
                          {item.concepts.length > 4 ? ` +${item.concepts.length - 4}` : ""}
                        </span>
                      ) : (
                        "-"
                      )}
                    </td>
                    <td className="px-4 py-3 text-left">
                      {editingNoteCode === item.code ? (
                        <input
                          autoFocus
                          type="text"
                          value={editNote}
                          onChange={(e) => { setEditNote(e.target.value); editNoteRef.current = e.target.value; }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") saveNote(item.code);
                            if (e.key === "Escape") cancelEditNote();
                          }}
                          onBlur={() => saveNote(item.code)}
                          className="w-48 px-2 py-1 text-sm border rounded bg-background"
                          placeholder="输入备注"
                        />
                      ) : (
                        <span
                          className={`cursor-pointer ${item.note ? "" : "text-muted-foreground"}`}
                          onClick={() => startEditNote(item)}
                          title="点击编辑备注"
                        >
                          {item.note || "添加备注"}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-center">
                      <div className="flex items-center justify-center gap-1">
                        <button
                          onClick={() => openSMC(item.code, item.name)}
                          className="p-1 text-muted-foreground hover:text-purple-600 rounded transition-colors"
                          title="SMC结构图"
                        >
                          <CandleIcon className="h-4 w-4" />
                        </button>
                        <button
                          onClick={() => openCzsc(item.code, item.name)}
                          className="p-1 text-muted-foreground hover:text-indigo-600 rounded transition-colors"
                          title="缠论结构图（笔/中枢/买卖点）"
                        >
                          <NetworkIcon className="h-4 w-4" />
                        </button>
                        <button
                          onClick={() => removeStock(item.code)}
                          className="p-1 text-muted-foreground hover:text-red-600 rounded transition-colors"
                          title={t("watchlist.delete")}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );

  const renderCandidateTable = (title: string, rows: WatchlistItem[]) => (
    <div className="border rounded-lg bg-card overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b bg-muted/30">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-semibold">{title}</h2>
          <span className="text-xs text-muted-foreground">({rows.length})</span>
        </div>
        <button
          onClick={() => handleAdd("candidate")}
          className="flex items-center gap-1.5 px-2.5 py-1 text-sm bg-primary text-primary-foreground rounded-md hover:opacity-90 transition-colors"
        >
          <Plus className="h-4 w-4" />
          {t("watchlist.add")}
        </button>
      </div>
      {rows.length === 0 ? (
        <div className="p-8 text-center text-muted-foreground">
          候选池为空
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="px-4 py-3 text-left font-medium">{t("watchlist.thCode")}</th>
                <th className="px-4 py-3 text-left font-medium">{t("watchlist.thName")}</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thPrice")}</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thChange")}</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thAuctionChange")}</th>
                <th className="px-4 py-3 text-right font-medium">{t("watchlist.thAuctionVol")}</th>
                <th className="px-4 py-3 text-right font-medium">打分</th>
                <th className="px-4 py-3 text-left font-medium">{t("watchlist.thIndustry")}</th>
                <th className="px-4 py-3 text-left font-medium">{t("watchlist.thConcept")}</th>
                <th className="px-4 py-3 text-left font-medium">备注</th>
                <th className="px-4 py-3 text-center font-medium">{t("watchlist.thAction")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => {
                const aucChg = item.auction_change_pct || 0;
                return (
                  <tr key={item.code} className="border-t hover:bg-muted/30 transition-colors">
                    <td className="px-4 py-3 font-mono cursor-pointer hover:text-primary" onClick={() => openStock(item.code)}>{item.code}</td>
                    <td className="px-4 py-3">{item.name}</td>
                    <td className={`px-4 py-3 text-right font-medium ${item.change_pct >= 0 ? "text-red-600" : "text-green-600"}`}>
                      {item.price.toFixed(2)}
                    </td>
                    <td className={`px-4 py-3 text-right ${item.change_pct >= 0 ? "text-red-600" : "text-green-600"}`}>
                      {item.change_pct >= 0 ? "+" : ""}{item.change_pct.toFixed(2)}%
                    </td>
                    <td className={`px-4 py-3 text-right font-medium ${aucChg >= 0 ? "text-red-600" : "text-green-600"}`}>
                      {item.auction_change_pct ? (aucChg >= 0 ? "+" : "") + aucChg.toFixed(2) + "%" : "-"}
                    </td>
                    <td className="px-4 py-3 text-right font-mono">
                      {item.today_vol ? item.today_vol.toLocaleString() : "-"}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {renderScoreCell(item)}
                    </td>
                    <td className="px-4 py-3">{item.industry || "-"}</td>
                    <td className="px-4 py-3 max-w-[280px]">
                      {item.concepts && item.concepts.length > 0 ? (
                        <span
                          className="text-xs text-foreground/80 leading-relaxed"
                          title={item.concepts.join("、")}
                        >
                          {item.concepts.slice(0, 4).join("、")}
                          {item.concepts.length > 4 ? ` +${item.concepts.length - 4}` : ""}
                        </span>
                      ) : (
                        "-"
                      )}
                    </td>
                    <td className="px-4 py-3 text-left">
                      {editingNoteCode === item.code ? (
                        <input
                          autoFocus
                          type="text"
                          value={editNote}
                          onChange={(e) => { setEditNote(e.target.value); editNoteRef.current = e.target.value; }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") saveNote(item.code);
                            if (e.key === "Escape") cancelEditNote();
                          }}
                          onBlur={() => saveNote(item.code)}
                          className="w-48 px-2 py-1 text-sm border rounded bg-background"
                          placeholder="输入备注"
                        />
                      ) : (
                        <span
                          className={`cursor-pointer ${item.note ? "" : "text-muted-foreground"}`}
                          onClick={() => startEditNote(item)}
                          title="点击编辑备注"
                        >
                          {item.note || "添加备注"}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-center">
                      <div className="flex items-center justify-center gap-1">
                        <button
                          onClick={() => openSMC(item.code, item.name)}
                          className="p-1 text-muted-foreground hover:text-purple-600 rounded transition-colors"
                          title="SMC结构图"
                        >
                          <CandleIcon className="h-4 w-4" />
                        </button>
                        <button
                          onClick={() => openCzsc(item.code, item.name)}
                          className="p-1 text-muted-foreground hover:text-indigo-600 rounded transition-colors"
                          title="缠论结构图（笔/中枢/买卖点）"
                        >
                          <NetworkIcon className="h-4 w-4" />
                        </button>
                        <button
                          onClick={() => removeStock(item.code)}
                          className="p-1 text-muted-foreground hover:text-red-600 rounded transition-colors"
                          title={t("watchlist.delete")}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">{t("watchlist.title")}</h1>
          <p className="text-sm text-muted-foreground mt-1">{t("watchlist.subtitle")}</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={fetchData}
            disabled={loading}
            className="flex items-center gap-2 px-3 py-1.5 text-sm border rounded-md hover:bg-muted transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            {t("watchlist.refresh")}
          </button>
          <button
            onClick={updateSRAll}
            className="flex items-center gap-2 px-3 py-1.5 text-sm border rounded-md hover:bg-muted transition-colors"
          >
            <CandleIcon className="h-4 w-4" />
            更新支撑/压力
          </button>
        </div>
      </div>

      {renderObservationTable(t("watchlist.observationTitle"), observationItems)}
      {renderCandidateTable("候选池", candidateItems)}
      {renderStockTable(t("watchlist.holdingTitle"), "holding", holdingItems)}

      {/* 添加自选股弹窗 */}
      {showAddModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setShowAddModal(false)}>
          <div className="bg-card rounded-lg p-6 w-96 shadow-lg" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-semibold mb-4">{t("watchlist.addStockTitle")}</h3>
            <div className="flex gap-2 mb-3">
              <button
                onClick={() => setAddCategory("observation")}
                className={`flex-1 px-3 py-1.5 text-sm rounded-md border transition-colors ${addCategory === "observation" ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}
              >
                观察股
              </button>
              <button
                onClick={() => setAddCategory("candidate")}
                className={`flex-1 px-3 py-1.5 text-sm rounded-md border transition-colors ${addCategory === "candidate" ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}
              >
                候选池
              </button>
              <button
                onClick={() => setAddCategory("holding")}
                className={`flex-1 px-3 py-1.5 text-sm rounded-md border transition-colors ${addCategory === "holding" ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}
              >
                持仓股
              </button>
            </div>
            <input
              autoFocus
              value={newCode}
              onChange={(e) => { setNewCode(e.target.value); searchStock(e.target.value); }}
              onKeyDown={(e) => { if (e.key === "Enter") addStock(); if (e.key === "Escape") setShowAddModal(false); }}
              placeholder={t("watchlist.searchPlaceholder")}
              className="w-full border rounded-md px-3 py-2 text-sm"
            />
            {searchResults.length > 0 && (
              <div className="mt-2 border rounded-md max-h-48 overflow-y-auto">
                {searchResults.map((r) => (
                  <button
                    key={r.code}
                    onClick={() => addStock(r.code)}
                    className="w-full px-3 py-2 text-left text-sm hover:bg-muted flex justify-between items-center"
                  >
                    <span className="font-mono text-muted-foreground">{r.code}</span>
                    <span>{r.name}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="flex justify-end gap-2 mt-4">
              <button
                onClick={() => setShowAddModal(false)}
                className="px-4 py-2 text-sm border rounded-md hover:bg-muted"
              >
                {t("watchlist.cancel")}
              </button>
              <button
                onClick={() => addStock()}
                className="px-4 py-2 text-sm bg-primary text-primary-foreground rounded-md hover:opacity-90"
              >
                {t("watchlist.add")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SMC结构图弹窗 */}
      {smcStock && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-card rounded-lg shadow-xl max-w-4xl w-full max-h-[90vh] overflow-hidden">
            <div className="px-6 py-4 border-b flex items-center justify-between">
              <div>
                <h3 className="text-lg font-semibold">{smcStock.name} ({smcStock.code})</h3>
                <p className="text-sm text-muted-foreground">SMC结构图</p>
              </div>
              <button onClick={() => setSmcStock(null)} className="p-1 hover:bg-muted rounded">
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="p-4">
              {/* 图例 */}
              <div className="flex flex-wrap gap-3 mb-3 text-xs text-muted-foreground">
                <span className="flex items-center gap-1"><span className="inline-block w-0 h-0 border-l-4 border-r-4 border-b-6 border-l-transparent border-r-transparent border-b-green-500" />BOS多(结构突破)</span>
                <span className="flex items-center gap-1"><span className="inline-block w-0 h-0 border-l-4 border-r-4 border-t-6 border-l-transparent border-r-transparent border-t-red-500" />BOS空</span>
                <span className="flex items-center gap-1"><span className="inline-block w-2 h-2 rotate-45 bg-blue-500" />流动性扫盘</span>
                <span className="flex items-center gap-1"><span className="inline-block w-3 h-2 bg-blue-500/20 border border-blue-500" />FVG(公允缺口)</span>
                <span className="flex items-center gap-1"><span className="inline-block w-3 h-2 bg-purple-500/20 border border-purple-500 border-dashed" />OB(订单块)</span>
                <span className="flex items-center gap-1"><span className="inline-block w-3 h-2 bg-amber-500/20 border border-amber-500 border-dotted" />OTE(最优入场区)</span>
              </div>
              {smcLoading ? (
                <div className="h-96 flex items-center justify-center text-muted-foreground">加载中...</div>
              ) : smcData?.klines ? (
                <SMCChart
                  klines={smcData.klines}
                  signals={smcData.signals || []}
                  sweeps={smcData.sweeps || []}
                  fvg_zones={smcData.fvg_zones || []}
                  ob_zones={smcData.ob_zones || []}
                  ote_zones={smcData.ote_zones || []}
                  height={400}
                />
              ) : (
                <div className="h-96 flex items-center justify-center text-muted-foreground">暂无图表数据</div>
              )}
              {/* 分析建议 */}
              {smcData?.analysis && (
                <div className="mt-3 p-3 bg-muted/30 rounded-lg text-sm">
                  <div className="flex items-center gap-4 mb-2 text-xs text-muted-foreground flex-wrap">
                    <span>日期: {smcData.analysis.date}</span>
                    <span>价格: {smcData.analysis.price}</span>
                    <span>趋势: {smcData.analysis.trend > 0 ? "上升" : smcData.analysis.trend < 0 ? "下降" : "震荡"}</span>
                    <span>MA20: {smcData.analysis.ma20}</span>
                    <span>MA60: {smcData.analysis.ma60}</span>
                    <span>RSI: {smcData.analysis.rsi}</span>
                  </div>
                  <div className="space-y-1 mb-2">
                    {smcData.analysis.points?.map((p: string, i: number) => (
                      <div key={i} className="flex items-start gap-1.5">
                        <span className="w-1 h-1 rounded-full bg-primary mt-1.5 shrink-0" />
                        <span>{p}</span>
                      </div>
                    ))}
                  </div>
                  <div className="font-medium text-primary">
                    建议: {smcData.analysis.suggestion}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 缠论结构图弹窗 */}
      {czscStock && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setCzscStock(null)}>
          <div className="bg-card rounded-lg shadow-xl max-w-5xl w-full max-h-[90vh] overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <div className="px-6 py-4 border-b flex items-center justify-between flex-wrap gap-2">
              <div>
                <h3 className="text-lg font-semibold flex items-center gap-2">
                  <NetworkIcon className="h-4 w-4 text-indigo-500" />
                  {czscStock.name} ({czscStock.code})
                </h3>
                <p className="text-sm text-muted-foreground">缠论结构分析 · 笔 / 中枢 / 买卖点</p>
              </div>
              <button onClick={() => setCzscStock(null)} className="p-1 hover:bg-muted rounded">
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="p-4 space-y-4 overflow-y-auto" style={{ maxHeight: "calc(90vh - 72px)" }}>
              {/* 图例 */}
              <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
                <span className="flex items-center gap-1"><span className="inline-block w-5 h-0.5 bg-green-600" />向上笔</span>
                <span className="flex items-center gap-1"><span className="inline-block w-5 h-0.5 bg-red-600" />向下笔</span>
                <span className="flex items-center gap-1"><span className="inline-block w-5 h-3 bg-indigo-500/20 border border-indigo-500 border-dashed" />中枢</span>
                <span className="flex items-center gap-1"><span className="inline-block w-0 h-0 border-l-4 border-r-4 border-b-6 border-l-transparent border-r-transparent border-b-green-600" />买点</span>
              </div>

              {/* 评分 + 买点标签 */}
              {czscData && (
                <div className="flex items-center gap-4 flex-wrap">
                  {typeof czscData.score === "number" && (
                    <div className="flex items-baseline gap-1 px-3 py-1.5 rounded-lg border bg-indigo-500/10">
                      <span className="text-xs text-muted-foreground">缠论评分</span>
                      <span className="text-2xl font-bold text-indigo-700">{czscData.score}</span>
                      <span className="text-xs text-muted-foreground">/ 100</span>
                    </div>
                  )}
                  {czscData.buy_point_info?.buy_points?.length > 0 && (
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs text-muted-foreground">买点:</span>
                      {(czscData.buy_point_info.buy_points as string[]).map((b, i) => {
                        const high = b.includes("高位");
                        const cls = high
                          ? "px-2 py-0.5 text-xs bg-amber-500/15 text-amber-700 rounded border border-amber-500/40 font-medium"
                          : "px-2 py-0.5 text-xs bg-green-500/15 text-green-700 rounded border border-green-500/30 font-medium";
                        return <span key={i} className={cls}>{b}</span>;
                      })}
                    </div>
                  )}
                  {czscData.safe_to_buy === false && czscData.zg > 0 && (
                    <div className="px-3 py-1.5 rounded-lg border bg-amber-500/10 border-amber-500/30 flex items-center gap-2">
                      <AlertTriangle className="h-4 w-4 text-amber-600" />
                      <span className="text-xs text-amber-700 font-medium">
                        价格脱离中枢安全区 · 上限 {(czscData.safe_price_max ?? 0).toFixed(2)}
                      </span>
                    </div>
                  )}
                  {czscData.buy_point_info && (
                    <div className="text-xs text-muted-foreground flex gap-3 flex-wrap">
                      <span>笔数: <strong className="text-foreground">{czscData.buy_point_info.bi_count}</strong></span>
                      <span>中枢: <strong className="text-foreground">{czscData.buy_point_info.zs_count}</strong></span>
                      <span>
                        方向: {
                          czscData.buy_point_info.last_bi_dir === "up" ? <strong className="text-green-600">↑向上</strong> :
                          czscData.buy_point_info.last_bi_dir === "down" ? <strong className="text-red-600">↓向下</strong> :
                          <strong className="text-foreground">-</strong>
                        }
                      </span>
                      <span>
                        位置: {
                          czscData.buy_point_info.in_zs ? <span className="text-indigo-700">中枢内</span> :
                          czscData.buy_point_info.zs_range ? (
                            (czscData.analysis?.price ?? 0) > czscData.buy_point_info.zs_range[1]
                              ? (czscData.safe_to_buy === false
                                  ? <span className="text-amber-600 font-medium">中枢上方（高位）</span>
                                  : <span className="text-green-600">中枢上方（三买区）</span>)
                              : <span className="text-red-600">中枢下方</span>
                          ) : <span className="text-muted-foreground">未形成中枢</span>
                        }
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* 图表 */}
              {czscLoading ? (
                <div className="h-96 flex items-center justify-center text-muted-foreground">加载中...</div>
              ) : czscData?.klines ? (
                (() => {
                  const buyPoints: CzscBuyPoint[] = [];
                  const bis: CzscBi[] = czscData.bis || [];
                  // 优先用后端返回的真实买卖点坐标 (落在真实摆动位)
                  const marks = czscData.buy_point_info?.buy_point_marks as
                    | { label: string; date: string; price: number; kind: string; live?: boolean }[]
                    | undefined;
                  if (marks && marks.length > 0) {
                    for (const m of marks) {
                      buyPoints.push({ date: m.date, type: m.label, price: m.price, live: m.live });
                    }
                  } else {
                    // 回退: 旧逻辑 (画在最后一笔端点)
                    const buyTypes: string[] = czscData.buy_point_info?.buy_points || [];
                    const lastBi = bis[bis.length - 1];
                    if (lastBi && buyTypes.length > 0) {
                      for (const t of buyTypes) {
                        const isBuy = /买/.test(t);
                        buyPoints.push({
                          date: lastBi.edt,
                          type: t,
                          price: isBuy ? lastBi.low : lastBi.high,
                        });
                      }
                    }
                  }
                  return (
                    <CzscChart
                      klines={czscData.klines as CzscKline[]}
                      bis={bis}
                      zsList={(czscData.zs_list || []) as CzscZS[]}
                      buyPoints={buyPoints}
                      height={420}
                    />
                  );
                })()
              ) : (
                <div className="h-96 flex items-center justify-center text-muted-foreground">暂无缠论数据</div>
              )}

              {/* 分析建议 */}
              {czscData?.analysis && (
                <div className="mt-2 p-3 bg-muted/30 rounded-lg text-sm">
                  <div className="flex items-center gap-4 mb-2 text-xs text-muted-foreground flex-wrap">
                    <span>日期: {czscData.analysis.date}</span>
                    <span>收盘价: <strong className="text-foreground">{Number(czscData.analysis.price).toFixed(2)}</strong></span>
                  </div>
                  <div className="space-y-1 mb-2">
                    {(czscData.analysis.points || []).map((p: string, i: number) => (
                      <div key={i} className="flex items-start gap-1.5">
                        <span className="w-1 h-1 rounded-full bg-primary mt-1.5 shrink-0" />
                        <span>{p}</span>
                      </div>
                    ))}
                  </div>
                  <div className="font-medium text-primary">
                    {czscData.analysis.suggestion}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      {/* 打分细节弹窗（竞价超预期五步法） */}
      {scoreDetail && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setScoreDetail(null)}>
          <div className="bg-card rounded-lg shadow-xl max-w-lg w-full max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="px-6 py-4 border-b flex items-center justify-between">
              <div>
                <h3 className="text-lg font-semibold">{scoreDetail.name} ({scoreDetail.code})</h3>
                <p className="text-sm text-muted-foreground">打分细节 · 非涨停股预期</p>
              </div>
              <button onClick={() => setScoreDetail(null)} className="p-1 hover:bg-muted rounded">
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="p-6 space-y-5 text-sm">
              {/* 最终判定 */}
              <div className="flex items-center justify-between p-4 rounded-lg border bg-muted/30">
                <div>
                  <div className="text-xs text-muted-foreground mb-1">量价交叉判定</div>
                  <div className={`text-xl font-bold ${verdictCls(scoreDetail.score.verdict)}`}>
                    {scoreDetail.score.verdict}
                  </div>
                  <div className="text-xs text-muted-foreground mt-1">{scoreDetail.score.action}</div>
                </div>
                <div className="text-right text-xs font-mono space-y-1">
                  <div>
                    gap <span className="text-foreground font-semibold">{fmtSigned(scoreDetail.score.gap)}%</span>
                  </div>
                  <div>
                    R <span className="text-foreground font-semibold">{scoreDetail.score.r ?? "-"}%</span>
                    <span className="text-muted-foreground"> · {scoreDetail.score.r_level}</span>
                  </div>
                  <div className="text-muted-foreground">
                    {scoreDetail.score.zone} {scoreDetail.score.zone_name}
                    {scoreDetail.score.lianban ? " · 连板" : ""}
                  </div>
                </div>
              </div>

              {/* Step 1：昨日三个指标 */}
              <div className="rounded-lg border p-4">
                <div className="font-medium mb-2">Step 1 · 昨日三个指标</div>
                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="rounded bg-muted/40 p-2">
                    <div className="text-xs text-muted-foreground">CL 收盘位置</div>
                    <div className="font-mono font-semibold">{scoreDetail.score.cl}%</div>
                  </div>
                  <div className="rounded bg-muted/40 p-2">
                    <div className="text-xs text-muted-foreground">T 换手率</div>
                    <div className="font-mono font-semibold">
                      {scoreDetail.score.turnover != null ? `${scoreDetail.score.turnover}%` : "缺失"}
                    </div>
                  </div>
                  <div className="rounded bg-muted/40 p-2">
                    <div className="text-xs text-muted-foreground">VR 量比</div>
                    <div className="font-mono font-semibold">{scoreDetail.score.vr ?? "-"}</div>
                  </div>
                </div>
                <div className="text-xs text-muted-foreground mt-2">
                  CL=(收−低)/(高−低) 决定隔夜抛压；T=成交量/流通股本
                  {scoreDetail.score.turnover_assumed ? "（换手缺失，按中位 10% 假设定档）" : ""}
                  ；VR&gt;3 为异动
                </div>
              </div>

              {/* Step 2：形态档 3×3 */}
              <div className="rounded-lg border p-4">
                <div className="flex items-center justify-between mb-2">
                  <span className="font-medium">Step 2 · 形态档（CL × 换手率）</span>
                  <span className="text-xs px-2 py-0.5 rounded bg-primary/10 text-primary font-mono">
                    {scoreDetail.score.zone} {scoreDetail.score.zone_name}
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1 text-xs">
                  <div />
                  <div className="text-center text-muted-foreground">T&lt;5%</div>
                  <div className="text-center text-muted-foreground">T 5~15%</div>
                  <div className="text-center text-muted-foreground">T&gt;15%</div>
                  {([
                    ["CL≥70%", ["S1", "S2", "S3"]],
                    ["30~70%", ["S4", "S5", "S6"]],
                    ["CL<30%", ["S7", "S8", "S9"]],
                  ] as const).map(([rowLabel, zones]) => (
                    <Fragment key={rowLabel}>
                      <div className="text-muted-foreground self-center">{rowLabel}</div>
                      {zones.map((z) => (
                        <div
                          key={z}
                          className={`text-center rounded py-1 ${
                            z === scoreDetail.score.zone
                              ? "bg-primary text-primary-foreground font-semibold"
                              : "bg-muted/40 text-muted-foreground"
                          }`}
                        >
                          {z}
                        </div>
                      ))}
                    </Fragment>
                  ))}
                </div>
              </div>

              {/* Step 2.5：位置修正（60日区间位置，T-1 口径） */}
              {scoreDetail.score.pos60 != null && (
                <div className="rounded-lg border p-4">
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-medium">位置修正 · 近60日区间位置</span>
                    <span className="text-xs px-2 py-0.5 rounded bg-primary/10 text-primary font-mono">
                      {scoreDetail.score.pos60.toFixed(0)}%
                      {scoreDetail.score.pos60 < 20 ? " 低位" : scoreDetail.score.pos60 > 80 ? " 高位" : " 中位"}
                    </span>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {scoreDetail.score.pos_note || "位置为判词的交互项：高位放量偏派发、低位弱判词更危险"}
                  </div>
                </div>
              )}

              {/* Step 3：预期中枢 */}
              <div className="rounded-lg border p-4">
                <div className="font-medium mb-2">Step 3 · 预期中枢</div>
                <div className="space-y-1.5 text-xs font-mono">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">预期中枢</span>
                    <span>[{fmtSigned(scoreDetail.score.hub[0])}%, {fmtSigned(scoreDetail.score.hub[1])}%]</span>
                  </div>
                  <div className="flex justify-between text-red-600">
                    <span className="text-muted-foreground">超预期线</span>
                    <span>{scoreDetail.score.sup_ge ? "≥" : ">"} {fmtSigned(scoreDetail.score.sup)}%</span>
                  </div>
                  <div className="flex justify-between text-yellow-600">
                    <span className="text-muted-foreground">不及线</span>
                    <span>&lt; {fmtSigned(scoreDetail.score.fail)}%</span>
                  </div>
                  <div className="flex justify-between border-t pt-1.5">
                    <span className="text-muted-foreground">实际 gap</span>
                    <span className={`font-semibold ${verdictCls(scoreDetail.score.verdict)}`}>
                      {fmtSigned(scoreDetail.score.gap)}%
                    </span>
                  </div>
                </div>
              </div>

              {/* Step 4：竞价量能比 R */}
              <div className="rounded-lg border p-4">
                <div className="flex items-center justify-between mb-2">
                  <span className="font-medium">Step 4 · 竞价量能比 R</span>
                  <span className="text-xs px-2 py-0.5 rounded bg-primary/10 text-primary font-mono">
                    {scoreDetail.score.r != null ? `${scoreDetail.score.r}%` : "无数据"} · {scoreDetail.score.r_level}
                  </span>
                </div>
                <div className="font-mono text-xs bg-muted/40 rounded px-3 py-2">
                  R = 竞价成交量 / 昨日全天成交量 × 100%
                </div>
                <div className="text-xs text-muted-foreground mt-2">
                  &lt;3% 缩量 · 3~5% 正常 · 5~8% 放量 · &gt;8% 巨量
                  {scoreDetail.score.zone === "S1" ? "（S1 低换手强势基数小，抢筹线上浮至 9%）" : ""}
                </div>
              </div>

              {/* Step 5：量价交叉判定 */}
              <div className="rounded-lg border p-4">
                <div className="font-medium mb-2">Step 5 · 量价交叉判定</div>
                <div className="text-muted-foreground">{scoreDetail.score.rule}</div>
                <div className="mt-2 pt-2 border-t flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">动作</span>
                  <span className={`font-medium ${verdictCls(scoreDetail.score.verdict)}`}>
                    {scoreDetail.score.action}
                  </span>
                </div>
              </div>

              {/* Step 6：联动校验 */}
              <div className="rounded-lg border p-4">
                <div className="font-medium mb-1">Step 6 · 联动校验（自选池同板块）</div>
                <div className="text-xs text-muted-foreground">
                  {scoreDetail.score.sector_desc || "无行业归属 → 按个股噪音处理"}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
