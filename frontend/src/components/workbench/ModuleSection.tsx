import { useEffect, useState, type ReactNode } from "react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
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
  ArrowDown,
  ArrowUp,
  Eye,
  EyeOff,
  GripVertical,
  Maximize2,
  RotateCcw,
  SlidersHorizontal,
} from "lucide-react";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// 工作台模块化布局（@dnd-kit 驱动）
//
// 面板写死在 JSX 里，不改内部结构；外层用 ModuleSection 包裹，靠 CSS
// `order` 决定视觉顺序。dnd-kit 的 items 数组 = order，二者始终一致，
// 因此 rect 碰撞检测与让路动画都按视觉顺序正确工作。拖拽带平滑过渡、
// 支持触屏与键盘；手柄单独绑定 listeners，不干扰面板内部交互。
// 顺序 / 显隐 / 宽度存 localStorage，刷新后保持。
//
// 宽度档位：12=通栏 6=半宽 8=三分之二 4=三分之一。外层 flex-wrap，
// 相邻模块宽度相加不超过 12 时自动并排 —— 缩短一个模块即可腾出位置放别的。
//
// 新增模块：JSX 加一个 <ModuleSection id="新id">…</ModuleSection>，
// 并在 MODULE_TITLES / DEFAULT_MODULE_IDS 登记即可 —— useModuleLayout
// 会自动把新 id 补到顺序末尾，老用户的持久化数据不会丢新模块。
// ---------------------------------------------------------------------------

const STORAGE_KEY = "wb.moduleLayout.v1";

/** 宽度档位：12=通栏 6=半宽 8=2/3 4=1/3 */
export const MODULE_WIDTHS = [12, 6, 8, 4] as const;
export const WIDTH_LABEL: Record<number, string> = { 12: "全", 6: "½", 8: "⅔", 4: "⅓" };
const DEFAULT_WIDTHS: Record<string, number> = {
  holdings: 6,
  tech: 6,
  ladder: 12,
  watchlist: 12,
  changes: 12,
  gainers: 12,
  intraday: 12,
};
const WIDTH_CLASS: Record<number, string> = {
  12: "w-full",
  6: "w-full xl:w-[calc(50%_-_0.375rem)]",
  8: "w-full xl:w-[calc(66.6667%_-_0.375rem)]",
  4: "w-full xl:w-[calc(33.3333%_-_0.375rem)]",
};

export interface ModuleLayout {
  order: string[];
  hidden: string[];
  widths: Record<string, number>;
}

export const DEFAULT_MODULE_IDS = [
  "holdings",
  "tech",
  "ladder",
  "watchlist",
  "changes",
  "gainers",
  "intraday",
] as const;

export const MODULE_TITLES: Record<string, string> = {
  holdings: "我的持仓",
  tech: "技术指标监控",
  ladder: "涨停梯队 / 板块进攻",
  watchlist: "自选观察池",
  changes: "全市场盘口异动",
  gainers: "实时涨幅猎手",
  intraday: "盘中异动 / 成交额榜",
};

function defaultLayout(): ModuleLayout {
  return { order: [...DEFAULT_MODULE_IDS], hidden: [], widths: { ...DEFAULT_WIDTHS } };
}

function loadLayout(): ModuleLayout {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultLayout();
    const parsed = JSON.parse(raw) as Partial<ModuleLayout>;
    const valid = new Set<string>(DEFAULT_MODULE_IDS);
    const order: string[] = [];
    for (const id of Array.isArray(parsed.order) ? parsed.order : []) {
      if (typeof id === "string" && valid.has(id) && !order.includes(id)) order.push(id);
    }
    for (const id of DEFAULT_MODULE_IDS) if (!order.includes(id)) order.push(id);
    const hidden = (Array.isArray(parsed.hidden) ? parsed.hidden : []).filter(
      (id): id is string => typeof id === "string" && valid.has(id),
    );
    const widths: Record<string, number> = { ...DEFAULT_WIDTHS };
    if (parsed.widths && typeof parsed.widths === "object") {
      for (const id of DEFAULT_MODULE_IDS) {
        const w = parsed.widths[id];
        if (typeof w === "number" && (MODULE_WIDTHS as readonly number[]).includes(w)) widths[id] = w;
      }
    }
    return { order, hidden, widths };
  } catch {
    return defaultLayout();
  }
}

export function useModuleLayout() {
  const [layout, setLayout] = useState<ModuleLayout>(loadLayout);
  const [editing, setEditing] = useState(false);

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
      return { ...l, order: arrayMove(l.order, fromIdx, toIdx) };
    });
  };

  const moveBy = (id: string, delta: number) => {
    setLayout((l) => {
      const i = l.order.indexOf(id);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= l.order.length) return l;
      return { ...l, order: arrayMove(l.order, i, j) };
    });
  };

  const toggleHidden = (id: string) => {
    setLayout((l) => ({
      ...l,
      hidden: l.hidden.includes(id)
        ? l.hidden.filter((x) => x !== id)
        : [...l.hidden, id],
    }));
  };

  const cycleWidth = (id: string) => {
    setLayout((l) => {
      const cur = l.widths[id] ?? 12;
      const idx = MODULE_WIDTHS.indexOf(cur as (typeof MODULE_WIDTHS)[number]);
      const next = MODULE_WIDTHS[(idx + 1) % MODULE_WIDTHS.length];
      return { ...l, widths: { ...l.widths, [id]: next } };
    });
  };

  const reset = () => setLayout(defaultLayout());

  return { layout, editing, setEditing, move, moveBy, toggleHidden, cycleWidth, reset };
}

