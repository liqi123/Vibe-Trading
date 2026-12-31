import { useCallback, useEffect, useState } from "react";
import { Loader2, RefreshCw, Save, Pencil, Play, BarChart3, Wand2 } from "lucide-react";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useSearchParams, Link, useParams } from "react-router-dom";

/** 每日交易看板（四阶段分页）：盘前 / 竞价 / 盘中 / 盘后。
 *  数据源：后端 /tools/board/*，复用根项目 analysis/daily_board.py。
 *  分档表状态文件：看板/分档表_YYYY-MM-DD.json（保存自动留 .bak）。
 */

type Stage = "premarket" | "auction" | "intraday" | "post";

const STAGE_TABS: { key: Stage; label: string; path: string }[] = [
  { key: "premarket", label: "盘前", path: "/trade-board/premarket" },
  { key: "auction", label: "竞价", path: "/trade-board/auction" },
  { key: "intraday", label: "盘中", path: "/trade-board/intraday" },
  { key: "post", label: "盘后", path: "/trade-board/post" },
];

const NOTE: Record<Stage, string> = {
  premarket: "决策都在盘前写死，竞价只验证、盘中只执行",
  auction: "一字只作方向锚；新增标的、改价格都禁止",
  intraday: "回踩型未回踩＝不买；表外票不买；不改价、不重算",
  post: "先校验执行率再复盘；逐笔入账不跨票聚合",
};

const STATUS_CLASS: Record<string, string> = {
  "st-wait": "bg-muted text-muted-foreground",
  "st-hit": "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  "st-target": "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300",
  "st-stop": "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300",
};

const PNL_CLASS = (x: number | null | undefined) =>
  x == null || x === 0
    ? "text-muted-foreground"
    : x > 0
      ? "text-red-600 dark:text-red-400"
      : "text-emerald-600 dark:text-emerald-400";

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

// ---------- 通用小组件 ----------

function Card({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="rounded-lg border bg-card p-4">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="text-sm font-semibold">{title}</h3>
        {right}
      </div>
      {children}
    </div>
  );
}

function ListEditor({
  date,
  field,
  items,
  onSaved,
  draft,
}: {
  date: string;
  field: string;
  items: string[];
  onSaved: () => void;
  draft?: string[];
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const start = () => {
    setText(items.join("\n"));
    setEditing(true);
  };
  const applyDraft = () => {
    setText((draft ?? []).join("\n"));
    setEditing(true);
  };
  const save = async () => {
    setSaving(true);
    try {
      await api.tools.post("/board/save", {
        date,
        field,
        items: text.split("\n").map((s) => s.trim()).filter(Boolean),
      });
      setEditing(false);
      onSaved();
    } finally {
      setSaving(false);
    }
  };
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <span className="text-xs text-muted-foreground">一行一条</span>
        {editing ? (
          <div className="flex gap-2">
            <button className="text-xs text-muted-foreground hover:underline" onClick={() => setEditing(false)}>
              取消
            </button>
            <button
              className="flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              onClick={save}
              disabled={saving}
            >
              {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />} 保存
            </button>
          </div>
        ) : (
          <div className="flex gap-2">
            {draft?.length ? (
              <button className="flex items-center gap-1 text-xs font-medium text-primary hover:underline" onClick={applyDraft}>
                <Wand2 className="h-3 w-3" /> 填入底稿
              </button>
            ) : null}
            <button className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground" onClick={start}>
              <Pencil className="h-3 w-3" /> 编辑
            </button>
          </div>
        )}
      </div>
      {editing ? (
        <textarea
          className="h-32 w-full rounded-md border bg-background p-2 font-mono text-xs"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      ) : items.length ? (
        <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed">
          {items.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ul>
      ) : (
        <div className="text-xs text-muted-foreground">暂无</div>
      )}
    </div>
  );
}

function TopEditor({
  date,
  judge,
  pos,
  onSaved,
}: {
  date: string;
  judge: string;
  pos: string;
  onSaved: () => void;
}) {
  const [j, setJ] = useState(judge);
  const [p, setP] = useState(pos);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setJ(judge);
    setP(pos);
  }, [judge, pos]);
  const save = async () => {
    setSaving(true);
    try {
      await api.tools.post("/board/save", { date, top: { 判据档位: j, 仓位约束: p } });
      onSaved();
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm">
      <label className="flex items-center gap-1">
        判据档位：
        <input className="w-40 rounded-md border bg-background px-2 py-1" value={j} onChange={(e) => setJ(e.target.value)} />
      </label>
      <label className="flex items-center gap-1">
        仓位约束：
        <input className="w-52 rounded-md border bg-background px-2 py-1" value={p} onChange={(e) => setP(e.target.value)} />
      </label>
      <button
        className="flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
        onClick={save}
        disabled={saving}
      >
        {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />} 保存档位
      </button>
    </div>
  );
}

