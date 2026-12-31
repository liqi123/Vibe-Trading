import {
  Children,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  GripVertical,
  Maximize2,
} from "lucide-react";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// 工作台模块化布局（@dnd-kit 驱动）
//
// 面板写死在 JSX 里，不改内部结构；外层用 ModuleSection 包裹。拖拽排序时
// 先把 children 按 layout.order 真实重排，使 DOM 顺序 = items 顺序（关键：
// 不再用 CSS order，否则 dnd-kit 按 DOM 位置算让位会与视觉顺序错位）。
// 拖拽用 DragOverlay 渲染轻量浮层跟手，原卡片半透明占位，避免拖动大模型卡顿。
// 顺序 / 显隐 / 宽度存 localStorage，刷新后保持。
//
// 宽度档位（36 列基准）：36=通栏 24=2/3 18=半宽 12=1/3 9=1/4 6=1/6。
// 网格共 36 列，6 / 9 / 12 / 18 / 24 全部整除 36 →
// 第一排 holdings 18 + tech 9 + watchlist 9 = 36，
// 第二排 6 张各 6 = 36，两排都精确铺满且等宽。
// 相邻模块宽度相加不超过 36 时自动并排 —— 缩短一个模块即可腾出位置放别的。
//
// 新增模块：JSX 加一个 <ModuleSection id="新id">…</ModuleSection>，
// 并在 MODULE_TITLES / DEFAULT_MODULE_IDS 登记即可 —— useModuleLayout
// 会自动把新 id 补到顺序末尾，老用户的持久化数据不会丢新模块。
// ---------------------------------------------------------------------------

// v9：第二排按「各卡内容的实际宽度」分配，不再一律 1/6。
//   根因：成交额榜内容只有 ~217px（序号/名称/成交额/涨跌幅），给它 1/6(=330px)
//   就会多出 100+px 的空气（用户截图里箭头指的那块）；而板块进攻顺序/盘口异动/
//   涨幅猎手内容多，1/6 放不下 → 列被隐藏。两头都难受。
//   现按 2120px 视口实测的内容宽度分配：
//     volume 4(≈内容185) | attack 9(≈内容369) | changes 10(≈内容434)
//     gainers 8(≈内容355) | movers 5(≈内容211) → 合计 36
//   任何宽度改动都通过「差额补偿」自动转给同排相邻卡片，保证每排列数和恒等于 36
//   （否则 grid 尾部留白 → 用户看到的「右边空着很大」/ 溢出换行 → 多出一排）。
// 2026-12-20：涨停梯队卡下线 → 第二排少一块，其 6 列按内容比例分给同排其余卡，
//   保证第二排仍是 36 列（否则一屏视图右侧空一块）。
// v12：模块集合变了（少 ladder）→ 旧的 v11 持久化数据里的 order/widths 已不适用，
//   换 key 重置，避免旧宽度把第二排撑不满。
// v13：默认布局按「高度/宽度均衡」重新分组，旧 v12 顺序不再适用 → 换 key 重置。
//   第一排（短卡）：我的持仓 + 自选观察池 + 盘中异动 + 实时成交额榜
//   第二排（长滚动卡）：技术指标监控 + 全市场盘口异动 + 实时涨幅猎手 + 板块进攻顺序
//   两排模板宽度各自合计 36：16+8+7+5 / 9+10+8+9。
// v14：第二排技术指标监控调到第一位 → 换 key 重置顺序。
const STORAGE_KEY = "wb.moduleLayout.v14";

/** 网格总列数。列跨度以「列数」表示，由 CSS 变量 --wb-span 传给 grid-column。 */
export const GRID_COLS = 36;

/** 宽度档位（36 列基准）：36=通栏 24=2/3 18=半宽 16=略窄半宽 12=1/3 9=1/4 6=1/6；10/8/7/5/4 用于按内容精细分配 */
export const MODULE_WIDTHS = [36, 24, 18, 16, 12, 10, 9, 8, 7, 6, 5, 4] as const;
/** 单个模块的最小列跨度（再窄就没法看了）。 */
const MIN_SPAN = 3;
const DEFAULT_WIDTHS: Record<string, number> = {
  holdings: 16,
  watchlist: 8,
  movers: 7,
  volume: 5,
  changes: 10,
  gainers: 8,
  attack: 9,
  tech: 9,
};
/** 模板宽度（自动排版用它分行，避免被用户改坏的当前宽度固化）。 */
export const DEFAULT_MODULE_WIDTHS = DEFAULT_WIDTHS;
/**
 * 宽度以「列数」表示（网格共 36 列），由 CSS 变量 --wb-span 传给 grid-column。
 * 不能用 Tailwind 的 col-span-[36] 任意值 —— Tailwind 3 不为 grid-column 生成
 * 任意值 class（实测 dist CSS 里没有该规则），会导致所有模块塌成 1 列。
 */

