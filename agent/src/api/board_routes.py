"""每日交易看板 API（四阶段分页：盘前/竞价/盘中/盘后）。

数据逻辑全部复用根项目 analysis/daily_board.py（状态读写、竞价擒龙产物、
三价状态判定、东财三池采集、scan.py 调用），本模块只做 HTTP 包装。

端点（前端经 api.tools 代理访问）：
  GET  /tools/board/section/{stage}?date=   stage ∈ premarket|auction|intraday|post
  POST /tools/board/save                    {date, top:{判据档位,仓位约束}} |
                                            {date, field, items} |
                                            {date, rows, records}
  POST /tools/board/collect-pools?date=     采集东财涨停/炸板/跌停三池
  POST /tools/board/run-tgb?date=           跑竞价擒龙生产脚本（同步，最长 900s）
"""

from __future__ import annotations

import sys
from datetime import date as _date
from pathlib import Path

from fastapi import APIRouter

_TREE_ROOT = Path(__file__).resolve().parents[4]  # trading 根
if str(_TREE_ROOT) not in sys.path:
    sys.path.insert(0, str(_TREE_ROOT))

from analysis.daily_board import (  # noqa: E402
    INDEX_CODES,
    INDEX_NAMES,
    load_state,
    load_to3,
    load_tgb_rank,
    load_zt_pools,
    row_status,
    run_tgb_scan,
    save_state,
)

router = APIRouter(prefix="/tools/board", tags=["board"])

_LIST_FIELDS = {
    "外围信息": "盘前",
    "预案要点": "盘前",
    "复盘要点": "盘后",
    "次日预案": "盘后",
}


def _today() -> str:
    return _date.today().isoformat()


def _prefix(code: str) -> str:
    """裸 6 位码 → 腾讯带前缀码（fetch_detail 只认带前缀）。"""
    c = str(code).strip()
    if len(c) == 6 and c.isdigit():
        if c.startswith(("60", "68", "9")):
            return "sh" + c
        if c.startswith(("0", "2", "3")):
            return "sz" + c
        if c.startswith(("4", "8")):
            return "bj" + c
    return c


def _quotes(codes: list[str]) -> dict:
    if not codes:
        return {}
    from data.tencent_quotes import fetch_detail
    try:
        raw = fetch_detail([_prefix(c) for c in codes]) or {}
        # 键还原为调用方传入的原始码，裸码/前缀码都能查
        out = {}
        for c in codes:
            q = raw.get(_prefix(c))
            if q:
                out[str(c).strip()] = q
        return out
    except Exception:
        return {}


def _section_premarket(state: dict) -> dict:
    pre = state.get("盘前", {})
    return {
        "判据档位": state.get("判据档位", "未填写"),
        "仓位约束": state.get("仓位约束", "未填写"),
        "外围信息": pre.get("外围信息", []),
        "预案要点": pre.get("预案要点", []),
    }


def _section_auction(date: str, state: dict) -> dict:
    tgb = load_tgb_rank(date)
    ranked = {}
    if tgb:
        ranked = {r.get("code"): r for r in tgb.get("ranked", []) if isinstance(r, dict) and r.get("code")}
    feats = []
    feat_codes = [c for c in (tgb or {}).get("featured", [])[:2] if c]
    codes = list(dict.fromkeys(
        [r.get("code") for r in state.get("rows", []) if r.get("code")] + feat_codes))
    quotes = _quotes(codes)
    for code in feat_codes:
        r = ranked.get(code, {})
        q = quotes.get(code) or {}
        base, trigger = r.get("base"), r.get("trigger")
        price = q.get("price")
        live_base = round((price / base - 1) * 100, 2) if (price and base) else None
        feats.append({
            "code": code,
            "name": r.get("name", code),
            "cg": r.get("cg"),
            "first_seal": r.get("first_seal"),
            "board": r.get("board"),
            "concepts": (r.get("concepts") or r.get("lad_concepts") or [])[:3],
            "基准价": base, "触发价": trigger,
            "实时价": price, "实时对基准%": live_base,
        })
    verify = []
    for r in state.get("rows", []):
        q = quotes.get(r.get("code", ""))
        cg = None
        if q and q.get("open") and q.get("prev_close"):
            cg = round((q["open"] / q["prev_close"] - 1) * 100, 2)
        verify.append({"name": r.get("name", ""), "竞价涨幅": cg, "竞价验证": r.get("竞价验证", "")})
    to3 = load_to3(date)
    return {
        "gate_pass": (tgb or {}).get("gate_pass"),
        "mkt_zt": (tgb or {}).get("mkt_zt"),
        "pool_n": (tgb or {}).get("pool_n"),
        "rows_n": (tgb or {}).get("rows_n"),
        "featured": feats,
        "verify": verify,
        "to3_themes": (to3 or {}).get("themes") or {},
        "to3_n": len((to3 or {}).get("stocks") or []),
        "tgb_exists": tgb is not None,
    }


