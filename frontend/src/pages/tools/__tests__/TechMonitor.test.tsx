import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { api } from "@/lib/api";
import { toast } from "sonner";
import { TechMonitor } from "../TechMonitor";

vi.mock("@/lib/api", () => ({
  api: {
    tools: {
      get: vi.fn(),
      post: vi.fn(),
    },
  },
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const stock = {
  code: "sz300136",
  name: "测试股",
  available: true,
  price: 12.34,
  pct: 1.2,
  MA5: null,
  MA20: null,
  MA60: null,
  MA5_pos: null,
  MA20_pos: null,
  BOLL_D: null,
  BOLL_M: null,
  BOLL_U: null,
  BOLL_pos: null,
  MACD_DIF: null,
  MACD_DEA: null,
  MACD_H: null,
  MACD_cross: null,
  intraday_macd: {},
};

function configureApi(
  poolCodes: string[],
  snapshot: Record<string, unknown> = { available: true, items: [] },
  entryA: Record<string, unknown> = { available: true, items: [] },
  backgroundAlerts: Record<string, unknown>[] = [],
) {
  vi.mocked(api.tools.get).mockImplementation(async (path) => {
    if (path === "/tech-watch/pool") return { codes: poolCodes, source: "file" } as never;
    if (path.startsWith("/vibe/stats/tech-monitor")) return snapshot as never;
    if (path === "/tech-watch/alerts?limit=20") return { alerts: backgroundAlerts } as never;
    if (path.startsWith("/vibe/stats/entry-a-alerts")) return entryA as never;
    if (path.startsWith("/expectations/search")) return { results: [{ code: "sz300136", name: "测试股" }] } as never;
    return {} as never;
  });
  vi.mocked(api.tools.post).mockImplementation(async (path) => {
    return { ok: true } as never;
  });
}

describe("TechMonitor", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(api.tools.get).mockReset();
    vi.mocked(api.tools.post).mockReset();
    vi.mocked(toast.error).mockReset();
    vi.mocked(toast.success).mockReset();
  });

  it("uses an empty server-owned pool instead of stale local codes", async () => {
    localStorage.setItem("tech_monitor_codes", JSON.stringify(["sz300136"]));
    configureApi([], { available: true, items: [{ ...stock }] });

    render(<TechMonitor />);

    expect(await screen.findByText(/自选股暂无持仓股/)).toBeInTheDocument();
    await waitFor(() => expect(localStorage.getItem("tech_monitor_codes")).toBe("[]"));
    expect(screen.queryByText("测试股")).not.toBeInTheDocument();
  });

  it("shows quote time and stale-state reason with the snapshot", async () => {
    localStorage.setItem("tech_monitor_codes", JSON.stringify(["sz300136"]));
    configureApi(["sz300136"], {
      available: true,
      items: [{ ...stock, quote_time: "2026-12-17 10:00:00", stale: true, stale_reason: "行情延迟" }],
    });

    render(<TechMonitor />);

    expect(await screen.findByText(/行情时间 12-17 10:00:00 · 行情过期：行情延迟/)).toBeInTheDocument();
    expect(screen.queryByText("信号效果验证")).not.toBeInTheDocument();
    expect(screen.queryByText("做T历史事件回放（5分钟K）")).not.toBeInTheDocument();
    expect(api.tools.get).not.toHaveBeenCalledWith(expect.stringContaining("/scorecard?"));
    expect(api.tools.get).not.toHaveBeenCalledWith(expect.stringContaining("/t0-events?"));
    expect(api.tools.post).not.toHaveBeenCalledWith(expect.stringContaining("/tech-monitor/record"));
  });

  it("shows all triggered signal groups with their times even when the quote is stale", async () => {
    localStorage.setItem("tech_monitor_codes", JSON.stringify(["sz002268"]));
    configureApi(["sz002268"], {
      available: true,
      items: [{
        ...stock,
        code: "sz002268",
        name: "电科网安",
        quote_time: "2026-12-17 10:00:00",
        stale: true,
        stale_reason: "行情延迟",
        tjudge: {
          verdict: "可以买",
          reason: "站上均价线",
          vwap: 12.3,
          change_pct: 1,
          time: "2026-12-17 09:55:00",
          bar_count: 10,
          rules: [{ key: "vwap", name: "站上均价线", state: "pass", detail: "价格高于均价" }],
        },
        sell: {
          time: "15:00",
          signals: [
            { label: "均价线失守", action: "关注离场", detail: "收盘未收复", level: "confirm" },
            { label: "跌破开盘价", action: "观察/预警", detail: "等待连续分钟确认", level: "watch" },
          ],
        },
        t0: {
          verdict: "可正T(低吸)",
          reason: "超跌后止跌",
          gates: [],
          signals: [
            { name: "量能枯竭（止跌确认）", kind: "正T", state: "pass", detail: "量能枯竭确认止跌" },
            { name: "VWAP趋势（近10分钟）", kind: "参考", state: "weak", detail: "下行，变化 -0.10%；仅作趋势过滤参考，未单独决定做T信号" },
          ],
          ma: { MA5: 12, MA10: 12, MA20: 12, bias20: 0 },
          intraday: { high: 12.5, low: 11.5, amplitude: 8, vwap: 12, vol_ratio: 1, bias_vwap: -2, bars: 20 },
          disclaimer: "参考",
        },
        signals: {
          items: [
            { name: "MACD金叉", side: 1, value: "形成", note: "日线" },
            { name: "量价形态", side: 1, value: "偏多", note: "量价配合" },
          ],
          direction: "偏多",
          dir_side: 1,
          bull: 1,
          bear: 0,
          neutral: 0,
          disclaimer: "参考",
        },
        weekly: {
          available: true,
          last_week: "2026-12-14",
          items: [{ name: "周线MACD死叉", side: -1, note: "周线转弱" }],
        },
        consensus: {
          votes: [
            { name: "日线信号", side: 1, note: "偏多" },
            { name: "周线级别", side: -1, note: "偏空" },
            { name: "分时买入", side: -1, note: "不买" },
          ],
          bull: 1,
          bear: 2,
          neutral: 0,
          total: 3,
          stance: "观察",
          desc: "面板分歧",
          disclaimer: "参考",
        },
        t0_boll: [{
          period: "m30",
          last_dt: "2026-12-17 10:00:00",
          close: 12.34,
          low: 12,
          mid: 12.5,
          std: 0.1,
          top2: 12.7,
          dn2: 12.3,
          dn3: 12.2,
          width: 3.2,
          gj: 1.1,
          gj_pct: 1.1,
          position: "中轨下方",
          break_band_now: false,
          b_cond_now: false,
          recent_signals: [
            { dt: "20261217094500", kind: "强买", price: 12.2 },
            { dt: "20261217100000", kind: "卖", price: 12.3 },
            { dt: "20261217", kind: "观察", price: 12.25 },
            { dt: "20261219100000", kind: "卖", price: 12.3 },
            { dt: "20261219", kind: "观察", price: 12.3 },
            { dt: "20251219", kind: "卖", price: 12.3 },
          ],
        }],
      }],
    });
    render(<TechMonitor />);

    expect(await screen.findByText("30分钟布林上轨卖出提醒")).toBeInTheDocument();
    expect(screen.getAllByText("可以买").length).toBeGreaterThan(0);
    expect(screen.getAllByText("均价线失守").length).toBeGreaterThan(0);
    expect(screen.getAllByText("卖出/离场").length).toBeGreaterThan(0);
    expect(screen.getAllByText("可正T(低吸)").length).toBeGreaterThan(0);
    expect(screen.getByText("30分钟布林下轨买入提醒")).toBeInTheDocument();
    expect(screen.getByText("30分钟布林上轨卖出提醒")).toBeInTheDocument();
    expect(screen.getByText(/上穿布林2σ上轨/)).toBeInTheDocument();
    expect(screen.getAllByText("买入提醒").length).toBeGreaterThan(0);
    expect(screen.getAllByText("卖出/离场").length).toBeGreaterThan(0);
    expect(screen.queryByText("量能枯竭（止跌确认）")).not.toBeInTheDocument();
    expect(screen.queryByText("量能枯竭确认止跌")).not.toBeInTheDocument();
    expect(screen.getAllByText("12-17 09:55:00").length).toBeGreaterThan(0);
    const alertSection = screen.getByText("买入 / 卖出 / 做T提醒").closest("section");
    expect(alertSection).not.toBeNull();
    const sellLevels = within(alertSection as HTMLElement).getAllByText("卖出/离场");
    const watchLevel = within(alertSection as HTMLElement).getAllByText("观察/预警")
      .find((node) => node.classList.contains("bg-amber-500/10"));
    expect(sellLevels.length).toBeGreaterThan(0);
    sellLevels.forEach((sellLevel) => expect(sellLevel).toHaveClass("bg-red-500/10", "text-red-600"));
    expect(watchLevel).toHaveClass("bg-amber-500/10", "text-amber-700");
    expect(within(alertSection as HTMLElement).queryByText("日线指标")).not.toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getByText("MACD金叉")).toBeInTheDocument();
    expect(within(alertSection as HTMLElement).queryByText("量价形态")).not.toBeInTheDocument();
    expect(within(alertSection as HTMLElement).queryByText("周线指标")).not.toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getByText("周线MACD死叉")).toBeInTheDocument();
    expect(within(alertSection as HTMLElement).queryByText("指标共振")).not.toBeInTheDocument();
    expect(within(alertSection as HTMLElement).queryByText("周线级别")).not.toBeInTheDocument();
    expect(within(alertSection as HTMLElement).queryByText("不买")).not.toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getByText("分时买入")).toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getByText("站上均价线")).toBeInTheDocument();
    expect(within(alertSection as HTMLElement).queryByText("开仓条件")).not.toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getAllByText("价 12.34").length).toBeGreaterThan(0);
    expect(within(alertSection as HTMLElement).queryByText("VWAP趋势（近10分钟）")).not.toBeInTheDocument();
    expect(within(alertSection as HTMLElement).queryByText(/仅作趋势过滤参考/)).not.toBeInTheDocument();
    expect(screen.getAllByText("行情过期，仍保留").length).toBeGreaterThan(0);
    expect(screen.getByText("超跌后止跌")).toBeInTheDocument();
    expect(screen.queryByText(/盘中看分时买入判定（六规则）/)).not.toBeInTheDocument();
  });

  it("does not put a non-buy intraday verdict in the alert feed", async () => {
    localStorage.setItem("tech_monitor_codes", JSON.stringify(["sz300136"]));
    configureApi(["sz300136"], {
      available: true,
      items: [{
        ...stock,
        tjudge: {
          verdict: "不买",
          reason: "跌破分时均价线",
          vwap: 12.3,
          change_pct: -1,
          time: "2026-12-18 10:00:00",
          bar_count: 10,
          rules: [{ key: "vwap", name: "站上均价线", state: "fail", detail: "价格低于均价" }],
        },
      }],
    });

    render(<TechMonitor />);

    const alertSection = (await screen.findByText("买入 / 卖出 / 做T提醒")).closest("section");
    expect(alertSection).not.toBeNull();
    expect(within(alertSection as HTMLElement).queryByText("分时买入")).not.toBeInTheDocument();
    expect(within(alertSection as HTMLElement).queryByText("不买")).not.toBeInTheDocument();
    expect(within(alertSection as HTMLElement).queryByText("跌破分时均价线")).not.toBeInTheDocument();
  });

  it("keeps Entry A sell alerts in the unified feed without restoring the separate panel", async () => {
    localStorage.setItem("tech_monitor_codes", JSON.stringify(["sz002268"]));
    configureApi(
      ["sz002268"],
      { available: true, items: [{ ...stock }] },
      {
        available: true,
        as_of: "2026-12-18 10:00:00",
        items: [{
          code: "sz002268",
          name: "电科网安",
          price: 12.34,
          cost_price: 11,
          entry_low: 10.5,
          sector: "测试题材",
          pnl: 12.18,
          alerts: [
            {
              level: "confirm",
              signal: "止盈保护",
              label: "减仓提示",
              action: "保护利润",
              detail: "触发移动止盈",
              price: 12.34,
              pnl: 12.18,
            },
            {
              level: "watch",
              signal: "EMOTION_FADE",
              label: "情绪退潮",
              action: "降级取关",
              detail: "全市场炸板率偏高、晋级率偏低",
              price: 12.2,
              pnl: 10,
            },
          ],
        }],
      },
    );

    render(<TechMonitor />);

    const alertSection = (await screen.findByText("买入 / 卖出 / 做T提醒")).closest("section");
    expect(alertSection).not.toBeNull();
    expect(within(alertSection as HTMLElement).getAllByText("卖出提醒")).toHaveLength(2);
    expect(within(alertSection as HTMLElement).getByText("减仓提示")).toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getByText("情绪退潮预警")).toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getByText(/全市场炸板率偏高、晋级率偏低/)).toBeInTheDocument();
    expect(screen.queryByText("Entry A 卖出信号")).not.toBeInTheDocument();
  });

  it("shows all buy, sell, and T alerts regardless of stock exemption", async () => {
    localStorage.setItem("tech_monitor_codes", JSON.stringify(["sz300136"]));
    configureApi(
      ["sz300136"],
      {
        available: true,
        items: [{
          ...stock,
          tjudge: {
            verdict: "可以买",
            reason: "站上均价线并通过开仓判定",
            vwap: 12.3,
            change_pct: 1,
            time: "2026-12-18 10:00:00",
            bar_count: 10,
            rules: [],
          },
          sell: {
            time: "2026-12-18 10:01:00",
            signals: [{ label: "止损线触发", action: "卖出", detail: "跌破止损位", level: "confirm" }],
          },
          t0: {
            verdict: "可正T(低吸)",
            reason: "满足低吸条件",
            gates: [],
            signals: [{ name: "正T低吸", kind: "entry", state: "pass", detail: "负乖离达到阈值并止跌" }],
            ma: { MA5: 12, MA10: 12, MA20: 12, bias20: 0 },
            intraday: { high: 12.5, low: 11.5, amplitude: 8, vwap: 12, vol_ratio: 1, bias_vwap: -2, bars: 20 },
            disclaimer: "参考",
          },
        }],
      },
      {
        available: true,
        as_of: "2026-12-18 10:01:00",
        items: [{
          code: "sz300136",
          name: "测试股",
          price: 12.34,
          cost_price: 11,
          entry_low: 10.5,
          sector: "测试题材",
          pnl: 12.18,
          alerts: [{
            level: "confirm",
            signal: "止损",
            label: "Entry A止损",
            action: "卖出",
            detail: "触发保护线",
            price: 12.1,
            pnl: 10,
          }],
          events: [{ time: "2026-12-18 10:01:00", level: "止损", grade: "硬", tier: "A", msg: "止损触发", price: 12.1 }],
        }],
      },
      [{
        code: "sz300136",
        name: "测试股",
        side: -1,
        msg: "测试股【卖出·止损】止损线触发",
        ts: "2026-12-18 10:01:00",
      }],
    );

    render(<TechMonitor />);

    const alertSection = (await screen.findByText("买入 / 卖出 / 做T提醒")).closest("section");
    expect(alertSection).not.toBeNull();
    expect(within(alertSection as HTMLElement).getByText("可以买")).toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getByText("可正T(低吸)")).toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getByText("满足低吸条件")).toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getByText("做T提醒")).toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getByText("止损线触发")).toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getByText("Entry A止损")).toBeInTheDocument();
    expect(within(alertSection as HTMLElement).getByText(/止损触发/)).toBeInTheDocument();
    expect(screen.queryByText(/分时卖点信号（/)).not.toBeInTheDocument();
  });

  it("does not display technical-only Bollinger signals as action reminders", async () => {
    localStorage.setItem("tech_monitor_codes", JSON.stringify(["sz300136"]));
    configureApi(["sz300136"], {
      available: true,
      items: [{
        ...stock,
        quote_time: "20261218092800",
        t0_boll: [{
          period: "m30",
          last_dt: "2026-12-18 10:00",
          close: 12.34,
          low: 12,
          mid: 12.5,
          std: 0.1,
          top2: 12.7,
          dn2: 12.3,
          dn3: 12.2,
          width: 3.2,
          gj: 1.1,
          gj_pct: 1.1,
          position: "中轨下方",
          break_band_now: false,
          b_cond_now: false,
          recent_signals: [{ dt: "2026-12-18 10:00", kind: "观察", price: 12.2 }],
        }],
      }],
    });

    render(<TechMonitor />);

    expect(await screen.findByText("买入 / 卖出 / 做T提醒")).toBeInTheDocument();
    expect(screen.getByText("布林3倍标准差做T（MA20±2/3σ·放量/底背离过滤）")).not.toBeVisible();
  });

  it("reads the monitored pool from watchlist holdings without manual editing", async () => {
    configureApi(["sz300136"], { available: true, items: [{ ...stock }] });
    render(<TechMonitor />);

    expect(await screen.findAllByText("测试股")).not.toHaveLength(0);
    expect(screen.getByText(/自动同步自选股持仓股 1 只/)).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "搜索并添加监控股票" })).not.toBeInTheDocument();
    expect(screen.queryByTitle(/移除/)).not.toBeInTheDocument();
    expect(api.tools.post).not.toHaveBeenCalledWith("/tech-watch/pool", expect.anything());
  });

  it("syncs monitored stocks when watchlist holdings change", async () => {
    configureApi(["sz300136"], { available: true, items: [{ ...stock }] });
    render(<TechMonitor />);
    expect(await screen.findByText(/自动同步自选股持仓股 1 只/)).toBeInTheDocument();

    vi.mocked(api.tools.get).mockImplementation(async (path) => {
      if (path === "/tech-watch/pool") {
        return { codes: ["sz300136", "sz002268"], holdings: ["sz300136", "sz002268"], source: "holdings" } as never;
      }
      if (path.startsWith("/vibe/stats/tech-monitor")) return { available: true, items: [{ ...stock }] } as never;
      if (path.startsWith("/tech-watch/alerts")) return { alerts: [] } as never;
      if (path.startsWith("/vibe/stats/entry-a-alerts")) return { available: true, items: [] } as never;
      return {} as never;
    });
    fireEvent(window, new Event("watchlist:changed"));

    expect(await screen.findByText(/自动同步自选股持仓股 2 只/)).toBeInTheDocument();
  });

  it("keeps the last successful snapshot visible and labels it after a refresh failure", async () => {
    localStorage.setItem("tech_monitor_codes", JSON.stringify(["sz300136"]));
    configureApi(["sz300136"], { available: true, items: [{ ...stock }] });
    render(<TechMonitor />);

    expect(await screen.findAllByText("测试股")).not.toHaveLength(0);
    vi.mocked(api.tools.get).mockRejectedValueOnce(new Error("network down"));
    fireEvent.click(screen.getByRole("button", { name: /刷新/ }));

    expect(await screen.findByText(/以下仍为上次成功数据/)).toBeInTheDocument();
    expect(screen.getAllByText("测试股")).not.toHaveLength(0);
  });

  it("shows a concise T0 reminder without indicator diagnostics", async () => {
    localStorage.setItem("tech_monitor_codes", JSON.stringify(["sz300136"]));
    configureApi(["sz300136"], {
      available: true,
      items: [{
        ...stock,
        t0: {
          verdict: "可正T(低吸)",
          reason: "超跌并止跌",
          gates: [],
          signals: [],
          ma: { MA5: 12, MA10: 12, MA20: 12, bias20: 0 },
          intraday: {
            high: 12.5,
            low: 11.5,
            amplitude: 8,
            vwap: 12,
            vol_ratio: 1.2,
            bias_vwap: -2,
            bars: 80,
            vwap_trend: "走平",
            vwap_slope_pct: 0,
            recent_volume_ratio: 1.1,
            same_time_volume_ratio: 0.9,
            same_time_volume_days: 5,
            intraday_atr_pct: 0.2,
            gross_vwap_space_pct: 2,
            net_vwap_space_pct: 1.7,
            estimated_round_trip_cost_bps: 30,
          },
          execution: {
            requires_sellable_inventory: true,
            inventory_verified: false,
            note: "A股T+1执行条件说明",
          },
          disclaimer: "仅技术参考",
        },
      }],
    });

    render(<TechMonitor />);

    expect(await screen.findByText("做T提醒")).toBeInTheDocument();
    expect(screen.getAllByText("可正T(低吸)").some((node) => !node.closest("[hidden]"))).toBe(true);
    expect(screen.getAllByText("超跌并止跌").some((node) => !node.closest("[hidden]"))).toBe(true);
    expect(screen.getByText(/VWAP趋势/)).not.toBeVisible();
    expect(screen.getByText(/同刻量能/)).not.toBeVisible();
    expect(screen.getByText(/回归空间净值/)).not.toBeVisible();
  });

  it("hides detailed indicator diagnostics and retains only action reminders", async () => {
    localStorage.setItem("tech_monitor_codes", JSON.stringify(["sz300136"]));
    configureApi(["sz300136"], {
      available: true,
      items: [{
        ...stock,
        quote_time: "2026-12-17 10:00:00",
        t0_levels: {
          code: "sz300136",
          as_of: "2026-12-17 10:00",
          close: 12.34,
          today_high: 12.6,
          today_low: 12.1,
          week_high: 13.2,
          week_low: 11.5,
          periods: [{
            period: "m15",
            last_dt: "2026-12-17 10:00",
            close: 12.34,
            dif: 0.012,
            dea: 0.01,
            hist: 0.004,
            state: "金叉区",
            zero: "零轴上",
            next_cross: 12.21,
            hold2_cross: 12.26,
            hold4_cross: 12.3,
            today_high: 12.6,
            today_low: 12.1,
          }],
          buy_refs: [],
          sell_refs: [{
            period: "m15",
            state: "金叉区",
            zero: "零轴上",
            next_bar_price: 12.21,
            hold2_price: 12.26,
            hold4_price: 12.3,
          }],
          note: "仅技术参考",
        },
        t0_boll: [{
          period: "m30",
          last_dt: "2026-12-17 10:00",
          close: 9.5,
          low: 8,
          mid: 9.975,
          std: 0.4,
          top2: 10.775,
          dn2: 9.175,
          dn3: 8.775,
          width: 20,
          gj: 0.08,
          gj_pct: 8.2,
          position: "盘中破下轨收回",
          break_band_now: true,
          b_cond_now: false,
          k3: 3,
          recent_signals: [{ dt: "2026-12-17 10:00", kind: "强买", price: 9.5, close: 9.5 }],
        }],
      }],
    });

    render(<TechMonitor />);

    expect(await screen.findByText("买入 / 卖出 / 做T提醒")).toBeInTheDocument();
  });

});