/** 自定义像素尺寸（自由布局下拖拽手柄调整，覆盖宽度档位）。 */
export interface ModuleSize { w: number; h: number }

export interface ModuleLayout {
  order: string[];
  hidden: string[];
  widths: Record<string, number>;
  sizes: Record<string, ModuleSize>;
  /** 「盘中异动 ↔ 板块进攻顺序」已交换过一次（2026-12-20）。见 SWAPPED_FIELD。 */
  swapped?: boolean;
}

export const DEFAULT_MODULE_IDS = [
  "holdings",
  "watchlist",
  "movers",
  "volume",
  "tech",
  "changes",
  "gainers",
  "attack",
] as const;

/**
 * 一次性顺序调整：2026-12-20 用户要求「把盘中异动和板块进攻顺序互换个位置」。
 *
 * 实现方式：读取持久化顺序后，若数据里还没标记 swapped，就把 order 里 attack 与 movers
 * 两个 id 的**位置**对调一次，并把 swapped 写回持久化数据。
 *   - 标记存在布局数据里（而不是单独的 localStorage key）：useState 初始化器在
 *     React StrictMode 下会被调用两次，第二次读到的仍是旧 payload → 两次都执行交换 →
 *     结果一致（交换是幂等的对合运算）；若用外部 key，第一次置位会让第二次跳过交换 →
 *     反而退回旧顺序。
 *   - 只换一次：用户之后自己拖的顺序不会被覆盖。
 */
const SWAPPED_FIELD = "swapped" as const;

export const MODULE_TITLES: Record<string, string> = {
  holdings: "我的持仓",
  tech: "技术指标监控",
  attack: "板块进攻顺序",
  watchlist: "自选观察池",
  changes: "全市场盘口异动",
  gainers: "实时涨幅猎手",
  movers: "盘中异动",
  volume: "实时成交额榜",
};

function defaultLayout(): ModuleLayout {
  return {
    order: [...DEFAULT_MODULE_IDS],
    hidden: [],
    widths: { ...DEFAULT_WIDTHS },
    sizes: {},
    // 默认顺序已是新顺序（movers 在前）→ 直接标记为「已交换」，避免下次加载又换一次
    [SWAPPED_FIELD]: true,
  };
}

/**
 * 按 order + widths 模拟 grid 排布，返回每一排的模块 id 列表。
 * grid 是「顺序流式放置」：放不下就换排，所以排的边界由累加列数决定。
 */