def _section_intraday(date: str, state: dict) -> dict:
    codes = [r.get("code") for r in state.get("rows", []) if r.get("code")]
    quotes = _quotes(codes)
    rows = []
    for r in state.get("rows", []):
        q = quotes.get(r.get("code", ""))
        status, cls, note = row_status(r, q)
        chg = None
        if q and q.get("price") and q.get("prev_close"):
            chg = round((q["price"] / q["prev_close"] - 1) * 100, 2)
        rows.append({
            "code": r.get("code", ""), "name": r.get("name", ""),
            "概念标签": r.get("概念标签", ""), "入场路径": r.get("入场路径", ""),
            "买入价": r.get("买入价"), "止损价": r.get("止损价"), "止盈价": r.get("止盈价"),
            "盈亏比": r.get("盈亏比"), "仓位": r.get("仓位", ""),
            "现价": (q or {}).get("price"), "涨跌幅": chg,
            "状态": status, "状态级": cls, "说明": note,
        })
    indices = []
    for c in INDEX_CODES:
        q = (_quotes([c]) or {}).get(c)
        if q and q.get("price"):
            indices.append({"name": INDEX_NAMES[c], "price": q["price"],
                            "chg": round((q["price"] / q["prev_close"] - 1) * 100, 2) if q.get("prev_close") else None})
    return {"indices": indices, "rows": rows}


def _section_post(date: str, state: dict) -> dict:
    pools = load_zt_pools(date)
    top_lbc = []
    if pools and pools.get("zt"):
        pool = pools.get("zt") or []
        for x in sorted(pool, key=lambda y: -(y.get("lbc") or 0))[:5]:
            top_lbc.append({"n": x.get("n", ""), "lbc": x.get("lbc"),
                            "fbt": x.get("fbt"), "zbc": x.get("zbc", 0)})
    post = state.get("盘后", {})
    return {
        "zt": (pools or {}).get("zt_count", 0), "zb": (pools or {}).get("zb_count", 0),
        "dt": (pools or {}).get("dt_count", 0),
        "top_lbc": top_lbc,
        "执行记录": state.get("执行记录", []),
        "复盘要点": post.get("复盘要点", []),
        "次日预案": post.get("次日预案", []),
    }


@router.get("/section/{stage}")
def board_section(stage: str, date: str = ""):
    d = date or _today()
    state = load_state(d)
    if stage == "premarket":
        return {"date": d, **_section_premarket(state)}
    if stage == "auction":
        return {"date": d, **_section_auction(d, state)}
    if stage == "intraday":
        return {"date": d, **_section_intraday(d, state)}
    if stage == "post":
        return {"date": d, **_section_post(d, state)}
    from fastapi import HTTPException
    raise HTTPException(status_code=404, detail=f"未知阶段 {stage}")


@router.post("/save")
def board_save(data: dict):
    d = data.get("date") or _today()
    state = load_state(d)
    if "top" in data:
        top = data["top"] or {}
        state["判据档位"] = str(top.get("判据档位", "")).strip() or "未填写"
        state["仓位约束"] = str(top.get("仓位约束", "")).strip() or "未填写"
    if "field" in data:
        field = data["field"]
        if field not in _LIST_FIELDS:
            from fastapi import HTTPException
            raise HTTPException(status_code=400, detail=f"未知字段 {field}")
        state.setdefault(_LIST_FIELDS[field], {})[field] = data.get("items", [])
    if "rows" in data or "records" in data:
        if "rows" in data:
            state["rows"] = data.get("rows", [])
        if "records" in data:
            state["执行记录"] = data.get("records", [])
    save_state(d, state)
    return {"ok": True, "date": d}


@router.post("/collect-pools")
def board_collect_pools(date: str = ""):
    d = date or _today()
    pools = load_zt_pools(d)
    if not pools or pools.get("error"):
        return {"ok": False, "error": (pools or {}).get("error", "采集失败")}
    return {"ok": True, "zt": pools.get("zt_count", 0), "zb": pools.get("zb_count", 0),
            "dt": pools.get("dt_count", 0)}


@router.post("/run-tgb")
def board_run_tgb(date: str = ""):
    d = date or _today()
    ok, tail = run_tgb_scan(d)
    return {"ok": ok, "tail": tail} if ok else {"ok": False, "error": "scan.py 非零退出", "tail": tail}


