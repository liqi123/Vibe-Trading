import { useEffect, useMemo, useRef, useState } from "react";

// ---------------------------------------------------------------------------
// 分时图（价格 + 分时均价 + 昨收基线 + 分时量柱）
//
// 为什么自己画 SVG 而不用 echarts：
//   工作台一次要渲染多只持仓的分时，echarts 每个实例 init/dispose 成本高，
//   且 10s 轮询会让实例反复重建。纯 SVG 走 DOM diff，5 张图也几乎无感。
//
// 口径：
//   p = 该分钟价格；a = 分时均价（累计额 / 累计量）；v = 该分钟成交量（手）
//   昨收线为基准虚线；红涨绿跌（中国习惯）
// ---------------------------------------------------------------------------

export interface MinutePoint {
  /** HH:MM */
  t: string;
  /** 价格 */
  p: number;
  /** 该分钟成交量（手） */
  v: number;
  /** 分时均价 */
  a: number;
}

interface Props {
  bars: MinutePoint[];
  prevClose?: number | null;
  /** 整体高度（价格区 + 量区） */
  height?: number;
}

const UP = "#dc2626";
const DOWN = "#16a34a";
const AVG = "#f59e0b";
const AXIS = "#9ca3af";

/** 交易分钟轴：把午休压缩掉，9:30→0，11:30→120，13:00→121，15:00→241。 */
function minuteAxis(t: string): number {
  const [hh, mm] = t.split(":").map(Number);
  const abs = hh * 60 + mm;
  const open = 9 * 60 + 30;
  if (abs <= 11 * 60 + 30) return abs - open;
  if (abs >= 13 * 60) return 121 + (abs - 13 * 60);
  return abs - open;
}

const AXIS_MAX = 241;