function packRows(order: string[], widths: Record<string, number>): string[][] {
  const rows: string[][] = [];
  let cur: string[] = [];
  let sum = 0;
  for (const id of order) {
    const w = widths[id] ?? DEFAULT_WIDTHS[id] ?? GRID_COLS;
    if (cur.length && sum + w > GRID_COLS) {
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
 * 宽度差额补偿：某模块宽度变化产生的差额，转移给**同排相邻模块**，
 * 保证每一排的列数之和恒等于 GRID_COLS。
 *   - 不补偿 → 该排总列数 ≠ 36 → grid 尾部留白（用户看到的「右边空着很大」）或溢出换行（多出一排）
 *   - 先找同排后面的模块，再找前面的；每个模块最多收到 MIN_SPAN 的宽度
 * 顺序变化（拖拽排序）或隐藏模块后，也用 normalizeWidths 重新配平。
 */
function compensateWidths(
  order: string[],
  widths: Record<string, number>,
  id: string,
  delta: number,
): Record<string, number> {
  const out: Record<string, number> = { ...widths };
  if (!delta) return out;
  const row = packRows(order, out).find((r) => r.includes(id));
  if (!row) return out;
  const i = row.indexOf(id);
  // 优先把差额给同排后面的卡片（视觉上「让别的容器宽点」），再给前面的
  const candidates = [...row.slice(i + 1), ...row.slice(0, i).reverse()];
  let remaining = delta;
  for (const cid of candidates) {
    if (remaining === 0) break;
    const cur = out[cid] ?? DEFAULT_WIDTHS[cid] ?? GRID_COLS;
    if (remaining > 0) {
      const take = Math.min(remaining, cur - MIN_SPAN);
      if (take <= 0) continue;
      out[cid] = cur - take;
      remaining -= take;
    } else {
      const give = Math.min(-remaining, GRID_COLS - cur);
      if (give <= 0) continue;
      out[cid] = cur + give;
      remaining += give;
    }
  }
  return out;
}

/**
 * 设置某模块宽度：差额自动补偿给同排相邻卡片，保证每排正好排满 36 列。
 * 用户把一张卡拉宽 → 同排的另一张自动让出宽度（正是「让别的容器宽点」）。
 */
function applyWidth(layout: ModuleLayout, id: string, span: number): ModuleLayout {
  const cur = layout.widths[id] ?? DEFAULT_WIDTHS[id] ?? GRID_COLS;
  if (cur === span) return layout;
  const widths = compensateWidths(layout.order, layout.widths, id, span - cur);
  widths[id] = span;
  return { ...layout, widths: normalizeWidths(layout.order, widths) };
}

/**
 * 归一化：把每排列数和修正为正好 GRID_COLS（差额给该排最后一格）。
 * 用于拖拽排序 / 隐藏模块 / 读取旧数据后，保证没有半排空位。
 */function normalizeWidths(order: string[], widths: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = { ...widths };
  for (const row of packRows(order, out)) {
    if (row.length === 0) continue;
    const total = row.reduce((a, id) => a + (out[id] ?? 0), 0);
    if (total === GRID_COLS) continue;
    const last = row[row.length - 1];
    const others = total - (out[last] ?? 0);
    out[last] = Math.max(MIN_SPAN, GRID_COLS - others);
  }
  return out;
}

/**
 * 读取持久化布局。首次读到旧数据（无 swapped 标记）时，
 * 执行一次「盘中异动 ↔ 板块进攻顺序」位置对调，**并同步写回 localStorage**。
 *
 * 为什么写回要同步做（而不是靠后面的 useEffect 落盘）：
 *   useState 的初始化器在 React StrictMode 下会被调用两次。两次都读同一份旧
 *   payload → 都会执行交换 → 交换是「对合」运算（换两次=原样）→ 第二次把第一次
 *   的结果又换回去，最终拿到旧顺序。同步写回后，第二次调用读到的是已标记、
 *   已交换的新 payload → 跳过交换 → 两次结果一致。
 */
function loadLayout(): ModuleLayout {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...defaultLayout(), [SWAPPED_FIELD]: true };
    const parsed = JSON.parse(raw) as Partial<ModuleLayout>;
    const valid = new Set<string>(DEFAULT_MODULE_IDS);
    let order: string[] = [];
    for (const id of Array.isArray(parsed.order) ? parsed.order : []) {
      if (typeof id === "string" && valid.has(id) && !order.includes(id)) order.push(id);
    }
    for (const id of DEFAULT_MODULE_IDS) if (!order.includes(id)) order.push(id);
    // 一次性交换：盘中异动 ↔ 板块进攻顺序（2026-12-20 用户要求）
    const needSwap = !parsed[SWAPPED_FIELD];
    if (needSwap) {
      const ia = order.indexOf("attack");
      const im = order.indexOf("movers");
      if (ia >= 0 && im >= 0) {
        [order[ia], order[im]] = [order[im], order[ia]];
      }
    }
    // 隐藏功能已下线（布局编辑入口移除），但 localStorage 里可能残留老用户隐藏过的模块
    // → 加载时一律清空，避免某张卡永久看不到、又没有入口恢复。
    const hidden: string[] = [];
    const widths: Record<string, number> = { ...DEFAULT_WIDTHS };
    if (parsed.widths && typeof parsed.widths === "object") {
      for (const id of DEFAULT_MODULE_IDS) {
        const w = parsed.widths[id];
        if (typeof w === "number" && (MODULE_WIDTHS as readonly number[]).includes(w)) widths[id] = w;
      }
    }
    const sizes: Record<string, ModuleSize> = {};
    if (parsed.sizes && typeof parsed.sizes === "object") {
      for (const id of DEFAULT_MODULE_IDS) {
        const s = parsed.sizes[id];
        if (s && typeof s.w === "number" && typeof s.h === "number") sizes[id] = { w: s.w, h: s.h };
      }
    }
    // 自愈：配平每排列数列数（只清宽度，保留用户拖出来的卡片高度）
    const result: ModuleLayout = {
      order,
      hidden,
      widths: normalizeWidths(order, widths),
      sizes,
      [SWAPPED_FIELD]: true,
    };
    // 同步落盘：标记已交换 + 新顺序（见函数注释）
    if (needSwap) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(result));
      } catch {
        /* localStorage 不可用时静默降级 */
      }
    }
    return result;
  } catch {
    return { ...defaultLayout(), [SWAPPED_FIELD]: true };
  }
}