// ---------- 各阶段页面 ----------

function Premarket({ date, version, reload }: { date: string; version: number; reload: () => void }) {
  const [data, setData] = useState<any>(null);
  const [draft, setDraft] = useState<any>(null);
  const [drafting, setDrafting] = useState(false);
  useEffect(() => {
    api.tools
      .get<any>(`/board/section/premarket?date=${date}`)
      .then(setData)
      .catch(() => setData(null));
  }, [date, version]);
  const pullDraft = async () => {
    setDrafting(true);
    try {
      const r = await api.tools.get<any>(`/board/premarket-draft?date=${date}`);
      setDraft(r?.ok ? r : null);
    } catch {
      setDraft(null);
    } finally {
      setDrafting(false);
    }
  };
  if (!data) return <Loading />;
  return (
    <div className="space-y-4">
      <Card
        title="判据档位与仓位约束"
        right={
          <button
            className="flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            onClick={pullDraft}
            disabled={drafting}
          >
            {drafting ? <Loader2 className="h-3 w-3 animate-spin" /> : <Wand2 className="h-3 w-3" />}
            拉取盘前底稿
          </button>
        }
      >
        <TopEditor date={date} judge={data.判据档位} pos={data.仓位约束} onSaved={reload} />
        {draft ? (
          <div className="mt-2 text-xs text-muted-foreground">
            底稿已生成（外围快照 + {draft.prev_date} 次日预案承继与三池对照），请在下方卡片点「填入底稿」逐条修正后保存。
          </div>
        ) : null}
      </Card>
      <div className="grid gap-4 md:grid-cols-2">
        <Card title="外围信息">
          <ListEditor date={date} field="外围信息" items={data.外围信息} onSaved={reload} draft={draft?.外围信息} />
        </Card>
        <Card title="预案要点（含两套判据）">
          <ListEditor date={date} field="预案要点" items={data.预案要点} onSaved={reload} draft={draft?.预案要点} />
        </Card>
      </div>
    </div>
  );
}