# ---------- 盘前底稿（自动生成底稿，人工改写后保存；不自动覆盖已填内容） ----------

_OVERSEAS = [("usDJI", "道琼斯"), ("usIXIC", "纳斯达克"), ("usINX", "标普500")]


def _prev_trade_date(d: str) -> str:
    """daily_kline 里小于 d 的最大交易日，返回 YYYY-MM-DD（无则空串）。"""
    import sqlite3
    from utils.config import DB_PATH
    key = int(d.replace("-", ""))
    try:
        conn = sqlite3.connect(str(DB_PATH))
        row = conn.execute(
            "SELECT MAX(trade_date) FROM daily_kline WHERE trade_date < ?", (key,)
        ).fetchone()
        conn.close()
        s = str(row[0]) if row and row[0] else ""
        return f"{s[:4]}-{s[4:6]}-{s[6:]}" if len(s) == 8 else ""
    except Exception as e:
        print(f"[盘前底稿] 上一交易日查询失败：{e}")
        return ""


def _overseas_quotes() -> list[dict]:
    """腾讯快照：隔夜美指（盘前口径合法）。A50 期货免费源无稳定代码，不硬造。"""
    import urllib.request
    url = "http://qt.gtimg.cn/q=" + ",".join(c for c, _ in _OVERSEAS)
    labels = dict(_OVERSEAS)
    out = []
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        raw = urllib.request.urlopen(req, timeout=8).read().decode("gbk", errors="ignore")
        for line in raw.strip().splitlines():
            if "=" not in line:
                continue
            code, val = line.split("=", 1)
            v = val.strip().strip(';').strip('"').split("~")
            label = labels.get(code.strip().replace("v_", ""), "")
            try:
                price, prev = float(v[3]), float(v[4])
            except (ValueError, IndexError):
                continue
            out.append({
                "name": label or code,
                "price": price,
                "chg": round((price / prev - 1) * 100, 2) if prev else None,
            })
    except Exception as e:
        print(f"[盘前底稿] 外围快照失败：{e}")
    return out


def _premarket_draft(d: str) -> dict:
    prev = _prev_trade_date(d)
    wai, yao = [], []
    # 外围：美指逐条 + A50 缺失声明 + 快照口径说明
    for o in _overseas_quotes():
        pct = f"{o['chg']:+.2f}%" if o["chg"] is not None else "缺失"
        wai.append(f"{o['name']} {o['price']:,.2f}（{pct}）")
    if not wai:
        wai.append("外围快照：缺失（拉取失败）")
    wai.append("富时A50期货：缺失（免费源无稳定代码）")
    wai.append("（快照为拉取时点值，非隔夜收盘定稿；开盘前可再拉一次）")
    # 主体＝昨日盘后写的「次日预案」，逐条修正后继承
    inherited = False
    if prev:
        try:
            prev_state = load_state(prev)
            plan = (prev_state.get("盘后") or {}).get("次日预案") or []
            if plan:
                inherited = True
                yao.append(f"【昨日（{prev}）次日预案，逐条修正后继承】")
                yao.extend(f"承：{x}" for x in plan)
        except Exception as e:
            print(f"[盘前底稿] 读昨日预案失败：{e}")
    if not inherited:
        yao.append(f"昨日（{prev or '缺失'}）次日预案：缺失（昨日盘后页未填，请结合下方对照自拟）")
    # 昨日盘面结构作修正时的对照事实
    if prev:
        pools = load_zt_pools(prev) or {}
        yao.append(f"对照——昨日涨停 {pools.get('zt_count', 0)} 家 / 炸板 {pools.get('zb_count', 0)} 家 / 跌停 {pools.get('dt_count', 0)} 家")
        pool = pools.get("zt") or []
        if pool:
            top_lbc = sorted(pool, key=lambda x: -(x.get("lbc") or 0))[:3]
            yao.append("对照——最高连板：" + "、".join(
                f"{x.get('n', '?')}（{x.get('lbc', '?')}板）" for x in top_lbc))
        # 竞价擒龙不放盘前：当日结果是 9:25 后才有的产物（挂在竞价页），
        # D-1 前二是昨天已消费完的信息，放进盘前会诱导拿旧票当今天预案。
    yao.append("两套判据请人工改写：强市判据=___、弱市判据=___")
    return {"ok": True, "date": d, "prev_date": prev or "缺失",
            "外围信息": wai, "预案要点": yao}


@router.get("/premarket-draft")
def board_premarket_draft(date: str = ""):
    d = date or _today()
    try:
        return _premarket_draft(d)
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}


def register_board_routes(app) -> None:
    app.include_router(router)