export function useModuleLayout() {
  const [layout, setLayout] = useState<ModuleLayout>(loadLayout);
  // 自动排版：按内容宽度自动分配列跨度。用户手动改过宽度后关闭，避免互相打架；
  // 点「重置」恢复默认并重新开启。
  const [auto, setAuto] = useState(true);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
    } catch {
      /* localStorage 不可用时静默降级 */
    }
  }, [layout]);

  const move = (from: string, to: string) => {
    if (from === to) return;
    setLayout((l) => {
      const fromIdx = l.order.indexOf(from);
      const toIdx = l.order.indexOf(to);
      if (fromIdx < 0 || toIdx < 0) return l;
      const order = arrayMove(l.order, fromIdx, toIdx);
      // 顺序变了 → 各排的列数组合也变了 → 重新配平（差额给每排最后一格）
      return { ...l, order, widths: normalizeWidths(order, l.widths) };
    });
  };

  const setWidth = (id: string, span: number) => {
    setAuto(false);
    setLayout((l) => applyWidth(l, id, span));
  };

  /** 自动排版写回：直接落宽度，不再做差额补偿（补偿由分配算法保证每排正好排满）。 */
  const applyAutoWidths = (widths: Record<string, number>) => {
    setLayout((l) => {
      const next: Record<string, number> = { ...l.widths };
      for (const id of Object.keys(widths)) next[id] = widths[id];
      return { ...l, widths: next };
    });
  };
  const setSize = (id: string, size: ModuleSize) => {
    setLayout((l) => ({ ...l, sizes: { ...l.sizes, [id]: size } }));
  };
  /**
   * 双击把手 = 恢复默认：清掉该卡的自定义尺寸，并重新交回自动排版接管宽度。
   * （手动拖拽缩放会把 auto 关掉走手动模式；原来靠编辑模式的「重置」按钮恢复，
   *    该入口 2026-12-20 下线 → 双击把手成为唯一的恢复路径。）
   */
  const clearSize = (id: string) => {
    setAuto(true);
    setLayout((l) => {
      const sizes = { ...l.sizes };
      delete sizes[id];
      return { ...l, sizes };
    });
  };

  return {
    layout,
    auto,
    move,
    setWidth,
    applyAutoWidths,
    setSize,
    clearSize,
  };
}

export type ModuleLayoutApi = ReturnType<typeof useModuleLayout>;

/** 是否允许拖拽缩放（一屏视图禁用，自由布局启用）。 */
const ResizableContext = createContext(false);