function Auction({ date, version }: { date: string; version: number }) {
  const [data, setData] = useState<any>(null);
  const [running, setRunning] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(() => {
    api.tools
      .get<any>(`/board/section/auction?date=${date}`)
      .then(setData)
      .catch(() => setData(null));
  }, [date]);
  useEffect(load, [load, version]);
  useEffect(() => {
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);
  const runTgb = async () => {
    if (!confirm("跑竞价擒龙生产脚本（scan.py），可能需要 1-3 分钟，继续？")) return;
    setRunning(true);
    setMsg(null);
    try {
      const r = await api.tools.post<{ ok: boolean; tail?: string; error?: string }>(
        `/board/run-tgb?date=${date}`,
        {},
      );
      setMsg(r.ok ? "完成" : `失败：${r.error}\n${r.tail ?? ""}`);
      load();
    } catch (e: any) {
      setMsg(`失败：${e?.message ?? e}`);
    } finally {
      setRunning(false);
    }
  };
  if (!data) return <Loading />;
  return (
    <div className="space-y-4">
      <Card
        title="市场闸"
        right={
          <button
            className="flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            onClick={runTgb}
            disabled={running}
          >
            {running ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
            {running ? "跑批中…" : "跑竞价擒龙"}
          </button>
        }
      >
        <div className="flex flex-wrap gap-6 text-sm">
          <span>
            市场闸：<b>{data.gate_pass === true ? "过闸" : data.gate_pass === false ? "未过闸" : "-"}</b>
          </span>
          <span>
            全市场涨停：<b>{data.mkt_zt ?? "-"}</b>
          </span>
          <span className="text-muted-foreground">
            候选池 {data.pool_n ?? "-"} → 入选 {data.rows_n ?? "-"}
          </span>
        </div>
        {msg && <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2 text-xs">{msg}</pre>}
        {!data.tgb_exists && (
          <div className="mt-2 text-xs text-muted-foreground">当日竞价擒龙产物未生成，点右上按钮采集</div>
        )}
      </Card>
      {data.featured?.length > 0 && (
        <Card title="竞价擒龙 featured（实盘只看前二）">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="py-1.5 pr-3">前二</th>
                <th className="py-1.5 pr-3">竞价涨幅</th>
                <th className="py-1.5 pr-3">基准价</th>
                <th className="py-1.5 pr-3">触发价</th>
                <th className="py-1.5 pr-3">实时价</th>
                <th className="py-1.5 pr-3">实时对基准</th>
                <th className="py-1.5 pr-3">首封</th>
                <th className="py-1.5 pr-3">板数</th>
                <th className="py-1.5 pr-3">概念</th>
              </tr>
            </thead>
            <tbody>
              {data.featured.map((f: any) => (
                <tr key={f.code} className="border-b last:border-0">
                  <td className="py-1.5 pr-3 font-medium">
                    {f.name} <span className="text-xs text-muted-foreground">{f.code}</span>
                  </td>
                  <td className={cn("py-1.5 pr-3", PNL_CLASS(f.cg))}>{f.cg != null ? `${f.cg > 0 ? "+" : ""}${f.cg}%` : "-"}</td>
                  <td className="py-1.5 pr-3 font-mono">{f.基准价 ?? "-"}</td>
                  <td className="py-1.5 pr-3 font-mono">{f.触发价 ?? "-"}</td>
                  <td className="py-1.5 pr-3 font-mono">{f.实时价 ?? "-"}</td>
                  <td className={cn("py-1.5 pr-3 font-mono", PNL_CLASS(f["实时对基准%"]))}>
                    {f["实时对基准%"] != null ? `${f["实时对基准%"] > 0 ? "+" : ""}${f["实时对基准%"]}%` : "-"}
                  </td>
                  <td className="py-1.5 pr-3">{fmtSeal(f.first_seal)}</td>
                  <td className="py-1.5 pr-3">{f.board ?? "-"}</td>
                  <td className="py-1.5 pr-3 text-xs text-muted-foreground">{f.concepts?.join("/") || "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {data.verify?.length > 0 && (
        <Card title="分档表竞价验证">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="py-1.5 pr-3">标的</th>
                <th className="py-1.5 pr-3">竞价涨幅</th>
                <th className="py-1.5 pr-3">竞价验证</th>
              </tr>
            </thead>
            <tbody>
              {data.verify.map((v: any, i: number) => (
                <tr key={i} className="border-b last:border-0">
                  <td className="py-1.5 pr-3">{v.name}</td>
                  <td className={cn("py-1.5 pr-3", PNL_CLASS(v.竞价涨幅))}>
                    {v.竞价涨幅 != null ? `${v.竞价涨幅 > 0 ? "+" : ""}${v.竞价涨幅}%` : "-"}
                  </td>
                  <td className="py-1.5 pr-3">{v.竞价验证 || "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <div className="text-xs text-muted-foreground">
        二进三梯队：入围 {data.to3_n} 只｜题材分布：{Object.entries(data.to3_themes || {}).slice(0, 6).map(([k, v]) => `${k} ${v}`).join("、") || "-"}
      </div>
    </div>
  );
}

function Intraday({ date, version }: { date: string; version: number }) {
  const [data, setData] = useState<any>(null);
  const load = useCallback(() => {
    api.tools
      .get<any>(`/board/section/intraday?date=${date}`)
      .then(setData)
      .catch(() => setData(null));
  }, [date]);
  useEffect(load, [load, version]);
  // 盘中 15 秒自动轮询（有未保存编辑的风险低：本页只读）
  useEffect(() => {
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);
  if (!data) return <Loading />;
  return (
    <div className="space-y-4">
      <div className="grid gap-3 md:grid-cols-4">
        {data.indices?.map((x: any) => (
          <div key={x.name} className="rounded-lg border bg-muted/40 p-3">
            <div className="text-xs text-muted-foreground">{x.name}</div>
            <div className={cn("text-xl font-bold", PNL_CLASS(x.chg))}>{x.price?.toFixed(2)}</div>
            <div className={cn("text-xs", PNL_CLASS(x.chg))}>{x.chg != null ? `${x.chg > 0 ? "+" : ""}${x.chg}%` : "-"}</div>
          </div>
        ))}
      </div>
      <Card
        title="分档表实时状态"
        right={<span className="text-xs text-muted-foreground">每 15 秒自动刷新</span>}
      >
        {data.rows?.length ? (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="py-1.5 pr-3">标的</th>
                <th className="py-1.5 pr-3">路径</th>
                <th className="py-1.5 pr-3">买入价</th>
                <th className="py-1.5 pr-3">止损价</th>
                <th className="py-1.5 pr-3">止盈价</th>
                <th className="py-1.5 pr-3">盈亏比</th>
                <th className="py-1.5 pr-3">现价</th>
                <th className="py-1.5 pr-3">状态</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r: any) => (
                <tr key={r.code} className="border-b last:border-0">
                  <td className="py-1.5 pr-3">
                    <div className="font-medium">{r.name}</div>
                    <div className="text-xs text-muted-foreground">{r.概念标签}</div>
                  </td>
                  <td className="py-1.5 pr-3">{r.入场路径}</td>
                  <td className="py-1.5 pr-3">{r.买入价 ?? "-"}</td>
                  <td className="py-1.5 pr-3">{r.止损价 ?? "-"}</td>
                  <td className="py-1.5 pr-3">{r.止盈价 ?? "-"}</td>
                  <td className="py-1.5 pr-3">{r.盈亏比 ?? "-"}</td>
                  <td className={cn("py-1.5 pr-3", PNL_CLASS(r.涨跌幅))}>
                    {r.现价 ? (
                      <>
                        {r.现价.toFixed(2)}
                        <span className="ml-1 text-xs">{r.涨跌幅 != null ? `${r.涨跌幅 > 0 ? "+" : ""}${r.涨跌幅}%` : ""}</span>
                      </>
                    ) : (
                      "-"
                    )}
                  </td>
                  <td className="py-1.5 pr-3">
                    <span className={cn("inline-block whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold", STATUS_CLASS[r.状态级] ?? STATUS_CLASS["st-wait"])}>
                      {r.状态}
                    </span>
                    <div className="mt-0.5 text-xs text-muted-foreground">{r.说明}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="text-xs text-muted-foreground">分档表为空（盘前环节填写）</div>
        )}
      </Card>
    </div>
  );
}

function Post({ date, version, reload }: { date: string; version: number; reload: () => void }) {
  const [data, setData] = useState<any>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [collecting, setCollecting] = useState(false);
  const load = useCallback(() => {
    api.tools
      .get<any>(`/board/section/post?date=${date}`)
      .then(setData)
      .catch(() => setData(null));
  }, [date]);
  useEffect(load, [load, version]);
  const collect = async () => {
    setCollecting(true);
    setMsg(null);
    try {
      const r = await api.tools.post<{ ok: boolean; zt?: number; zb?: number; dt?: number; error?: string }>(
        `/board/collect-pools?date=${date}`,
        {},
      );
      setMsg(r.ok ? `已采集：涨停 ${r.zt} / 炸板 ${r.zb} / 跌停 ${r.dt}` : `失败：${r.error}`);
      if (r.ok) load();
    } catch (e: any) {
      setMsg(`失败：${e?.message ?? e}`);
    } finally {
      setCollecting(false);
    }
  };
  if (!data) return <Loading />;
  return (
    <div className="space-y-4">
      <Card
        title="涨停 / 炸板 / 跌停"
        right={
          <button
            className="flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            onClick={collect}
            disabled={collecting}
          >
            {collecting ? <Loader2 className="h-3 w-3 animate-spin" /> : <BarChart3 className="h-3 w-3" />} 采集三池
          </button>
        }
      >
        <div className="flex gap-6 text-sm">
          <span>
            涨停 <b className="text-red-600">{data.zt}</b>
          </span>
          <span>
            炸板 <b className="text-amber-600">{data.zb}</b>
          </span>
          <span>
            跌停 <b className="text-emerald-600">{data.dt}</b>
          </span>
        </div>
        {msg && <div className="mt-2 text-xs text-muted-foreground">{msg}</div>}
      </Card>
      {data.top_lbc?.length > 0 && (
        <Card title="连板梯队头部">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="py-1.5 pr-3">最高连板</th>
                <th className="py-1.5 pr-3">连板数</th>
                <th className="py-1.5 pr-3">首封</th>
                <th className="py-1.5 pr-3">炸板次数</th>
              </tr>
            </thead>
            <tbody>
              {data.top_lbc.map((x: any, i: number) => (
                <tr key={i} className="border-b last:border-0">
                  <td className="py-1.5 pr-3">{x.n}</td>
                  <td className="py-1.5 pr-3">{x.lbc ?? "-"}</td>
                  <td className="py-1.5 pr-3">{fmtSeal(x.fbt)}</td>
                  <td className="py-1.5 pr-3">{x.zbc ?? 0}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {data.执行记录?.length > 0 && (
        <Card title="执行记录（校验纪律，不汇总胜率）">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                {Object.keys(data.执行记录[0]).map((k) => (
                  <th key={k} className="py-1.5 pr-3">
                    {k}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.执行记录.map((rec: any, i: number) => (
                <tr key={i} className="border-b last:border-0">
                  {Object.keys(data.执行记录[0]).map((k) => (
                    <td key={k} className="py-1.5 pr-3">
                      {String(rec[k] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <div className="grid gap-4 md:grid-cols-2">
        <Card title="复盘要点">
          <ListEditor date={date} field="复盘要点" items={data.复盘要点} onSaved={reload} />
        </Card>
        <Card title="次日预案">
          <ListEditor date={date} field="次日预案" items={data.次日预案} onSaved={reload} />
        </Card>
      </div>
    </div>
  );
}

function fmtSeal(v: any): string {
  if (typeof v === "number" && v) {
    const s = String(Math.floor(v)).padStart(6, "0");
    return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4)}`;
  }
  return v ? String(v) : "-";
}

function Loading() {
  return (
    <div className="flex h-40 items-center justify-center text-muted-foreground">
      <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 加载中…
    </div>
  );
}

// ---------- 主组件 ----------

export function TradeBoard({ stage: stageProp }: { stage?: Stage }) {
  const params = useParams();
  const raw = stageProp ?? (params.stage as Stage | undefined);
  const stage: Stage = STAGE_TABS.some((t) => t.key === raw) ? (raw as Stage) : "premarket";
  const [search] = useSearchParams();
  const date = search.get("date") || todayStr();
  const [version, setVersion] = useState(0);
  const reload = () => setVersion((k) => k + 1);
  return (
    <div className="mx-auto max-w-6xl space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold">每日交易看板 · {STAGE_TABS.find((t) => t.key === stage)?.label}</h1>
          <div className="text-xs text-muted-foreground">
            {date}｜{NOTE[stage]}｜状态文件 看板/分档表_{date}.json
          </div>
        </div>
        <div className="flex gap-2">
          {STAGE_TABS.map((t) => (
            <Link
              key={t.key}
              to={t.path}
              className={cn(
                "rounded-md border px-3 py-1.5 text-sm",
                t.key === stage ? "bg-primary text-primary-foreground" : "hover:bg-muted",
              )}
            >
              {t.label}
            </Link>
          ))}
          <button className="flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm hover:bg-muted" onClick={reload}>
            <RefreshCw className="h-3.5 w-3.5" /> 刷新
          </button>
        </div>
      </div>
      {stage === "premarket" && <Premarket date={date} version={version} reload={reload} />}
      {stage === "auction" && <Auction date={date} version={version} />}
      {stage === "intraday" && <Intraday date={date} version={version} />}
      {stage === "post" && <Post date={date} version={version} reload={reload} />}
    </div>
  );
}