export type ModuleLayoutApi = ReturnType<typeof useModuleLayout>;

/** DnD 上下文：包住所有 ModuleSection。 */
export function ModuleDndContext({
  api,
  children,
}: {
  api: ModuleLayoutApi;
  children: ReactNode;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) api.move(String(active.id), String(over.id));
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={handleDragEnd}
    >
      <SortableContext items={api.layout.order} strategy={rectSortingStrategy}>
        {children}
      </SortableContext>
    </DndContext>
  );
}

/** 拖拽壳：编辑模式显示手柄/上移/下移/改宽度/隐藏；隐藏块在编辑模式显示占位可恢复。 */
export function ModuleSection({
  id,
  api,
  children,
}: {
  id: string;
  api: ModuleLayoutApi;
  children: ReactNode;
}) {
  const { layout, editing, moveBy, toggleHidden, cycleWidth } = api;
  const order = layout.order.indexOf(id);
  const hidden = layout.hidden.includes(id);
  const width = layout.widths[id] ?? 12;
  const title = MODULE_TITLES[id] ?? id;

  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled: !editing });

  const style: React.CSSProperties = {
    // 状态条 order 默认 0；模块从 1 起，保证状态条永远吸顶在最前
    order: order < 0 ? 999 : order + 1,
    transform: CSS.Transform.toString(transform),
    transition,
    zIndex: isDragging ? 50 : undefined,
    opacity: isDragging ? 0.85 : undefined,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-module={id}
      className={cn(
        "relative min-w-0",
        WIDTH_CLASS[width] ?? WIDTH_CLASS[12],
        isDragging && "shadow-xl rounded-lg ring-2 ring-amber-400 bg-card",
        editing && !isDragging && "rounded-lg outline outline-1 outline-dashed outline-amber-400/70",
      )}
    >
      {editing && (
        <div className="flex items-center gap-1.5 mb-1.5 px-2 py-1 rounded-md border border-amber-200 bg-amber-50 text-amber-900 text-[11px]">
          <span
            ref={setActivatorNodeRef}
            {...attributes}
            {...listeners}
            className="cursor-grab active:cursor-grabbing touch-none inline-flex items-center"
            title="按住拖动排序"
          >
            <GripVertical className="h-4 w-4" />
          </span>
          <span className="font-semibold truncate">{title}</span>
          <span className="ml-auto flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => cycleWidth(id)}
              title="切换卡片宽度（全 / 半 / 三分之二 / 三分之一）"
              className="rounded p-1 hover:bg-amber-100 inline-flex items-center gap-0.5"
            >
              <Maximize2 className="h-3.5 w-3.5" />
              <span className="font-mono text-[10px] w-3 text-center">{WIDTH_LABEL[width]}</span>
            </button>
            <button
              type="button"
              onClick={() => moveBy(id, -1)}
              title="上移"
              className="rounded p-1 hover:bg-amber-100"
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => moveBy(id, 1)}
              title="下移"
              className="rounded p-1 hover:bg-amber-100"
            >
              <ArrowDown className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => toggleHidden(id)}
              title={hidden ? "显示此模块" : "隐藏此模块"}
              className="rounded p-1 hover:bg-amber-100"
            >
              {hidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
            </button>
          </span>
        </div>
      )}
      {hidden ? (
        editing ? (
          <div className="rounded-lg border border-dashed border-amber-200 bg-muted/20 px-3 py-3 text-[11px] text-muted-foreground flex items-center gap-2">
            <EyeOff className="h-3.5 w-3.5" />
            已隐藏：{title}
            <button
              type="button"
              onClick={() => toggleHidden(id)}
              className="ml-auto rounded border px-2 py-0.5 hover:bg-muted"
            >
              恢复显示
            </button>
          </div>
        ) : null
      ) : (
        children
      )}
    </div>
  );
}

/** 布局工具条：放进状态条右上角。 */
export function LayoutToolbar({ api }: { api: ModuleLayoutApi }) {
  const { editing, setEditing, reset, layout } = api;
  return (
    <div className="flex items-center gap-1.5">
      {editing && (
        <>
          <span className="text-[10px] text-muted-foreground whitespace-nowrap">
            已隐藏 {layout.hidden.length} 块
          </span>
          <button
            type="button"
            onClick={reset}
            className="inline-flex items-center gap-1 rounded-md border bg-card px-2 py-1 text-[11px] hover:bg-muted"
            title="恢复默认顺序与全部显示"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            重置
          </button>
          <button
            type="button"
            onClick={() => setEditing(false)}
            className="rounded-md border bg-primary px-2.5 py-1 text-[11px] text-primary-foreground hover:opacity-90"
          >
            完成
          </button>
        </>
      )}
      <button
        type="button"
        onClick={() => setEditing(!editing)}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] transition-colors",
          editing
            ? "border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100"
            : "bg-card hover:bg-muted",
        )}
        title="拖动排序 / 改宽度 / 显示隐藏模块"
      >
        <SlidersHorizontal className="h-3.5 w-3.5" />
        {editing ? "退出编辑" : "布局"}
      </button>
    </div>
  );
}