export function MinuteTrend({ bars, prevClose, height = 172 }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const geo = useMemo(() => {
    const n = bars.length;
    if (!w || n < 2) return null;

    const padL = 2;
    const padR = 54; // 右侧价格/涨跌幅
    const priceTop = 6;
    const priceH = Math.round((height - 30) * 0.6);
    const volTop = priceTop + priceH + 10;
    const volH = Math.max(24, height - volTop - 16);

    const plotW = w - padL - padR;
    let lo = Infinity;
    let hi = -Infinity;
    for (const b of bars) {
      if (b.p < lo) lo = b.p;
      if (b.p > hi) hi = b.p;
      if (b.a < lo) lo = b.a;
      if (b.a > hi) hi = b.a;
    }
    if (prevClose != null && prevClose > 0) {
      lo = Math.min(lo, prevClose);
      hi = Math.max(hi, prevClose);
    }
    if (hi - lo < 1e-6) {
      hi += 0.01;
      lo -= 0.01;
    }
    const pad = (hi - lo) * 0.12;
    lo -= pad;
    hi += pad;

    const x = (m: number) => padL + (Math.min(AXIS_MAX, Math.max(0, m)) / AXIS_MAX) * plotW;
    const y = (p: number) => priceTop + ((hi - p) / (hi - lo)) * priceH;

    const maxV = Math.max(...bars.map((b) => b.v), 1);

    // 量能均线（5 分钟均量）：分时量能的标准画法，看放量/缩量
    const volMA: number[] = [];
    for (let i = 0; i < bars.length; i++) {
      const from = Math.max(0, i - 4);
      let s = 0;
      for (let k = from; k <= i; k++) s += bars[k].v;
      volMA.push(s / (i - from + 1));
    }
    const maxVAll = Math.max(maxV, ...volMA);
    const yVAll = (v: number) => volTop + volH - (v / maxVAll) * volH;

    const px = bars.map((b) => x(minuteAxis(b.t)));
    const py = bars.map((b) => y(b.p));
    const ay = bars.map((b) => y(b.a));

    const line = (arr: number[]) =>
      arr.map((v, i) => `${i === 0 ? "M" : "L"}${px[i].toFixed(1)},${v.toFixed(1)}`).join("");
    const pricePath = line(py);
    const avgPath = line(ay);
    const baseY = prevClose != null && prevClose > 0 ? y(prevClose) : null;
    const areaPath = `${pricePath}L${px[px.length - 1].toFixed(1)},${(priceTop + priceH).toFixed(1)}L${px[0].toFixed(1)},${(priceTop + priceH).toFixed(1)}Z`;

    // 量柱：按分钟对前价的涨跌上色
    const volBars = bars.map((b, i) => {
      const up = i === 0 ? b.p >= (prevClose ?? b.p) : b.p >= bars[i - 1].p;
      const bw = Math.max(0.8, Math.min(3, plotW / n - 0.6));
      return {
        x: px[i] - bw / 2,
        w: bw,
        y: yVAll(b.v),
        h: Math.max(0.8, volTop + volH - yVAll(b.v)),
        up,
      };
    });

    const volMAPath = volMA
      .map((v, i) => `${i === 0 ? "M" : "L"}${px[i].toFixed(1)},${yVAll(v).toFixed(1)}`)
      .join("");

    const last = bars[n - 1];
    const up = prevClose != null && prevClose > 0 ? last.p >= prevClose : true;
    const lineColor = up ? UP : DOWN;
    const pct =
      prevClose != null && prevClose > 0 ? ((last.p - prevClose) / prevClose) * 100 : null;

    return {
      px, py, pricePath, avgPath, areaPath, baseY, volBars, volMAPath, volTop, volTopEnd: volTop + volH,
      priceTop, priceH, padL, padR, plotW, w, lo, hi,
      last, up, lineColor, pct,
      gridYs: [lo + (hi - lo) * 0.25, lo + (hi - lo) * 0.5, lo + (hi - lo) * 0.75],
    };
  }, [bars, prevClose, w, height]);

  if (!geo) {
    return (
      <div
        ref={wrapRef}
        style={{ height }}
        className="flex items-center justify-center text-[11px] text-muted-foreground/70"
      >
        {bars.length ? "—" : "暂无分时数据"}
      </div>
    );
  }

  const hp = hover != null ? bars[hover] : null;
  const hx = hover != null ? geo.px[hover] : 0;
  const hy = hover != null ? geo.py[hover] : 0;

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < geo.px.length; i++) {
      const d = Math.abs(geo.px[i] - mx);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    setHover(best);
  };

  return (
    <div ref={wrapRef} className="relative select-none">
      <svg
        width="100%"
        height={height}
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
        style={{ display: "block", cursor: "crosshair" }}
      >
        <defs>
          <linearGradient id="mtFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={geo.up ? UP : DOWN} stopOpacity={0.18} />
            <stop offset="100%" stopColor={geo.up ? UP : DOWN} stopOpacity={0.01} />
          </linearGradient>
        </defs>

        {/* 横向网格 */}
        {geo.gridYs.map((gy, i) => (
          <line
            key={i}
            x1={geo.padL}
            x2={geo.w - geo.padR}
            y1={gy}
            y2={gy}
            stroke="#e5e7eb"
            strokeWidth={1}
            strokeDasharray="3 3"
          />
        ))}

        {/* 昨收基线 */}
        {geo.baseY != null && (
          <>
            <line
              x1={geo.padL}
              x2={geo.w - geo.padR}
              y1={geo.baseY}
              y2={geo.baseY}
              stroke={AXIS}
              strokeWidth={1}
              strokeDasharray="4 3"
            />
            <text
              x={geo.w - geo.padR + 3}
              y={geo.baseY + 3}
              fontSize={9}
              fill={AXIS}
              fontFamily="var(--font-mono, monospace)"
            >
              {prevClose?.toFixed(2)}
            </text>
          </>
        )}

        {/* 价格面积 + 价格线 */}
        <path d={geo.areaPath} fill="url(#mtFill)" />
        <path d={geo.pricePath} fill="none" stroke={geo.lineColor} strokeWidth={1.4} />

        {/* 分时均价线 */}
        <path d={geo.avgPath} fill="none" stroke={AVG} strokeWidth={1} opacity={0.9} />

        {/* 分时量柱 + 量能均线 */}
        {geo.volBars.map((b, i) => (
          <rect
            key={i}
            x={b.x}
            y={b.y}
            width={b.w}
            height={b.h}
            fill={b.up ? UP : DOWN}
            opacity={0.55}
          />
        ))}
        <path d={geo.volMAPath} fill="none" stroke="#f59e0b" strokeWidth={1} opacity={0.95} />

        {/* 量区分隔线 */}
        <line
          x1={geo.padL}
          x2={geo.w - geo.padR}
          y1={geo.volTop}
          y2={geo.volTop}
          stroke="#e5e7eb"
          strokeWidth={1}
        />

        {/* 时间轴 */}
        {[
          { m: 0, label: "09:30" },
          { m: 60, label: "10:30" },
          { m: 120, label: "11:30/13:00" },
          { m: 181, label: "14:00" },
          { m: 241, label: "15:00" },
        ].map((tk) => (
          <text
            key={tk.m}
            x={geo.padL + (tk.m / AXIS_MAX) * geo.plotW}
            y={height - 3}
            fontSize={9}
            fill={AXIS}
            textAnchor={
              tk.m === 0 ? "start" : tk.m >= 241 ? "end" : tk.m === 120 ? "middle" : "middle"
            }
            fontFamily="var(--font-mono, monospace)"
          >
            {tk.label}
          </text>
        ))}

        {/* 右侧当前价 + 涨跌幅 */}
        <text
          x={geo.w - geo.padR + 3}
          y={geo.priceTop + 9}
          fontSize={11}
          fontWeight={700}
          fill={geo.lineColor}
          fontFamily="var(--font-mono, monospace)"
        >
          {geo.last.p.toFixed(2)}
        </text>
        {geo.pct != null && (
          <text
            x={geo.w - geo.padR + 3}
            y={geo.priceTop + 21}
            fontSize={9.5}
            fill={geo.lineColor}
            fontFamily="var(--font-mono, monospace)"
          >
            {geo.pct >= 0 ? "+" : ""}
            {geo.pct.toFixed(2)}%
          </text>
        )}

        {/* 悬停十字线 */}
        {hover != null && hp && (
          <g>
            <line
              x1={hx}
              x2={hx}
              y1={geo.priceTop}
              y2={geo.volTopEnd}
              stroke="#9ca3af"
              strokeWidth={1}
              strokeDasharray="3 2"
            />
            <circle cx={hx} cy={hy} r={2.6} fill={geo.lineColor} stroke="#fff" strokeWidth={1} />
            <circle cx={hx} cy={geo.py[hover]} r={0} />
            <circle cx={hx} cy={geo.py[hover]} r={2.6} fill={geo.lineColor} />
          </g>
        )}
      </svg>

      {/* 悬停信息 */}
      {hover != null && hp && (
        <div
          className="pointer-events-none absolute z-10 rounded-md border bg-card px-2 py-1.5 text-[10.5px] shadow-lg"
          style={{
            left: Math.min(Math.max(0, hx - 60), Math.max(0, geo.w - 130)),
            top: 2,
          }}
        >
          <div className="font-mono font-semibold tabular-nums">
            {hp.t}
            <span className="ml-2" style={{ color: geo.lineColor }}>
              {hp.p.toFixed(2)}
            </span>
            {geo.pct != null && prevClose != null && prevClose > 0 && (
              <span className="ml-1.5" style={{ color: hp.p >= prevClose ? UP : DOWN }}>
                {(((hp.p - prevClose) / prevClose) * 100).toFixed(2)}%
              </span>
            )}
          </div>
          <div className="mt-0.5 flex items-center gap-2 text-muted-foreground">
            <span className="font-mono tabular-nums">
              均价 <span style={{ color: AVG }}>{hp.a.toFixed(3)}</span>
            </span>
            <span className="font-mono tabular-nums">
              量 <span className="text-foreground">{hp.v.toLocaleString()}</span> 手
            </span>
          </div>        </div>
      )}
    </div>
  );
}