/** DnD 上下文：包住所有 ModuleSection。 */
export function ModuleDndContext({
  api,
  children,
  resizable = true,
}: {
  api: ModuleLayoutApi;
  children: ReactNode;
  resizable?: boolean;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const [activeId, setActiveId] = useState<string | null>(null);

  // 关键：children 按 layout.order 真实重排后再渲染，让 DOM 顺序 = items 顺序。
  // 原来靠 CSS order 改视觉顺序，DOM 仍写死，dnd-kit 的让位/碰撞按 DOM 位置算，
  // 两者不一致就会跳位、拖不顺畅。
  const orderedChildren = useMemo(() => {
    const arr = Children.toArray(children).filter(isValidElement) as React.ReactElement<{ id?: string }>[];
    const rank = (id: string) => {
      const i = api.layout.order.indexOf(id);
      return i < 0 ? 999 : i;
    };
    return [...arr].sort(
      (a, b) => rank(String(a.props.id ?? "")) - rank(String(b.props.id ?? "")),
    );
  }, [children, api.layout.order]);

  const handleDragStart = ({ active }: DragStartEvent) => setActiveId(String(active.id));
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    setActiveId(null);
    if (over && active.id !== over.id) api.move(String(active.id), String(over.id));
  };

  return (
    <ResizableContext.Provider value={resizable}>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={() => setActiveId(null)}
      >
        <SortableContext items={api.layout.order} strategy={rectSortingStrategy}>
          {orderedChildren}
        </SortableContext>
        <DragOverlay dropAnimation={null}>
          {activeId ? (
            <div
              className="rounded-lg border-2 border-amber-400 bg-card px-3 py-1.5 text-[11px] font-semibold text-amber-900 shadow-xl flex items-center gap-1.5 pointer-events-none"
            >
              <GripVertical className="h-3.5 w-3.5" />
              {MODULE_TITLES[activeId] ?? activeId}
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </ResizableContext.Provider>
  );
}

/** 拖拽壳：编辑模式显示手柄/上移/下移/改宽度/隐藏；隐藏块在编辑模式显示占位可恢复。 */
export function ModuleSection({
  id,
  api,
  children,
  hasTable,
}: {
  id: string;
  api: ModuleLayoutApi;
  children: ReactNode;
  /** 该模块在有数据时渲染表格。自动排版据此区分「列表卡（弹性）」与「表格卡（按内容宽度）」。 */
  hasTable?: boolean;
}) {
  const { layout, setWidth, setSize, clearSize } = api;
  const resizable = useContext(ResizableContext);
  const hidden = layout.hidden.includes(id);
  const width = layout.widths[id] ?? 36;
  const size = layout.sizes[id];

  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled: !resizable });

  const nodeRef = useRef<HTMLDivElement | null>(null);
  const setRefs = (node: HTMLDivElement | null) => {
    nodeRef.current = node;
    setNodeRef(node);
  };

  // 横向拖动缩放（grid 布局）：横向拖动吸附到最近宽度档位（6/9/12/18/24/36），保证一排整齐；纵向自由调高度。
  const onResizeStart = (e: ReactPointerEvent<HTMLSpanElement>) => {
    if (!resizable || !nodeRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const rect = nodeRef.current.getBoundingClientRect();
    const parent = nodeRef.current.parentElement;
    const startH = rect.height;
    // 单列宽 = (容器宽 - (GRID_COLS-1)×gap) / GRID_COLS，gap=0.75rem=12px
    const gap = 12;
    const parentW = parent ? parent.clientWidth : window.innerWidth;
    const colW = (parentW - gap * (GRID_COLS - 1)) / GRID_COLS;
    const onMove = (ev: PointerEvent) => {
      // 横向：目标宽度换算成列数，吸附到最近档位
      const targetW = rect.width + (ev.clientX - startX);
      const spanRaw = (targetW + gap) / (colW + gap);
      let span: (typeof MODULE_WIDTHS)[number] = 6;
      for (const s of MODULE_WIDTHS) {
        if (Math.abs(s - spanRaw) < Math.abs(span - spanRaw)) span = s;
      }
      setWidth(id, span);
      // 纵向：高度像素自由
      const h = Math.max(140, Math.min(window.innerHeight - 40, startH + ev.clientY - startY));
      setSize(id, { w: Math.round(rect.width), h: Math.round(h) });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const style: React.CSSProperties = {
    // DOM 顺序已由 ModuleDndContext 按 layout.order 排好，不再用 CSS order。
    // 用 DragOverlay 时原卡片留在原位做占位（不跟随 transform），只降透明度。
    transform: isDragging ? undefined : CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.3 : undefined,
    // 列跨度：CSS 变量 → index.css 里 grid-column: span var(--wb-span)。
    // 纯 Grid 布局，不再内联 width/flex —— 否则会和 grid-column 打架，
    // 导致同排卡片宽度不一致 / 溢出换行。
    "--wb-span": String(width),
    ...(size && resizable ? { height: size.h } : {}),
  } as unknown as React.CSSProperties;

  return (
    <div
      ref={setRefs}
      style={style}
      data-module={id}
      data-has-table={hasTable ? "1" : undefined}
      className={cn(
        "relative min-w-0",
        isDragging && "shadow-xl rounded-lg ring-2 ring-amber-400 bg-card",
      )}
    >
      {hidden ? null : children}
      {/* 操作把手指：卡片右上角、紧贴卡片。左=拖动位置，右=调整大小（双击还原） */}
      {!hidden && resizable && (
        <div className="absolute -top-1 right-1 z-30 flex items-center gap-0.5 rounded-md border border-primary/40 bg-card/95 p-0.5 shadow-sm">
          <span
            ref={setActivatorNodeRef}
            {...attributes}
            {...listeners}
            title="按住拖动卡片位置"
            className="flex h-5 w-5 items-center justify-center rounded text-primary hover:bg-primary/15 cursor-grab active:cursor-grabbing touch-none select-none"
          >
            <GripVertical className="h-3.5 w-3.5 pointer-events-none" />
          </span>
          <span
            onPointerDown={onResizeStart}
            onDoubleClick={() => clearSize(id)}
            title="按住拖动调整卡片大小 · 双击恢复默认"
            className="flex h-5 w-5 items-center justify-center rounded text-primary hover:bg-primary/15 cursor-nwse-resize touch-none select-none"
          >
            <Maximize2 className="h-3.5 w-3.5 pointer-events-none" />
          </span>
        </div>
      )}
    </div>
  );
}
