import { useEffect, useRef, useState } from "react";
import { Flame, Clock, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";

interface Leader {
  name: string;
  code: string;
  zdp: number | null;
}
interface Sector {
  sector: string;
  count: number;
  early_count: number;
  t_first: string;
  leaders: Leader[];
  main_candidate: boolean;
}
interface AttackData {
  ok: boolean;
  error?: string;
  updated_at?: string;
  qdate?: number;
  total_zt: number;
  sector_count?: number;
  sectors: Sector[];
}

export function AttackDirection() {
  const [data, setData] = useState<AttackData | null>(null);
  const [error, setError] = useState("");
  const [updatedAt, setUpdatedAt] = useState("");
  const [auto, setAuto] = useState(true);
  const timer = useRef<number | null>(null);

  const load = async () => {
    try {
      const d = await api.tools.get<AttackData>("/attack-direction");
      setData(d);
      setUpdatedAt(d.updated_at || "");
      setError(d.ok ? "" : d.error || "获取失败");
    } catch (e: any) {
      setError(e?.message || "请求失败，请确认后端已启动");
    }
  };

  useEffect(() => {
    load();
    if (!auto) return;
    timer.current = window.setInterval(load, 4000);
    return () => {
      if (timer.current) window.clearInterval(timer.current);
    };
  }, [auto]);

  const fmtUpdated = (s?: string) => {
    if (!s) return "";
    const m = s.match(/(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
    return m ? `${m[1]} ${m[2]}` : s;
  };

  const sectors = data?.sectors ?? [];

  return (
    <div className="container mx-auto p-4 max-w-4xl">
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <Flame className="h-6 w-6 text-red-500" />
          <h1 className="text-xl font-bold">盘中进攻方向</h1>
          <span className="text-sm text-muted-foreground">东财涨停池 · 按行业聚合攻击顺序</span>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted-foreground">
            {updatedAt ? `更新 ${fmtUpdated(updatedAt)}` : ""}
          </span>
          <button
            onClick={() => setAuto((v) => !v)}
            className={`px-3 py-1 rounded text-sm border ${
              auto ? "bg-red-50 text-red-600 border-red-200" : "bg-gray-50 text-gray-600 border-gray-200"
            }`}
          >
            {auto ? "自动刷新中" : "已暂停"}
          </button>
          <button
            onClick={load}
            className="px-3 py-1 rounded text-sm border border-gray-200 bg-gray-50 text-gray-600 flex items-center gap-1"
          >
            <RefreshCw className="h-4 w-4" /> 刷新
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-4 p-3 rounded bg-red-50 text-red-700 border border-red-200 text-sm">{error}</div>
      )}

      <div className="grid grid-cols-3 gap-3 mb-4">
        <div className="p-4 rounded-lg bg-red-50 border border-red-200">
          <div className="text-xs text-red-500 mb-1">实时涨停总数</div>
          <div className="text-3xl font-bold text-red-600">{data?.total_zt ?? "—"}</div>
        </div>
        <div className="p-4 rounded-lg bg-gray-50 border border-gray-200">
          <div className="text-xs text-gray-500 mb-1">攻击板块数</div>
          <div className="text-3xl font-bold text-gray-700">{data?.sector_count ?? "—"}</div>
        </div>
        <div className="p-4 rounded-lg bg-gray-50 border border-gray-200">
          <div className="text-xs text-gray-500 mb-1">数据日期</div>
          <div className="text-3xl font-bold text-gray-700">{data?.qdate ?? "—"}</div>
        </div>
      </div>

      <div className="space-y-2">
        {sectors.map((s, i) => (
          <div
            key={s.sector}
            className={`flex items-center gap-4 p-3 rounded-lg border ${
              s.main_candidate ? "border-red-300 bg-red-50/50" : "border-gray-200 bg-white"
            }`}
          >
            <div className="w-8 text-center text-lg font-bold text-gray-400">{i + 1}</div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-semibold truncate">{s.sector}</span>
                {s.main_candidate && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-100 text-red-600">主线候选</span>
                )}
              </div>
              <div className="text-xs text-muted-foreground truncate">
                领涨：{s.leaders.map((l) => l.name).filter(Boolean).join("、") || "—"}
              </div>
            </div>
            <div className="text-right">
              <div className="text-lg font-bold text-red-600">{s.count}</div>
              <div className="text-[10px] text-gray-400">涨停</div>
            </div>
            <div className="text-right w-20">
              <div className="flex items-center justify-end gap-1 text-sm font-medium text-gray-700">
                <Clock className="h-3.5 w-3.5 text-gray-400" /> {s.t_first}
              </div>
              <div className="text-[10px] text-gray-400">最早封板</div>
            </div>
            <div className="text-right w-16">
              <div className="text-sm font-medium text-orange-600">{s.early_count}</div>
              <div className="text-[10px] text-gray-400">早封</div>
            </div>
          </div>
        ))}
        {sectors.length === 0 && !error && (
          <div className="p-8 text-center text-muted-foreground text-sm">
            暂无涨停数据（非交易时间或当日数据尚未生成）
          </div>
        )}
      </div>

      <p className="mt-4 text-xs text-muted-foreground">
        攻击顺序按「最早封板时间」排序（先锋板块在前）；涨停数 ≥3 标记为主线候选；早封 = 10:00 前封板，作为主动攻击的代理指标。
        数据来自东财涨停池，免费、约 3~5 秒刷新。无需逐笔 tick，用涨停时间戳即可近似板块攻击顺序。
      </p>
    </div>
  );
}
