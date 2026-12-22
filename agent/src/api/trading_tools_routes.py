"""API routes for custom trading tools.

Provides endpoints for:
- Expectation management (预期管理)
- Paper trading positions (模拟盘)
- Daily scan results (每日选股)
- Market sentiment (市场情绪)
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path

import numpy as np
import pandas as pd
from fastapi import APIRouter, Depends, HTTPException

_log = logging.getLogger("trading_tools")

# Resolve the project root (trading/) relative to this file's location
_PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent.parent.parent
_BASE_URL = os.getenv("BASE_URL", "http://127.0.0.1:8899")
_DB_PATH = _PROJECT_ROOT / "tdx_data.db"
_PAPER_DIR = _PROJECT_ROOT / "paper"
_AI_REPORT_DIR = _PROJECT_ROOT / "reports" / "output" / "auction_ai"

# Make utils importable for load_state (real-time price updates)
if str(_PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(_PROJECT_ROOT))

router = APIRouter(prefix="/tools", tags=["trading-tools"])


def _read_json(path: Path) -> dict | list:
    """Read a JSON file, return empty dict on error."""
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, UnicodeDecodeError):
        return {}


def _atomic_write_json(path: Path, data: dict | list) -> None:
    """原子写入 JSON，防止并发读取到半写状态。"""
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
    tmp.replace(path)


def _ok(**kwargs) -> dict:
    """Unified success response envelope."""
    return {"ok": True, **kwargs}


def _err(detail: str = "", **kwargs) -> dict:
    """Unified error response envelope."""
    return {"ok": False, "detail": detail, **kwargs}


_STOCK_TABLE_CACHE: str | None = None

def _stock_table(db: sqlite3.Connection | None = None) -> str:
    """Auto-detect stocks / stock_names table (result cached)."""
    global _STOCK_TABLE_CACHE
    if _STOCK_TABLE_CACHE is not None:
        return _STOCK_TABLE_CACHE
    own_db = db is None
    if own_db:
        db = _get_db()
        if db is None:
            _STOCK_TABLE_CACHE = 'stock_names'
            return _STOCK_TABLE_CACHE
    try:
        tables = {r[0] for r in db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        _STOCK_TABLE_CACHE = 'stock_names' if 'stock_names' in tables else 'stocks'
    except Exception:
        _STOCK_TABLE_CACHE = 'stock_names'
    finally:
        if own_db and db is not None:
            db.close()
    return _STOCK_TABLE_CACHE


def _open_db_readonly(path: str) -> sqlite3.Connection | None:
    """以只读模式打开 SQLite：优先 mode=ro（可读 WAL 中未 checkpoint 的最新数据），
    失败退回 immutable=1（绕过 sandbox 对 -wal/-shm 的拦截，仅读主文件，可能滞后于 WAL）。
    """
    base = "file:" + str(path).replace("\\", "/").lstrip("/")
    for uri in (base + "?mode=ro", base + "?immutable=1"):
        try:
            conn = sqlite3.connect(uri, uri=True, timeout=10)
            conn.execute("SELECT 1").fetchone()  # 验证可读
            return conn
        except Exception:
            continue
    return None


def _get_db(writable: bool = False) -> sqlite3.Connection | None:
    """Open the SQLite database holding daily_kline.

    候选路径优先级: utils.config.DB_PATH > G:/E: 盘 > 项目本地 tdx_daily.db > 旧 tdx_data.db。
    - 只读（默认）: mode=ro 优先（读得到 WAL 最新数据），退回 immutable=1，并按 max date 选最新库。
    - 可写（writable=True）: 用普通 sqlite3.connect，选第一个能打开且有 daily_kline 表的库
      （sandbox 下 G:\\ 可能因 WAL 打不开，会回退到本地可写副本）。
    """
    candidates = [
        r"G:\tdx_data\tdx_daily.db",
        r"E:\DataBase\tdx_data.db",
        str(_PROJECT_ROOT / "tdx_daily.db"),
        str(_PROJECT_ROOT / "tdx_daily_writable.db"),   # 可写副本（G盘WAL锁死时，update 会写到这里）
        str(_DB_PATH),
    ]
    # 优先从 utils.config 拿 DB_PATH（项目规范）
    try:
        from utils.config import DB_PATH
        p = Path(str(DB_PATH))
        if p.exists():
            candidates.insert(0, str(p))
    except Exception:
        pass

    if writable:
        # 可写模式: 普通 connect，选第一个有 daily_kline 表的库
        for c in candidates:
            p = Path(c)
            if not p.exists():
                continue
            try:
                conn = sqlite3.connect(str(p), timeout=10)
                tabs = {r[0] for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
                if "daily_kline" in tabs:
                    return conn
                conn.close()
            except Exception:
                continue
        return None

    # 只读模式: mode=ro(优先)/immutable=1 + 新鲜度比较
    best_conn: sqlite3.Connection | None = None
    best_max = None
    for c in candidates:
        p = Path(c)
        if not p.exists():
            continue
        conn = _open_db_readonly(c)
        if conn is None:
            continue
        try:
            tabs = {r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            if "daily_kline" not in tabs:
                conn.close()
                continue
            cols = {r[1] for r in conn.execute("PRAGMA table_info(daily_kline)").fetchall()}
            dc = "trade_date" if "trade_date" in cols else "date"
            mx = conn.execute(f"SELECT MAX({dc}) FROM daily_kline").fetchone()[0]
            if mx is None:
                conn.close()
                continue
            if best_max is None or mx > best_max:
                if best_conn is not None:
                    best_conn.close()
                best_conn = conn
                best_max = mx
            else:
                conn.close()
        except Exception:
            try:
                conn.close()
            except Exception:
                pass
            continue
    return best_conn


def _latest_trade_date(db: sqlite3.Connection) -> str | None:
    """Get the latest trading date from daily_kline."""
    try:
        cur = db.cursor()
        cols = {r[1] for r in cur.execute("PRAGMA table_info(daily_kline)").fetchall()}
        date_col = "trade_date" if "trade_date" in cols else "date"
        cur.execute(f"SELECT DISTINCT {date_col} FROM daily_kline ORDER BY {date_col} DESC LIMIT 1")
        row = cur.fetchone()
        return row[0] if row else None
    except Exception:
        return None


def _ma(arr: list[float], period: int) -> float:
    """Simple moving average."""
    if not arr:
        return 0
    n = min(len(arr), period)
    return round(sum(arr[-n:]) / n, 2)
def _load_industry_map() -> dict:
    """Load industry mapping, returns {} on failure."""
    try:
        from data.sector_utils import get_industry_map
        return get_industry_map()
    except Exception:
        _log.warning("failed to load industry map", exc_info=True)
        return {}


def _wb_industry_map() -> dict:
    """工作台行业映射：优先本地同花顺二级行业（离线可用、0.4s），回退东财缓存。

    东财 clist 在部分网络环境下不可达，纯东财映射会整片为空 —— 成交额榜少了行业标签就没法
    看主线，所以这里用本地表兜底。
    """
    try:
        from data.sector_utils import get_industry_map_ths_first
        m = get_industry_map_ths_first()
        if m:
            return m
    except Exception:  # noqa: BLE001
        pass
    return _load_industry_map()


# ---------------------------------------------------------------------------
# Expectation Management (预期管理)
# ---------------------------------------------------------------------------

@router.get("/expectations")
def get_expectations() -> dict:
    """Return expectation state for all positions, with live prev_close + MA from DB."""
    state = _read_json(_PAPER_DIR / "expectation_state.json")
    positions = state.get("positions", [])
    for p in positions:
        p.setdefault("category", "holding")
    if not positions:
        return state

    db = _get_db()
    if db is None:
        return state
    try:
        from utils.config import get_date_col
        date_col, _ = get_date_col()
        for p in positions:
            code = p["code"]
            bare_code = code[2:] if code.startswith(("sh", "sz")) else code

            # 优先从auction表获取prev_close
            try:
                auction_row = db.execute(
                    "SELECT prev_close FROM auction WHERE code=? ORDER BY date DESC LIMIT 1",
                    (bare_code,)
                ).fetchone()
            except sqlite3.OperationalError:
                auction_row = None
            if auction_row and auction_row[0]:
                p["prev_close"] = auction_row[0]
            else:
                row = db.execute(
                    f"SELECT close FROM daily_kline WHERE code=? ORDER BY {date_col} DESC LIMIT 1",
                    (code,)
                ).fetchone()
                if row and row[0]:
                    p["prev_close"] = row[0]

            # MA5 / MA10 / MA20
            try:
                ma_rows = db.execute(
                    f"SELECT close FROM daily_kline WHERE code=? ORDER BY {date_col} DESC LIMIT 20",
                    (code,)
                ).fetchall()
                closes = [r[0] for r in ma_rows if r[0]]
                if len(closes) >= 5:
                    p["ma5"] = round(sum(closes[:5]) / 5, 2)
                if len(closes) >= 10:
                    p["ma10"] = round(sum(closes[:10]) / 10, 2)
                if len(closes) >= 20:
                    p["ma20"] = round(sum(closes[:20]) / 20, 2)
            except Exception:
                pass
    finally:
        db.close()
    return state


@router.get("/expectations/sentiment")
def get_sentiment() -> dict:
    """Return market sentiment state."""
    return _read_json(_PAPER_DIR / "market_sentiment_state.json")


@router.get("/expectations/search")
def search_stock(q: str = "") -> dict:
    """Search stocks by code or name. Returns top 10 matches."""
    if not q or len(q) < 1:
        return {"results": []}

    db = _get_db()
    if db is None:
        return {"results": []}
    try:
        cur = db.cursor()
        q_upper = q.upper()
        # Search by code (with/without prefix) or name (fuzzy)
        cur.execute(
            f"SELECT code, name FROM {_stock_table()} "
            "WHERE code LIKE ? OR UPPER(code) LIKE ? OR name LIKE ? "
            "LIMIT 10",
            (f"%{q}%", f"%{q_upper}%", f"%{q}%"),
        )
        rows = cur.fetchall()
        return {"results": [{"code": r[0], "name": r[1]} for r in rows]}
    finally:
        db.close()


@router.post("/expectations/add")
def add_expectation(data: dict):
    """Add a stock to expectations. Accepts code or name."""
    raw = data.get("code", "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="Code required")

    # 分类: observation=观察股, candidate=候选池, holding=持仓股(默认)
    category = data.get("category", "holding")
    if category not in ("observation", "holding", "candidate"):
        category = "holding"

    # Normalize code: if pure digits, add market prefix
    code = raw.lower()
    if code.isdigit():
        code = ("sh" if code.startswith("6") else "sz") + code
    elif not code.startswith(("sh", "sz")):
        # Might be a name — search DB for it
        db = _get_db()
        if db:
            try:
                cur = db.cursor()
                cur.execute(f"SELECT code, name FROM {_stock_table()} WHERE name LIKE ? LIMIT 1", (f"%{raw}%",))
                row = cur.fetchone()
                if row:
                    code = row[0]
            finally:
                db.close()

    state = _read_json(_PAPER_DIR / "expectation_state.json")
    positions = state.get("positions", [])

    # Check duplicate (normalize stored codes too)
    for p in positions:
        stored = p.get("code", "").lower()
        if stored == code or stored.lstrip("shsz") == code.lstrip("shsz"):
            # 已存在: 若分类不同则移动到目标分类, 否则提示已存在
            if p.get("category", "holding") != category:
                p["category"] = category
                state["positions"] = positions
                _atomic_write_json(_PAPER_DIR / "expectation_state.json", state)
                return _ok(message="Moved")
            return _ok(message="Already exists")

    # Get stock name from DB
    name = ""
    prev_close = 0
    db = _get_db()
    if db:
        try:
            cur = db.cursor()
            cur.execute(f"SELECT name FROM {_stock_table()} WHERE code = ?", (code,))
            row = cur.fetchone()
            if row:
                name = row[0]
        finally:
            db.close()

    # Fallback: get from Tencent API
    if not name:
        try:
            from data.tencent_quotes import fetch_detail
            q = fetch_detail([code]).get(code, {})
            name = q.get("name", "")
            prev_close = q.get("prev_close", 0)
        except Exception:
            _log.warning("add_expectation: Tencent fallback failed for %s", code, exc_info=True)

    positions.append({
        "code": code,
        "name": name,
        "prev_close": prev_close,
        "status": "关注中",
        "category": category,
    })
    state["positions"] = positions

    _atomic_write_json(_PAPER_DIR / "expectation_state.json", state)
    return _ok()


@router.post("/expectations/update-prices")
def update_expectation_prices(data: dict):
    """Update cost_price, name, note, stop_loss, take_profit for a stock."""
    code = data.get("code", "").strip().lower()
    if not code:
        raise HTTPException(status_code=400, detail="Code required")

    state = _read_json(_PAPER_DIR / "expectation_state.json")
    positions = state.get("positions", [])

    for p in positions:
        if p.get("code") == code:
            if "cost_price" in data:
                p["cost_price"] = data.get("cost_price", 0)
            if "name" in data:
                p["name"] = data.get("name", "")
            if "note" in data:
                p["note"] = data.get("note", "")
            # 止盈/止损价：显式传 None 则清除，否则按数值写入
            if "stop_loss" in data:
                p["stop_loss"] = data.get("stop_loss") if data.get("stop_loss") not in (None, "", 0) else None
            if "take_profit" in data:
                p["take_profit"] = data.get("take_profit") if data.get("take_profit") not in (None, "", 0) else None
            break

    state["positions"] = positions
    _atomic_write_json(_PAPER_DIR / "expectation_state.json", state)
    return _ok()


@router.post("/expectations/update-support-resistance")
def update_support_resistance(data: dict):
    """计算个股支撑/压力位(SMC结构位: 订单块/摆动高低点)并写入 note 的固定标记段。

    写入格式: note 中出现【支撑压力】开头的行会被整体替换，其余用户备注文字原样保留。
    """
    import sys as _sys
    import re
    import pandas as pd

    code = data.get("code", "").strip().lower()
    if not code:
        raise HTTPException(status_code=400, detail="Code required")

    _trading_root = str(_PROJECT_ROOT)
    if _trading_root not in _sys.path:
        _sys.path.insert(0, _trading_root)

    try:
        from strategies.ict.ict_indicators import smc_pipeline, swing_points
    except ImportError as e:
        return _err(f"ict_strategy不可用: {e}")

    db = _get_db()
    if db is None:
        return _err("无法连接数据库")
    try:
        date_col = "trade_date"
        cols = {r[1] for r in db.execute("PRAGMA table_info(daily_kline)").fetchall()}
        if "date" in cols and "trade_date" not in cols:
            date_col = "date"
        df = pd.read_sql(
            f"SELECT {date_col} as date, open, high, low, close, volume "
            f"FROM daily_kline WHERE code=? ORDER BY {date_col} DESC LIMIT 120",
            db, params=[code],
        )
    finally:
        db.close()

    if df.empty:
        return _err(f"无数据: {code}")

    if date_col == "trade_date":
        df["date"] = pd.to_datetime(df["date"].astype(str), format="%Y%m%d")
    else:
        df["date"] = pd.to_datetime(df["date"])
    df = df.sort_values("date").reset_index(drop=True)
    for col in ["open", "high", "low", "close", "volume"]:
        df[col] = df[col].astype(float)

    try:
        result, major_ob, minor_ob, fvg_df = smc_pipeline(df)
    except Exception as exc:
        return _err(f"SMC计算失败: {exc}")

    last_close = float(result.iloc[-1]["close"])
    support = None
    resistance = None

    # 1) 主源: major 订单块(OB)边界 — 下方最近 OB 下沿=支撑, 上方最近 OB 上沿=压力
    if major_ob is not None and not major_ob.empty:
        below = major_ob[major_ob["ob_bottom"] < last_close]
        if not below.empty:
            support = float(below["ob_bottom"].max())
        above = major_ob[major_ob["ob_top"] > last_close]
        if not above.empty:
            resistance = float(above["ob_top"].min())

    # 2) 次源: swing 摆动高低点 (若 OB 某一侧缺失)
    if support is None or resistance is None:
        try:
            base = result if "swing" in result.columns else df
            sw_df = swing_points(base, size=3)
            sw = sw_df["swing"].fillna(0).astype(int).values
            lows = sw_df["low"].values
            highs = sw_df["high"].values
            if support is None:
                cand = [float(lows[i]) for i in range(len(sw)) if sw[i] == -1 and lows[i] < last_close]
                if cand:
                    support = max(cand)
            if resistance is None:
                cand = [float(highs[i]) for i in range(len(sw)) if sw[i] == 1 and highs[i] > last_close]
                if cand:
                    resistance = min(cand)
        except Exception:
            pass

    # 3) 兜底: 滚动窗口高低点 (永远可用，确保每只票都有支撑/压力)
    if support is None:
        bl = df[df["low"] < last_close]
        if not bl.empty:
            support = float(bl["low"].max())
    if resistance is None:
        ah = df[df["high"] > last_close]
        if not ah.empty:
            resistance = float(ah["high"].min())

    if support is None and resistance is None:
        return _err("未能计算出支撑/压力位")

    # 操作建议(基于现价相对支撑/压力的位置；不重复数字，数字已在独立列展示)
    pct_s = (last_close - support) / last_close * 100 if support else None   # 支撑在现价下方，正数
    pct_r = (resistance - last_close) / last_close * 100 if resistance else None  # 压力在现价上方，正数
    if support and last_close <= support:
        advice = "已跌破支撑,观望等待企稳"
    elif resistance and last_close >= resistance:
        advice = "已突破压力,回踩确认后可跟随"
    elif pct_s is not None and pct_s <= 3:
        advice = "贴近支撑,可关注低吸/布局"
    elif pct_r is not None and pct_r <= 3:
        advice = "临近压力,建议逢高减仓/了结"
    else:
        advice = "区间震荡,支撑上方低吸、压力下方高抛,波段操作"
    advice_text = "【操作建议】" + advice

    state = _read_json(_PAPER_DIR / "expectation_state.json")
    positions = state.get("positions", [])
    updated = False
    new_note = None
    for p in positions:
        if p.get("code") == code:
            old_note = p.get("note", "") or ""
            if re.search(r"【支撑压力】|【操作建议】", old_note):
                new_note = re.sub(r"【支撑压力】[^\n]*|【操作建议】[^\n]*", advice_text, old_note)
            else:
                new_note = (old_note + "\n" + advice_text).strip() if old_note else advice_text
            p["note"] = new_note
            # 结构化字段(供前端展示与预警高亮)
            p["support"] = support
            p["resistance"] = resistance
            updated = True
            break

    if not updated:
        return _err(f"自选股中未找到: {code}")

    state["positions"] = positions
    _atomic_write_json(_PAPER_DIR / "expectation_state.json", state)
    return _ok(code=code, support=support, resistance=resistance, note=new_note)


@router.post("/expectations/remove")
def remove_expectation(data: dict):
    """Remove a stock from expectations."""
    code = data.get("code", "").strip().lower()
    if not code:
        raise HTTPException(status_code=400, detail="Code required")

    state = _read_json(_PAPER_DIR / "expectation_state.json")
    positions = state.get("positions", [])
    state["positions"] = [p for p in positions if p.get("code") != code]

    _atomic_write_json(_PAPER_DIR / "expectation_state.json", state)
    return _ok()


@router.post("/expectations/collect-auction")
def collect_auction():
    """Collect auction data for all expectation stocks via Tencent API.
    
    Before 09:30: fetch live from Tencent. After 09:30: read from auction table.
    """
    from data.tencent_quotes import fetch_detail, add_prefix

    state = _read_json(_PAPER_DIR / "expectation_state.json")
    positions = state.get("positions", [])
    if not positions:
        return {"stocks": []}

    codes = [p["code"] for p in positions if p.get("code")]
    if not codes:
        return {"stocks": []}

    blocked, _ = _check_auction_time()
    if blocked:
        try:
            db = _get_db()
            if db:
                cur = db.cursor()
                today_str = date.today().isoformat()
                prev_dates = [r[0] for r in cur.execute(
                    "SELECT DISTINCT date FROM auction WHERE date<? ORDER BY date DESC LIMIT 1", (today_str,)
                ).fetchall()]
                prev_date = prev_dates[0] if prev_dates else None
                results = []
                for code in codes:
                    bare = code[2:] if code.startswith(("sh", "sz", "bj")) else code
                    row = cur.execute(
                        "SELECT auction_vol, auction_price, open_price FROM auction WHERE date=? AND (code=? OR code=?)",
                        (today_str, code, bare)
                    ).fetchone()
                    if row:
                        auction_price = row[1] or 0
                        open_price = row[2] or 0
                        change_pct = round((auction_price - open_price) / open_price * 100, 2) if open_price else 0
                        prev_row = None
                        if prev_date:
                            prev_row = cur.execute(
                                "SELECT auction_vol FROM auction WHERE date=? AND (code=? OR code=?)",
                                (prev_date, code, bare)
                            ).fetchone()
                        results.append({
                            "code": code,
                            "auction_price": auction_price,
                            "auction_change_pct": change_pct,
                            "today_vol": row[0],
                            "prev_vol": prev_row[0] if prev_row else 0,
                            "vol_ratio": 0,
                        })
                db.close()
                if results:
                    return {"stocks": results, "status": "exists"}
        except Exception:
            pass
        return {"stocks": [], "status": "no_data"}

    data = fetch_detail(codes)
    results = []
    for raw_code, q in data.items():
        code = add_prefix(raw_code)
        vol_ratio = q["prev_volume"] > 0 and q["volume"] > 0 and q["volume"] / q["prev_volume"] or 0
        results.append({
            "code": code,
            "name": q["name"],
            "auction_price": q["price"],
            "auction_change_pct": q["change_pct"],
            "today_vol": int(q["volume"]),
            "prev_vol": q["prev_volume"],
            "vol_ratio": round(vol_ratio, 2),
        })
    return {"stocks": results}


@router.post("/expectations/save-auction")
def save_auction(data: dict):
    """Save manual auction volume edits."""
    code = data.get("code", "").strip().lower()
    today_vol = data.get("today_vol", 0)
    prev_vol = data.get("prev_vol", 0)

    state = _read_json(_PAPER_DIR / "expectation_state.json")
    auction_data = state.get("auction_data", {})
    auction_data[code] = {
        "today_vol": today_vol,
        "prev_vol": prev_vol,
    }
    state["auction_data"] = auction_data

    _atomic_write_json(_PAPER_DIR / "expectation_state.json", state)
    return _ok()


# ---------------------------------------------------------------------------
# Paper Trading (模拟盘)
# ---------------------------------------------------------------------------

@router.get("/portfolio")
def get_portfolio() -> dict:
    """Return V1 paper trading state (Fibonacci strategy) with live prices."""
    path = _PAPER_DIR / "paper_trading_state.json"
    try:
        from trading.paper_trading import load_state
        state = load_state(path)
    except Exception:
        state = _read_json(path)
    # Sort history newest first
    if "history" in state:
        state["history"] = sorted(state["history"], key=lambda x: x.get("date", ""), reverse=True)
    return state


@router.get("/portfolio/v5")
def get_portfolio_trend() -> dict:
    """Return V5 paper trading state (trend strategy) with live prices."""
    path = _PAPER_DIR / "paper_trading_state_trend.json"
    try:
        from trading.paper_trading import load_state
        state = load_state(path)
    except Exception:
        state = _read_json(path)
    # Sort history newest first
    if "history" in state:
        state["history"] = sorted(state["history"], key=lambda x: x.get("date", ""), reverse=True)
    return state


@router.get("/portfolio/ict")
def get_portfolio_ict() -> dict:
    """Return ICT/SMC paper trading state with live prices."""
    path = _PAPER_DIR / "paper_trading_state_ict.json"
    try:
        from trading.paper_trading import load_state
        state = load_state(path)
    except Exception:
        state = _read_json(path)
    if "history" in state:
        state["history"] = sorted(state["history"], key=lambda x: x.get("date", ""), reverse=True)
    return state


@router.get("/trades/ict")
def get_trades_ict() -> dict:
    """Return ICT/SMC trade history."""
    path = _PAPER_DIR / "paper_trading_state_ict.json"
    state = _read_json(path)
    history = state.get("history", [])
    history = sorted(history, key=lambda x: x.get("date", ""), reverse=True)
    return {"history": history}


# ---------------------------------------------------------------------------
# Composite Volume (复合量价策略) Paper Trading
# ---------------------------------------------------------------------------

@router.get("/composite-volume/signal")
def get_cv_signal() -> dict:
    """Run composite volume strategy live and return today's Top 1% picks."""
    today = date.today().strftime("%Y-%m-%d")
    try:
        from data.tencent_quotes import fetch_detail, add_prefix
    except Exception:
        return _err("data.tencent_quotes 不可用")

    try:
        return _get_cv_signal_impl(today)
    except Exception as exc:
        _log.error("get_cv_signal failed: %s", exc, exc_info=True)
        return _err(str(exc))

def _get_cv_signal_impl(today: str) -> dict:
    from data.tencent_quotes import fetch_detail, add_prefix
    db = _get_db()
    if db is None:
        return _err("无法连接数据库")
    st_numeric = {r[0][2:] for r in db.execute(
        "SELECT code FROM stock_names WHERE name LIKE 'ST%' OR name LIKE '*ST%'"
    ).fetchall()}

    lookback = 200
    end = datetime.strptime(today, "%Y-%m-%d")
    start = (end - timedelta(days=lookback)).strftime("%Y%m%d")
    ed = end.strftime("%Y%m%d")

    valid = {r[0] for r in db.execute("SELECT code FROM stock_names").fetchall()}
    raw = pd.read_sql_query(f"""
        SELECT code, market, trade_date, open, high, low, close, amount, volume
        FROM daily_kline
        WHERE trade_date >= {start} AND trade_date <= {ed}
        ORDER BY code, trade_date
    """, db)
    db.close()
    raw = raw[raw["code"].isin(valid)]
    raw["identifier"] = raw["code"].str[2:] + "." + raw["market"].str.upper()
    raw["date"] = pd.to_datetime(raw["trade_date"].astype(str), format="%Y%m%d")

    panel = {}
    for col in ("open", "high", "low", "close", "volume"):
        piv = raw.pivot_table(index="date", columns="identifier", values=col, aggfunc="first")
        panel[col] = piv.astype(float)

    identifiers = panel["close"].columns
    tenc_map = {}
    for sid in identifiers:
        num, mkt = sid.split(".")
        pre = "sh" if mkt == "SH" else "sz" if mkt == "SZ" else "bj"
        tenc_map[pre + num] = sid

    all_data = fetch_detail(list(tenc_map.keys()))
    today_dt = pd.to_datetime(today)
    rows_o, rows_h, rows_l, rows_c, rows_v = {}, {}, {}, {}, {}
    for tenc, sid in tenc_map.items():
        q = all_data.get(tenc, {})
        p = q.get("price", 0)
        if p > 0:
            rows_o[sid] = q.get("open", 0)
            rows_h[sid] = q.get("high", 0)
            rows_l[sid] = q.get("low", 0)
            rows_c[sid] = p
            rows_v[sid] = q.get("volume", 0)

    for col, rows in zip(
        ("open", "high", "low", "close", "volume"),
        (rows_o, rows_h, rows_l, rows_c, rows_v),
    ):
        new = pd.DataFrame(rows, index=[today_dt])
        new = new.reindex(columns=panel[col].columns, fill_value=0.0)
        panel[col] = pd.concat([panel[col], new])

    c, v, h, l, o = panel["close"], panel["volume"], panel["high"], panel["low"], panel["open"]
    c_r = c.rank(axis=1, pct=True)
    v_r = v.rank(axis=1, pct=True)
    f1 = (c / c.shift(10) - 1) - (v / v.shift(10) - 1)
    f1 = f1.rank(axis=1, pct=True)
    f2 = (-c_r.rolling(5, min_periods=5).corr(v_r)).rank(axis=1, pct=True)
    f3 = (-h.rolling(5, min_periods=5).corr(v_r)).rank(axis=1, pct=True)
    f4 = (-(v / v.rolling(20).mean())).rank(axis=1, pct=True)
    f5 = (-(v.rolling(10, min_periods=10).std() * c.rolling(5, min_periods=5).corr(v))).rank(axis=1, pct=True)
    f6 = ((o / c.shift(1) - 1)).rank(axis=1, pct=True)
    upper_shadow = (h - np.maximum(c, o)) / c
    f7 = (-upper_shadow.rolling(20, min_periods=10).std()).rank(axis=1, pct=True)
    amihud = c.pct_change().abs() / (v * c)
    f9 = amihud.rolling(20, min_periods=10).mean().rank(axis=1, pct=True)
    # f10: APM — 上午比下午强
    morning_ret = o / c.shift(1) - 1
    afternoon_ret = c / o - 1
    apm_raw = morning_ret.rank(axis=1, pct=True) - afternoon_ret.rank(axis=1, pct=True)
    daily_range = (h - l) / c
    vol_weight = 1.0 / (daily_range.rolling(5).mean() + 1e-8)
    orr = abs(o - c.shift(1)) / c.shift(1)
    full_range = (h - l) / c.shift(1)
    range_ratio = orr / (full_range + 1e-8)
    f10 = (apm_raw * vol_weight / vol_weight.mean()).rank(axis=1, pct=True) + range_ratio.rank(axis=1, pct=True)
    f10 = f10.rank(axis=1, pct=True)
    composite = (f1 + f2 + f3 + f4 + f5 + f6 + f7 + f9 + f10) / 9.0

    scores = composite.loc[today_dt].dropna()
    scores = scores[~scores.index.map(lambda x: x.split(".")[0]).isin(st_numeric)]
    scores = scores.sort_values(ascending=False)
    n_select = max(1, int(len(scores) * 0.01))
    selected = scores.head(n_select)

    codes_q = [add_prefix(c.split(".")[0]) for c in selected.index]
    details = fetch_detail(codes_q)

    picks = []
    for i, (code, score) in enumerate(selected.items(), 1):
        base = code.split(".")[0]
        q = details.get("sh" + base) or details.get("sz" + base) or {}
        price = q.get("price", 0)
        prev_c = q.get("prev_close", 0)
        chg = round((price / prev_c - 1) * 100, 2) if prev_c > 0 else 0
        picks.append({
            "rank": i,
            "code": code,
            "name": q.get("name", ""),
            "score": round(score, 4),
            "price": price,
            "prev_close": prev_c,
            "change_pct": chg,
        })

    return _ok(
        picks=picks,
        count=n_select,
        threshold=round(float(scores.iloc[n_select - 1]), 4),
        median=round(float(scores.median()), 4),
        date=today,
    )


@router.get("/composite-volume/portfolio")
def get_cv_portfolio() -> dict:
    """Return composite volume paper trading state with live prices."""
    path = _PAPER_DIR / "composite_volume_state.json"
    state = _read_json(path)
    if state and state.get("positions"):
        try:
            codes = ["sh" + p["code"].split(".")[0] if p["code"].split(".")[0].startswith(("6", "9"))
                     else "sz" + p["code"].split(".")[0] for p in state["positions"]]
            from data.tencent_quotes import get_prices
            prices = get_prices(codes)
            prefixes = {"sh", "sz", "bj"}
            for p in state["positions"]:
                num = p["code"].split(".")[0]
                for pre in prefixes:
                    if pre + num in prices:
                        p["current_price"] = prices[pre + num]
                        break
        except Exception:
            _log.warning("get_cv_portfolio: live prices failed")
    if "history" in state:
        state["history"] = sorted(state["history"], key=lambda x: x.get("date", ""), reverse=True)
    return state if state else {
        "name": "复合量价策略", "strategy": "composite_volume",
        "initial_capital": 200000, "cash": 200000, "positions": [], "history": [],
    }


@router.post("/composite-volume/buy")
def buy_cv_stock(data: dict) -> dict:
    """Buy a stock into composite volume portfolio."""
    code = data.get("code", "").strip()
    if not code:
        raise HTTPException(status_code=400, detail="code required")
    path = _PAPER_DIR / "composite_volume_state.json"
    state = _read_json(path)
    if not state:
        state = {"name": "复合量价策略", "strategy": "composite_volume",
                 "initial_capital": 200000, "cash": 200000, "positions": [], "history": []}
    if any(p.get("code") == code for p in state.get("positions", [])):
        return _err("已持仓")
    if len(state.get("positions", [])) >= 5:
        return _err("持仓已达上限(5只)")

    from utils.config import INITIAL_CAPITAL, COMMISSION, SLIPPAGE
    layer = state.get("initial_capital", INITIAL_CAPITAL) / 6
    buy_amount = min(layer, state["cash"] - layer)
    if buy_amount <= 0:
        return _err("现金不足")
    price = data.get("price", 0)
    if price <= 0:
        return _err("无效价格")
    shares = int(buy_amount / price / 100) * 100
    if shares <= 0:
        return _err("股数不足(最少100股)")
    buy_price_adj = price * (1 + SLIPPAGE)
    total_cost = shares * buy_price_adj * (1 + COMMISSION)
    name = data.get("name", "")
    score = data.get("score", 0)
    state["cash"] -= total_cost
    state.setdefault("positions", []).append({
        "code": code, "name": name,
        "buy_price": buy_price_adj, "shares": shares, "cost": total_cost,
        "current_price": buy_price_adj, "score": score,
    })
    state.setdefault("history", []).append({
        "date": date.today().strftime("%Y-%m-%d"), "action": "buy",
        "code": code, "name": name,
        "price": buy_price_adj, "shares": shares, "score": score,
    })
    try:
        _atomic_write_json(path, state)
        return _ok(message=f"买入 {name} {code}: {shares}股 @{buy_price_adj:.2f}",
                   shares=shares, price=buy_price_adj, cost=total_cost)
    except Exception as e:
        return _err(f"保存失败: {e}")


@router.post("/composite-volume/sell")
def sell_cv_position(data: dict) -> dict:
    """Sell a position from composite volume portfolio."""
    code = data.get("code", "").strip()
    if not code:
        raise HTTPException(status_code=400, detail="code required")
    path = _PAPER_DIR / "composite_volume_state.json"
    state = _read_json(path)
    positions = state.get("positions", [])
    pos = next((p for p in positions if p.get("code", "").lower() == code.lower()), None)
    if not pos:
        raise HTTPException(status_code=404, detail=f"No position for {code}")

    sell_shares = data.get("shares") or pos.get("shares", 0)
    if sell_shares <= 0:
        return _err("无效股数")
    buy_price = pos.get("buy_price", 0)
    current_price = pos.get("current_price", buy_price)
    try:
        from data.tencent_quotes import get_prices
        num = code.split(".")[0]
        pre = "sh" if num[0] in ("6", "9") else "sz"
        prices = get_prices([pre + num])
        if pre + num in prices:
            current_price = prices[pre + num]
    except Exception:
        _log.warning("sell_cv: get_prices failed")

    pnl = (current_price - buy_price) * sell_shares
    pnl_pct = (current_price - buy_price) / buy_price * 100 if buy_price > 0 else 0
    today = date.today().strftime("%Y-%m-%d")

    state.setdefault("history", []).append({
        "date": today, "action": "sell",
        "code": code, "name": pos.get("name", ""),
        "price": current_price, "shares": sell_shares,
        "pnl": round(pnl, 2), "pnl_pct": round(pnl_pct, 2),
        "note": data.get("reason", "手动卖出"),
    })

    remaining = pos.get("shares", 0) - sell_shares
    if remaining <= 0:
        state["positions"] = [p for p in positions if p.get("code") != code]
    else:
        for p in positions:
            if p.get("code") == code:
                p["shares"] = remaining
                p["cost"] = buy_price * remaining
                break
    state["cash"] = state.get("cash", 0) + current_price * sell_shares
    _atomic_write_json(path, state)
    return _ok(pnl=round(pnl, 2), price=current_price)


@router.get("/scan-results")
def get_scan_results(strategy: str = "fibonacci", date: str = "") -> dict:
    """Return cached scan results for given strategy and date.
    优先取指定(默认当日)缓存；当日缓存尚不存在时，13:00前回退前一天（当日选股尚未生成）。"""
    from datetime import date as _date, datetime, timedelta
    today = _date.today()
    if not date:
        date = today.strftime("%Y-%m-%d")
    prefix = "v1" if strategy == "fibonacci" else "trend" if strategy == "trend" else "ict" if strategy == "ict" else "sentiment" if strategy in ("sentiment", "sentiment_leader") else "main_cost" if strategy == "main_cost" else "v1"

    def _load(cache_date: str) -> dict | None:
        p = _PAPER_DIR / f"{prefix}_screening_cache_{cache_date}.json"
        raw = _read_json(p)
        if not raw:
            return None
        if "candidates" not in raw and "results" in raw:
            raw["candidates"] = raw.pop("results")
        raw["date"] = cache_date
        return raw

    result = _load(date)
    if result is not None:
        return result

    # 当日缓存不存在：13:00前回退前一天（当日选股尚未生成），之后报空
    if datetime.now().hour < 13:
        prev = (today - timedelta(days=1)).strftime("%Y-%m-%d")
        result = _load(prev)
        if result is not None:
            result["message"] = f"no cache for {date}, using {prev}"
            return result

    # Fallback: find latest cache file for this strategy
    try:
        files = sorted(_PAPER_DIR.glob(f"{prefix}_screening_cache_*.json"), reverse=True)
        for f in files:
            d = f.stem.replace(f"{prefix}_screening_cache_", "")
            result = _load(d)
            if result is not None:
                result["message"] = f"no cache for {date}, using {d}"
                return result
    except Exception:
        pass

    return {"date": date, "candidates": [], "message": "no cache found"}


@router.get("/main-cost-screening")
def main_cost_screening(date: str = "", min_score: int = 60, top_n: int = 30) -> dict:
    """主力成本（枯荣线）选股接口 - 优先读缓存"""
    import json
    from datetime import date as _date, datetime, timedelta

    today = _date.today()
    if not date:
        date = today.strftime("%Y-%m-%d")

    # 优先读缓存
    cache_file = _PAPER_DIR / f"main_cost_screening_cache_{date}.json"
    if not cache_file.exists():
        # 尝试读latest缓存
        cache_file = _PAPER_DIR / "main_cost_screening_cache_latest.json"

    if cache_file.exists():
        try:
            with open(cache_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            data["ok"] = True
            data["date"] = date
            return data
        except Exception as e:
            _log.error("read cache failed: %s", e)

    # 无缓存时返回空
    return {"ok": True, "date": date, "candidates": [], "total": 0, "message": "no cache, run screening first"}


@router.post("/sentiment/decision")
def set_sentiment_decision(body: dict) -> dict:
    """保存情绪选股决策笔记到当日缓存 JSON。

    body: {date?, decision, ai?}
    decision 为人工编辑文本；ai 为第4步 AI 分析原文（phase/analysis/suggestion）。
    返回: {ok, date, decision, ai} 或 {ok:false, error}
    """
    from datetime import date as _date
    date = body.get("date") or _date.today().strftime("%Y-%m-%d")
    decision = (body.get("decision") or "").strip()
    ai = body.get("ai")
    path = _PAPER_DIR / f"sentiment_screening_cache_{date}.json"
    data = _read_json(path)
    if not isinstance(data, dict) or not data:
        return {"ok": False, "error": f"缓存不存在: sentiment_screening_cache_{date}.json"}
    data["decision"] = decision
    if ai:
        data["decision_ai"] = ai
    _atomic_write_json(path, data)
    return _ok(date=date, decision=decision, ai=ai)


# ---------- 情绪选股 逐维度分析（主线/个股） ----------

_SENT_SCOPE_KEYS = ("mainlines", "stocks", "cycle")


def _sent_get_analysis(data: dict, scope_key: str, key: str, dimension: str) -> str:
    """读取缓存 analysis[scope_key][key][dimension] 的合并文本：manual 优先，否则 ai。"""
    try:
        dim = data.get("analysis", {}).get(scope_key, {}).get(key, {}).get(dimension, {})
        return (dim.get("manual") or dim.get("ai") or "")
    except Exception:
        return ""


def _sent_set_analysis(data: dict, scope_key: str, key: str, dimension: str, text: str, source: str) -> None:
    """写入缓存 analysis[scope_key][key][dimension][source] = text（就地修改 data）。"""
    data.setdefault("analysis", {}).setdefault(scope_key, {}).setdefault(key, {}).setdefault(dimension, {})
    node = data["analysis"][scope_key][key][dimension]
    node[source] = text
    if source == "manual" and not text:
        node.pop("manual", None)


@router.post("/sentiment/analysis/save")
def save_sentiment_analysis(body: dict) -> dict:
    """保存某个维度的人工分析到当日缓存。

    body: {date?, scope: mainlines|stocks, key: 主线名或代码, dimension, text}
    返回: {ok, date, scope, key, dimension, text} 或错误
    """
    from datetime import date as _date
    date = body.get("date") or _date.today().strftime("%Y-%m-%d")
    scope = body.get("scope")
    key = (body.get("key") or "").strip()
    dimension = (body.get("dimension") or "").strip()
    text = (body.get("text") or "").strip()
    if scope not in _SENT_SCOPE_KEYS:
        return {"ok": False, "error": f"scope 必须为 {_SENT_SCOPE_KEYS}"}
    if not key or not dimension:
        return {"ok": False, "error": "key 与 dimension 必填"}
    path = _PAPER_DIR / f"sentiment_screening_cache_{date}.json"
    data = _read_json(path)
    if not isinstance(data, dict) or not data:
        return {"ok": False, "error": f"缓存不存在: sentiment_screening_cache_{date}.json"}
    _sent_set_analysis(data, scope, key, dimension, text, "manual")
    _atomic_write_json(path, data)
    return _ok(date=date, scope=scope, key=key, dimension=dimension, text=text)


_SENT_DIM_PROMPTS = {
    "mainlines": {
        "地位优先": "你是A股短线板块地位分析师。下面给出某主线（板块）的全部成员个股列表（含名称、代码、涨幅、是否涨停、连板数、上板时间、地位role、概念concepts）。请基于这些成员，判断并点名：①龙头——市场总龙头或板块最高标（连板最高、上板早），是谁；②补涨龙——在龙头分歧/断板时第一个强势涨停的低位板（常1进2/2进3、最好带新属性），是谁；③日内先锋——板块分歧转一致时最先上板带动情绪的个股，是谁；④跟风——其余跟涨标的。逐条写出个股代码+名称及理由，绝不使用分数。",
        "筹码形态": "你是A股短线板块筹码与形态分析师。下面给出该板块成员列表。请从中筛出筹码与形态合适的个股并点名：①股性活跃（历史有连板/涨停次日常有溢价的，常是连板高标或反复涨停者）；②筹码结构干净（前期无密集套牢、近期换手充分，少套牢的平台/次新票优先）；③形态突破（处于平台突破或关键位置放量上板的）。逐条点名个股代码+名称并简述依据，不使用分数。",
        "盘口时机": "你是A股短线板块盘口与时机分析师。下面给出该板块成员列表（含涨停时间、是否涨停、上板时间）。请从中筛出盘口与时机合适的个股并点名：①涨停时间——越早涨停地位越高的（除龙头外），列出上板较早者；②封单质量——封板坚决、抛压小的（涨停且早封的优先）；③带动性——它涨停后能带动同类或整个板块的（通常是龙头/先锋）。逐条点名个股代码+名称并简述，不使用分数。",
    },
    "stocks": {
        "地位优先": "你是A股短线个股地位分析师。按当前标的的role判断地位：龙头（市场总龙头/板块龙头，参与需艺高人胆大）；补涨龙（龙头断板或分歧时第一个强势涨停的低位板，常1进2或2进3，最好有新属性）；日内先锋（板块分歧转一致时最先上板带动情绪的个股）。说明该标的是哪种地位及其含义，绝不使用分数。",
        "筹码形态": "你是A股短线个股筹码与形态分析师。根据个股涨幅、连板、是否涨停、所属概念具体分析：股性是否活跃（历史有连板/涨停次日常有溢价）、筹码结构是否干净（前期无密集套牢盘、近期换手充分）、形态是否突破（平台突破或关键位置）。点名该股，不使用分数。",
        "盘口时机": "你是A股短线个股盘口与时机分析师。具体分析：涨停时间（通常越早涨停地位越高，龙头除外）、封单质量（封板坚决、抛压小）、带动性（涨停后能否带动同类或整个板块）。点名该股，不使用分数。",
    },
    "cycle": {
        "strategy": "你是A股情绪周期操作策略顾问。根据当前情绪周期阶段，给出对应的具体操作策略（做不做/怎么做），结合涨停家数、涨跌家数、炸板、成交额。",
    },
}


@router.post("/sentiment/analysis/ai")
def ai_sentiment_analysis(body: dict) -> dict:
    """对某个维度调用 LLM 生成分析文本（不落盘，由前端保存或人工改写后保存）。

    body: {scope: mainlines|stocks, key, dimension, mainline?, stock?}
    mainline: 该主线的 dict（含 concept/n/zt_n/avg_chg/max_streak/score/heat/board_chg/stocks）
    stock:    该个股的 dict（含 code/name/chg/streak/is_zt/ltime/role/concepts）
    返回: {ok, analysis}
    """
    from strategies.common.llm_client import get_llm_client, is_llm_available
    scope = body.get("scope")
    key = (body.get("key") or "").strip()
    dimension = (body.get("dimension") or "").strip()
    if scope not in _SENT_SCOPE_KEYS or not key or not dimension:
        return {"ok": False, "error": "scope/key/dimension 必填"}
    prompt = _SENT_DIM_PROMPTS.get(scope, {}).get(dimension)
    if not prompt:
        return {"ok": False, "error": f"未知维度: {scope}/{dimension}"}
    if not is_llm_available():
        return {"ok": False, "error": "LLM 未配置"}
    # 构造用户上下文
    if scope == "cycle":
        breadth = body.get("breadth") or {}
        ctx = {
            "周期": body.get("cycle", ""),
            "涨家数": breadth.get("up_n"), "跌家数": breadth.get("down_n"),
            "涨停": breadth.get("limit_up"), "跌停": breadth.get("limit_down"),
            "炸板": breadth.get("broke_limit"), "两市成交额亿": breadth.get("total_amount_yi"),
            "涨幅>5%家数": breadth.get("gainer"), "最高连板": breadth.get("max_streak"),
        }
    elif scope == "mainlines":
        ml = body.get("mainline") or {}
        members = []
        for m in (ml.get("stocks") or [])[:12]:
            members.append({"name": m.get("name"), "code": m.get("code"), "chg": m.get("chg"),
                            "is_zt": m.get("is_zt"), "streak": m.get("streak"), "ltime": m.get("ltime"),
                            "role": m.get("role"), "concepts": m.get("concepts")})
        ctx = {
            "主线": ml.get("concept"), "家数": ml.get("n"), "涨停家数": ml.get("zt_n"),
            # 主线级字段不得叫「最高连板」——与市场级 breadth.max_streak 同名会让 AI 写成全市场口径
            "均涨": ml.get("avg_chg"), "主线最高板": ml.get("max_streak"), "强度分": ml.get("score"),
            "概念热度": (ml.get("heat") or 0), "板块涨幅%": ml.get("board_chg"),
            "当前周期": body.get("cycle", ""), "成员": members,
        }
    else:
        s = body.get("stock") or {}
        ctx = {
            "代码": s.get("code"), "名称": s.get("name"), "涨幅%": s.get("chg"),
            "连板": s.get("streak"), "是否涨停": s.get("is_zt"), "上板时间": s.get("ltime"),
            "地位": s.get("role"), "概念": s.get("concepts"),
            "属于主线": body.get("mainline", ""),
        }
    try:
        client = get_llm_client()
        result = client.chat_json(prompt, f"请分析：\n{json.dumps(ctx, ensure_ascii=False)}")
        analysis = str(result.get("analysis") or result.get("text") or "").strip()
        # 兼容返回 {analysis: ...} 或直接文本
        if not analysis and isinstance(result, str):
            analysis = result.strip()
        if not analysis:
            return {"ok": False, "error": "LLM 未返回有效分析"}
        return _ok(scope=scope, key=key, dimension=dimension, analysis=analysis)
    except Exception as e:
        return {"ok": False, "error": f"LLM 调用失败：{e}"}


_SENT_RANK_DIMS = [
    ("梯队", "梯队完整度（高标龙头—中位—低位跟风是否齐全）"),
    ("容量", "板块容量与人气（家数多、成交活跃、可容纳资金大）"),
    ("逻辑", "逻辑支撑（政策/行业事件/业绩预期等硬逻辑，而非纯消息）"),
    ("持续性", "持续性（能否连续多日活跃，还是可能一日游）"),
]


@router.post("/sentiment/analysis/rank-mainlines")
def rank_sentiment_mainlines(body: dict) -> dict:
    """对一组主线做四维度横向对比，选出当前最值得参与的主线。

    body: {date?, mainlines: [dict], cycle?, use_ai?}
    每个 mainline dict 含 concept/n/zt_n/avg_chg/max_streak/score/heat/board_chg/stocks。
    use_ai=false（默认）走纯规则四维度打分，不调 LLM；true 才调 LLM 分析。
    结果存 analysis.mainlines["结论"] = {winner: {manual|ai|rule: "...", ...}, scores: {...}}
    返回: {ok, date, conclusion, scores, winner}
    """
    from datetime import date as _date, datetime
    date = body.get("date") or _date.today().strftime("%Y-%m-%d")
    mls = body.get("mainlines") or []
    use_ai = bool(body.get("use_ai"))
    if not mls:
        return {"ok": False, "error": "mainlines 为空"}
    path = _PAPER_DIR / f"sentiment_screening_cache_{date}.json"
    data = _read_json(path)
    if not isinstance(data, dict) or not data:
        return {"ok": False, "error": f"缓存不存在: sentiment_screening_cache_{date}.json"}
    cycle = body.get("cycle", "")

    def _pick_leader(ml) -> str:
        """高标龙头：最高连板（≥2板）最强者优先；全不高即无龙头。"""
        sts = [s for s in (ml.get("stocks") or []) if (s.get("streak") or 0) > 0]
        if not sts:
            return ""
        top = max(s.get("streak") or 0 for s in sts)
        if top < 2:
            return ""
        ranked = sorted([s for s in sts if (s.get("streak") or 0) == top],
                        key=lambda s: str(s.get("ltime") or "99:99"))
        lead = ranked[0]
        return f"{lead.get('name') or lead.get('code')}({top}板)"

    def _pick_mid(ml) -> list:
        """中位股：有连板但不是最高连板，或1板里涨停较早的一批。"""
        sts = ml.get("stocks") or []
        if not sts:
            return []
        top = max((s.get("streak") or 0) for s in sts)
        if top < 2:
            return []
        mids = [s for s in sts if 0 < (s.get("streak") or 0) < top]
        return [f"{s.get('name') or s.get('code')}" for s in mids[:3]]

    def _pick_follower(ml) -> list:
        """低位跟风：首板成员，涨停时间较晚者；缺上板时间的排在已知之后。"""
        sts = ml.get("stocks") or []
        lows = [s for s in sts if (s.get("streak") or 0) == 0]
        # None→'99:99' 在降序下会排最前，等于把「数据缺失」当成「最晚涨停」
        known = sorted([s for s in lows if s.get("ltime")], key=lambda s: s["ltime"], reverse=True)
        unknown = [s for s in lows if not s.get("ltime")]
        return [f"{s.get('name') or s.get('code')}" for s in (known + unknown)[:4]]

    def _rule_analyze() -> tuple:
        """纯规则四维度定性分析（不调 LLM，不展示分数，点名具体个股）。
        返回 ({主线: {4维描述}}, winner, 选主线的总表述)。"""
        descs = {}
        for ml in mls[:12]:
            concept = ml.get("concept", "")
            n = ml.get("n") or 0
            zt = ml.get("zt_n") or 0
            streak = ml.get("max_streak") or 0
            board = ml.get("board_chg") or 0
            leader = _pick_leader(ml)
            mids = _pick_mid(ml)
            lows = _pick_follower(ml)
            # 梯队描述
            if leader:
                tier_desc = f"龙头：{leader}。" + (f"中位：{'、'.join(mids)}。" if mids else "缺中位。") + (f"跟风：{'、'.join(lows)}。" if lows else "缺低位跟风。")
                if not mids and not lows:
                    tier_desc = "不完整（只有龙头，缺中位和低位跟风）。"
            else:
                tier_desc = "不完整（无高标龙头）。" + (f"有低位跟风：{'、'.join(lows)}。" if lows else "")
            # 容量
            cap_desc = f"板块 {n} 家、涨停 {zt} 只。" + ("人气较旺、可容纳资金大。" if n >= 10 else "家数中等，容量有限。" if n >= 5 else "家数偏少，容量小。")
            # 逻辑（板块涨幅做真实催化代理，无政策/业绩直接标注）
            if board > 2:
                log_desc = "板块涨幅为正、疑似有行业真实催化，但本数据未标注政策/业绩明细。"
            elif board > 0:
                log_desc = "板块微涨，逻辑支撑偏弱，更多依赖题材情绪。"
            else:
                log_desc = "板块涨幅为负，未见明显硬逻辑支撑，疑似纯题材炒作。"
            # 持续性（呼应周期 + 板块涨幅）
            if "退潮" in (cycle or ""):
                cont_desc = "当前退潮期，炸板多、赚钱效应差，该主线大概率难以持续，仅宜首板试错。"
            elif streak >= 2 and board > 0:
                cont_desc = "有 2 板以上高度且板块正向，具备多日活跃潜力。"
            else:
                cont_desc = "高度或板块催化不足，存在一日游风险。"
            descs[concept] = {"梯队": tier_desc, "容量": cap_desc, "逻辑": log_desc, "持续性": cont_desc}
        # winner：梯队越完整 + 容量越大者优先（内部定性判断，不展示分数）
        def _strength(desc):
            d = desc.get("梯队", "")
            s = 0
            if "龙头" in d: s += 3
            if "中位" in d: s += 1
            if "跟风" in d: s += 1
            return s
        winner = max(descs, key=lambda k: (_strength(descs[k]), (next((m.get("n") or 0) for m in mls if m.get("concept") == k), 0))) if descs else ""
        reasons = "\n".join(f"· {k}：梯队{descs[k]['梯队']} 容量{descs[k]['容量']} 逻辑{descs[k]['逻辑']} 持续性{descs[k]['持续性']}" for k in descs)
        return descs, winner, reasons

    if not use_ai:
        descs, winner, reasons = _rule_analyze()
        if not winner:
            return {"ok": False, "error": "无合理主线可对比"}
        content = (
            f"选出主线：**{winner}**。\n\n"
            f"四维度对比（按描述，非分数）：\n{reasons}\n\n"
            f"【为何选 {winner}】：梯队结构相对更完整（有龙头并带中/低位跟风）、板块容量更大。"
        )
        _sent_set_analysis(data, "mainlines", "结论", "winner", content, "rule")
        data.setdefault("analysis", {}).setdefault("mainlines", {}).setdefault("结论", {})["descs"] = descs
        data.setdefault("updated_at", {})
        data["updated_at"]["mainlines_winner"] = datetime.now().isoformat(timespec="seconds")
        _atomic_write_json(path, data)
        return _ok(date=date, conclusion=content, descs=descs, winner=winner)

    from strategies.common.llm_client import get_llm_client, is_llm_available
    if not is_llm_available():
        return {"ok": False, "error": "LLM 未配置"}
    brief = []
    for ml in mls[:12]:
        members = [
            {"name": s.get("name") or s.get("code"), "streak": s.get("streak") or 0,
             "is_zt": s.get("is_zt"), "ltime": s.get("ltime"), "role": s.get("role")}
            for s in (ml.get("stocks") or [])
        ]
        brief.append({
            "主线": ml.get("concept"), "家数": ml.get("n"), "涨停": ml.get("zt_n"),
            # 同上：主线级字段用「主线最高板」，避免与市场级「最高连板」混淆
            "均涨%": ml.get("avg_chg"), "主线最高板": ml.get("max_streak"),
            "强度分": ml.get("score"), "概念热度": (ml.get("heat") or 0),
            "板块涨幅%": ml.get("board_chg"), "成员": members,
        })
    dims_desc = "、".join(f"{k}({v})" for k, v in _SENT_RANK_DIMS)
    prompt = (
        "你是A股短线主线横向对比分析师，基于当前情绪周期判断主线取舍。"
        "对每条主线逐条从四方面具体分析，并点名龙头/中位/跟风个股："
        f"{dims_desc}。绝不使用分数。最后综合选出当前【最值得参与的一条主线】。"
        "返回严格JSON：{\"winner\": \"<主线名>\", "
        "\"dims\": {\"<主线名>\": {\"梯队\":\"...\", \"容量\":\"...\", \"逻辑\":\"...\", \"持续性\":\"...\"}}, "
        "\"reason\": \"综合取舍理由(120字内)\"}"
    )
    user = (
        f"当前情绪周期：{body.get('cycle', '')}\n"
        f"待对比主线({len(brief)}条)：\n{json.dumps(brief, ensure_ascii=False)}"
    )
    try:
        client = get_llm_client()
        result = client.chat_json(prompt, user)
        dims = result.get("dims") or {}
        winner = result.get("winner") or ""
        reason = str(result.get("reason") or "").strip()
        if not winner:
            return {"ok": False, "error": "LLM 未选出主线"}
        lines = "\n".join(
            f"· {k}：梯队{d.get('梯队','')}容量{d.get('容量','')}逻辑{d.get('逻辑','')}持续性{d.get('持续性','')}"
            for k, d in dims.items()
        )
        content = (
            f"选出主线：**{winner}**。\n\n"
            f"四方面具体分析：\n{lines}\n\n"
            f"【取舍理由】{reason}"
        )
        _sent_set_analysis(data, "mainlines", "结论", "winner", content, "ai")
        data.setdefault("analysis", {}).setdefault("mainlines", {}).setdefault("结论", {})["descs"] = dims
        data.setdefault("updated_at", {})
        data["updated_at"]["mainlines_winner"] = datetime.now().isoformat(timespec="seconds")
        _atomic_write_json(path, data)
        return _ok(date=date, conclusion=content, descs=dims, winner=winner)
    except Exception as e:
        return {"ok": False, "error": f"LLM 调用失败：{e}"}


@router.post("/sentiment/analysis/rank-stocks")
def rank_sentiment_stocks(body: dict) -> dict:
    """对同一主线内的个股做三方面对比（地位优先/筹码形态/盘口时机），选出最优个股。

    body: {date?, mainline: str, stocks: [dict], cycle?}
    stocks 每项含 code/name/chg/streak/is_zt/ltime/role/concepts。
    结果存 analysis.stocks[mainline] = {descs: {code: {dim: text}}, winner_code, winner_name}
    返回: {ok, date, descs, winner, mainline}
    """
    from datetime import date as _date, datetime
    date = body.get("date") or _date.today().strftime("%Y-%m-%d")
    mainline = body.get("mainline") or ""
    stocks = body.get("stocks") or []
    cycle = body.get("cycle") or ""
    if not mainline or not stocks:
        return {"ok": False, "error": "mainline 和 stocks 必填"}
    path = _PAPER_DIR / f"sentiment_screening_cache_{date}.json"
    data = _read_json(path)
    if not isinstance(data, dict) or not data:
        return {"ok": False, "error": f"缓存不存在: sentiment_screening_cache_{date}.json"}
    from strategies.common.llm_client import get_llm_client, is_llm_available
    if not is_llm_available():
        return {"ok": False, "error": "LLM 未配置"}
    brief = []
    for s in stocks[:15]:
        brief.append({
            "代码": s.get("code"), "名称": s.get("name"), "涨幅%": s.get("chg"),
            "连板": s.get("streak"), "是否涨停": s.get("is_zt"), "上板时间": s.get("ltime"),
            "地位": s.get("role"), "概念": s.get("concepts", []),
        })
    prompt = (
        "你是A股短线个股横向对比分析师。对同板块内个股，从三方面逐只具体描述分析："
        "1.地位优先（龙头/补涨龙/日内先锋，各自含义）；"
        "2.筹码形态（股性活跃度/套牢盘/突破形态）；"
        "3.盘口时机（涨停时间/封单质量/带动性）。"
        "绝不使用分数。最后综合选出当前板块内【最值得参与的一只个股】。"
        "返回严格JSON：{\"descs\": {\"<代码>\": {\"地位优先\":\"...\", \"筹码形态\":\"...\", \"盘口时机\":\"...\"}}, "
        "\"winner_code\": \"<代码>\", \"winner_name\": \"<名称>\", \"reason\": \"综合理由(100字内)\"}"
    )
    user = (
        f"当前情绪周期：{cycle}\n"
        f"所属板块：{mainline}\n"
        f"待对比个股({len(brief)}只)：\n{json.dumps(brief, ensure_ascii=False)}"
    )
    try:
        client = get_llm_client()
        result = client.chat_json(prompt, user)
        descs = result.get("descs") or {}
        winner_code = result.get("winner_code") or ""
        winner_name = result.get("winner_name") or ""
        reason = str(result.get("reason") or "").strip()
        if not winner_code:
            return {"ok": False, "error": "LLM 未选出个股"}
        winner_desc = f"选出个股：**{winner_name}({winner_code})**。\n\n{reason}"
        _sent_set_analysis(data, "stocks", mainline, "winner", winner_desc, "ai")
        data.setdefault("analysis", {}).setdefault("stocks", {})[mainline] = {
            "descs": descs, "winner_code": winner_code, "winner_name": winner_name,
            "updated_at": datetime.now().isoformat(timespec="seconds"),
        }
        data.setdefault("updated_at", {})
        data["updated_at"][f"stocks_winner_{mainline}"] = datetime.now().isoformat(timespec="seconds")
        _atomic_write_json(path, data)
        return _ok(date=date, mainline=mainline, descs=descs, winner=winner_name, winner_code=winner_code)
    except Exception as e:
        return {"ok": False, "error": f"LLM 调用失败：{e}"}


# ---------- 情绪选股 AI 阶段分析 ----------

_SENT_STEP_PROMPTS = {
    1: (
        "你是A股短线情绪周期分析师。根据市场广度数据判断当前情绪周期阶段。"
        "阶段取值：冰点/启动/发酵/主升/分歧/退潮。"
        "判断要点：涨停家数、跌多涨少、炸板多、缩量与高标断板更可能是退潮或分歧而非主升。"
        "返回严格JSON：{\"phase\": \"阶段\", \"analysis\": \"判断依据(80字内)\", \"suggestion\": \"操作建议(60字内)\"}"
    ),
    2: (
        "你是A股短线主线板块分析师。判断主线板块的强度阶段。"
        "阶段取值：无主线/启动/加速/高潮/分歧/退潮。"
        "返回严格JSON：{\"phase\": \"阶段\", \"analysis\": \"判断依据(80字内)\", \"suggestion\": \"关注主线与建议(60字内)\"}"
    ),
    3: (
        "你是A股短线个股梯队分析师。分析候选股的地位结构和参与价值。"
        "阶段取值：梯队完整/梯队断层/梯队稀疏/无梯队。"
        "返回严格JSON：{\"phase\": \"阶段\", \"analysis\": \"梯队结构分析(80字内)\", \"suggestion\": \"值得关注与需回避的个股(80字内)\"}"
    ),
    4: (
        "你是A股短线交易决策顾问。综合情绪周期、主线板块、个股梯队给出综合阶段判断和操作策略。"
        "阶段取值：积极进攻/均衡配置/防守/空仓。"
        "必须从候选个股清单中挑选唯一一只最值得参与的个股（防守/空仓阶段也要挑，作为若参与时的首选，可为相对风险最低者）。"
        "严禁推荐候选清单之外的个股。"
        "推荐类型：当前适合进攻参与的标为「主动推荐」；防守/退潮阶段仍要交易的首选标为「被动推荐」。"
        "基于清单中该股的「现价/昨收/涨停与否」等真实价位给出操作区间，严禁编造价格："
        "支撑位=support，压力位=pressure，入场区间=entry_low~entry_high，出场区间=exit_low~exit_high（含预期/止盈逻辑），目标预期=target。"
        "返回严格JSON：{\"phase\": \"阶段\", \"analysis\": \"综合判断(100字内)\", \"suggestion\": \"做不做/在哪做/做哪个(100字内)\", \"stock\": {\"code\": \"股票代码\", \"name\": \"股票名称\", \"type\": \"主动推荐或被动推荐\", \"reason\": \"推荐理由(60字内)\", \"support\": \"支撑位\", \"pressure\": \"压力位\", \"entry_low\": \"入场价下限\", \"entry_high\": \"入场价上限\", \"exit_low\": \"出场价下限\", \"exit_high\": \"出场价上限\", \"target\": \"目标预期(60字内)\"}}"
    ),
}


def _build_sentiment_user_prompt(step: int, header: dict, candidates: list, prior: dict | None = None) -> str:
    """按 step 构造发给 LLM 的用户提示（精简数据避免 token 爆炸）。

    prior: step=4 时传入前三步的 AI 分析结果 {1: {...}, 2: {...}, 3: {...}}，
           让最终决策基于前序分析而非仅原始数据。
    """
    if step == 1:
        breadth = header.get("breadth") or {}
        data = {
            "cycle": header.get("cycle", ""),
            "breadth": {
                "limit_up": breadth.get("limit_up", 0),
                "limit_down": breadth.get("limit_down", 0),
                "up_n": breadth.get("up_n", 0),
                "down_n": breadth.get("down_n", 0),
                "broke_limit": breadth.get("broke_limit", 0),
                "total_amount_yi": breadth.get("total_amount_yi", 0),
                "gainer": breadth.get("gainer", 0),
                "max_streak": breadth.get("max_streak", 0),
            },
        }
        return f"市场广度数据：\n{json.dumps(data, ensure_ascii=False)}\n请判断当前情绪周期阶段。"
    if step == 2:
        mainlines = [
            {
                "concept": m.get("concept", ""),
                "score": m.get("score", 0),
                "n": m.get("n", 0),
                "zt_n": m.get("zt_n", 0),
                "max_streak": m.get("max_streak", 0),
                "avg_chg": m.get("avg_chg", 0),
            }
            for m in (header.get("mainlines") or [])[:12]
        ]
        return f"主线板块数据（共{len(header.get('mainlines') or [])}条，展示前12）：\n{json.dumps(mainlines, ensure_ascii=False)}\n请判断主线板块阶段。"
    if step == 3:
        stocks = []
        for c in candidates[:20]:
            s = c.get("stock") or {}
            stocks.append({
                "mainline": c.get("mainline", ""),
                "role": s.get("role", ""),
                "name": s.get("name", ""),
                "chg": s.get("chg", 0),
                "streak": s.get("streak", 0),
                "is_zt": s.get("is_zt", False),
            })
        return f"个股精选数据（共{len(candidates)}只，展示前20）：\n{json.dumps(stocks, ensure_ascii=False)}\n请分析梯队结构与参与价值。"
    # step 4 综合全部
    breadth = header.get("breadth") or {}
    summary = {
        "cycle": header.get("cycle", ""),
        "breadth": {k: breadth.get(k, 0) for k in ("limit_up", "gainer", "max_streak")},
        "mainline_count": len(header.get("mainlines") or []),
        "top_mainlines": [m.get("concept", "") for m in (header.get("mainlines") or [])[:5]],
        "candidate_count": len(candidates),
        "top_roles": [c.get("stock", {}).get("role", "") for c in candidates[:8]],
    }
    sticks = [
        {
            "代码": c.get("stock", {}).get("code", ""),
            "名称": c.get("stock", {}).get("name", ""),
            "地位": c.get("stock", {}).get("role", ""),
            "连板": c.get("stock", {}).get("streak", 0),
            "涨幅%": c.get("stock", {}).get("chg", 0),
            "现价": c.get("stock", {}).get("price", 0),
            "昨收": c.get("stock", {}).get("prev_close", 0),
            "是否涨停": c.get("stock", {}).get("is_zt", False),
            "上板时间": c.get("stock", {}).get("ltime", ""),
            "主线": c.get("mainline", ""),
        }
        for c in candidates[:20]
    ]
    msg = f"综合数据：\n{json.dumps(summary, ensure_ascii=False)}"
    if sticks:
        msg += f"\n\n候选个股清单（推荐必须从其中选出，不得编造清单外个股）：\n{json.dumps(sticks, ensure_ascii=False)}"
    if prior:
        parts = []
        for s in (1, 2, 3):
            p = prior.get(str(s)) or prior.get(s)
            if isinstance(p, dict) and p.get("analysis"):
                parts.append(
                    f"步骤{s}：阶段={p.get('phase', '')}；分析={p.get('analysis', '')}；建议={p.get('suggestion', '')}"
                )
        if parts:
            msg += "\n\n前序三步 AI 分析结果：\n" + "\n".join(parts)
    return msg + "\n请结合上述数据与前序分析，给出综合阶段判断和操作策略。"


@router.post("/sentiment/ai-analyze")
def sentiment_ai_analyze(body: dict) -> dict:
    """情绪选股 AI 阶段分析：针对某一步，调用本地/已配置 LLM 判断当前阶段。

    body: {step: 1|2|3|4, header: {...}, candidates: [...]}
    返回: {ok, step, phase, analysis, suggestion} 或 {ok:false, error}
    """
    from strategies.common.llm_client import get_llm_client, is_llm_available, load_llm_config
    from utils.logging_setup import get_run_logger
    _run_logger = get_run_logger("sentiment_ai_analyze", "ai_analysis")

    step_raw = body.get("step", 1)
    header = body.get("header") or {}
    candidates = body.get("candidates") or []
    _run_logger.info(
        "[sentiment-ai] 收到请求 step=%s header_keys=%s candidates=%d",
        step_raw, list(header.keys()), len(candidates),
    )

    _cfg = load_llm_config()
    import os as _os
    _dbg = {
        "provider": _cfg.provider, "model": _cfg.model,
        "key_len": len(_cfg.api_key), "key_prefix": _cfg.api_key[:6] if _cfg.api_key else "EMPTY",
        "base_url": _cfg.base_url,
        "env_provider": _os.environ.get("LANGCHAIN_PROVIDER", "<unset>"),
        "env_deepseek_key": bool(_os.environ.get("DEEPSEEK_API_KEY")),
        "env_openai_key": bool(_os.environ.get("OPENAI_API_KEY")),
        "env_openai_base": _os.environ.get("OPENAI_BASE_URL", "<unset>"),
    }
    _run_logger.info(
        "[sentiment-ai] LLM 配置 provider=%s model=%s base=%s key_prefix=%s",
        _cfg.provider, _cfg.model, _cfg.base_url, _dbg["key_prefix"],
    )

    if not is_llm_available():
        _run_logger.warning("[sentiment-ai] LLM 不可用 (api_key 为空且非 ollama)")
        return {"ok": False, "error": "LLM 未配置", "debug": _dbg}

    try:
        step = int(step_raw)
    except (TypeError, ValueError):
        _run_logger.warning("[sentiment-ai] step 参数非法: %r", step_raw)
        return {"ok": False, "error": f"step 必须为整数 1-4，收到 {step_raw!r}"}

    if step not in _SENT_STEP_PROMPTS:
        _run_logger.warning("[sentiment-ai] step 超范围: %s", step)
        return {"ok": False, "error": f"step 必须为 1-4，收到 {step}"}

    # step=3 与 rank-stocks 保持一致：逐主线、逐股三维度对比（地位优先/筹码形态/盘口时机），
    # 并写回缓存 analysis.stocks[code][dim].ai，供「个股分析汇总」复用。
    if step == 3:
        try:
            from datetime import datetime as _dt

            client = get_llm_client()
            date = body.get("date") or _dt.now().strftime("%Y-%m-%d")
            path = _PAPER_DIR / f"sentiment_screening_cache_{date}.json"
            data = _read_json(path)
            if not isinstance(data, dict) or not data:
                return {"ok": False, "error": f"缓存不存在: {path.name}"}

            # 按主线分组
            by_ml: dict[str, list] = {}
            for c in candidates:
                ml = c.get("mainline") or "其他"
                by_ml.setdefault(ml, []).append(c)
            if not by_ml:
                return {"ok": False, "error": "无候选个股"}

            all_winners: list[str] = []
            per_ml_summary: list[str] = []
            for mainline, grp in by_ml.items():
                brief = []
                for c in grp:
                    s = c.get("stock") or {}
                    brief.append({
                        "代码": s.get("code"), "名称": s.get("name"), "涨幅%": s.get("chg"),
                        "连板": s.get("streak"), "是否涨停": s.get("is_zt"), "上板时间": s.get("ltime"),
                        "地位": s.get("role"), "概念": s.get("concepts", []),
                    })
                prompt = (
                    "你是A股短线个股横向对比分析师。对同板块内个股，从三方面逐只具体描述分析："
                    "1.地位优先（龙头/补涨龙/日内先锋，各自含义）；"
                    "2.筹码形态（股性活跃度/套牢盘/突破形态）；"
                    "3.盘口时机（涨停时间/封单质量/带动性）。"
                    "绝不使用分数。最后综合选出当前板块内【最值得参与的一只个股】。"
                    "返回严格JSON：{\"descs\": {\"<代码>\": {\"地位优先\":\"...\", \"筹码形态\":\"...\", \"盘口时机\":\"...\"}}, "
                    "\"winner_code\": \"<代码>\", \"winner_name\": \"<名称>\", \"reason\": \"综合理由(100字内)\"}"
                )
                user = (
                    f"当前情绪周期：{header.get('cycle', '')}\n"
                    f"所属板块：{mainline}\n"
                    f"待对比个股({len(brief)}只)：\n{json.dumps(brief, ensure_ascii=False)}"
                )
                result = client.chat_json(prompt, user, temperature=0.1)
                descs = result.get("descs") or {}
                winner_code = result.get("winner_code") or ""
                winner_name = result.get("winner_name") or ""
                reason = str(result.get("reason") or "").strip()
                for code, dims in descs.items():
                    for dim in ("地位优先", "筹码形态", "盘口时机"):
                        txt = (dims.get(dim) or "").strip()
                        if txt:
                            data.setdefault("analysis", {}).setdefault("stocks", {}).setdefault(code, {}).setdefault(dim, {})["ai"] = txt
                if winner_code:
                    all_winners.append(f"{winner_name}({winner_code})")
                    per_ml_summary.append(f"{mainline}→{winner_name}({winner_code})：{reason[:60]}")
                _run_logger.info("[sentiment-ai] step=3 主线「%s」完成，%d 只，winner=%s", mainline, len(brief), winner_code)

            data.setdefault("updated_at", {})
            data["updated_at"]["stocks_ai_analyze"] = _dt.now().isoformat(timespec="seconds")
            _atomic_write_json(path, data)

            phase = "已完成三维度对比"
            analysis = f"已按主线逐股对比（共 {len(by_ml)} 条主线 / {sum(len(v) for v in by_ml.values())} 只），结果已写回「个股分析汇总」。"
            suggestion = "；".join(per_ml_summary) or "无"
            _run_logger.info("[sentiment-ai] step=3 完成 winners=%s", all_winners)
            return {
                "ok": True,
                "step": step,
                "phase": phase,
                "analysis": analysis,
                "suggestion": suggestion,
            }
        except Exception as e:
            _run_logger.error("[sentiment-ai] step=3 调用失败 错误=%s", e, exc_info=True)
            return {"ok": False, "error": f"LLM 调用失败：{e}"}

    system_prompt = _SENT_STEP_PROMPTS[step]
    user_prompt = _build_sentiment_user_prompt(step, header, candidates, prior=body.get("prior"))
    _run_logger.info(
        "[sentiment-ai] 调用 LLM step=%d sys_prompt_len=%d user_prompt_len=%d",
        step, len(system_prompt), len(user_prompt),
    )

    try:
        client = get_llm_client()
        result = client.chat_json(system_prompt, user_prompt, temperature=0.1)
        phase = str(result.get("phase", ""))
        analysis = str(result.get("analysis", ""))
        suggestion = str(result.get("suggestion", ""))
        stock = None
        if step == 4:
            s = result.get("stock")
            if isinstance(s, dict):
                s_type = str(s.get("type", "")).strip()
                if s_type not in ("主动推荐", "被动推荐"):
                    s_type = "主动推荐" if phase not in ("防守", "空仓") else "被动推荐"
                code = str(s.get("code", "")).strip()
                name = str(s.get("name", "")).strip()
                if code or name:
                    stock = {
                        "code": code,
                        "name": name,
                        "type": s_type,
                        "reason": str(s.get("reason", "")).strip(),
                        "support": str(s.get("support", "")).strip(),
                        "pressure": str(s.get("pressure", "")).strip(),
                        "entry": str(s.get("entry_low", "")).strip(),
                        "entry_high": str(s.get("entry_high", "")).strip(),
                        "exit": str(s.get("exit_low", "")).strip(),
                        "exit_high": str(s.get("exit_high", "")).strip(),
                        "target": str(s.get("target", "")).strip(),
                    }
            # 防幻觉：推荐必须来自候选清单；不在则回退到「真涨停+最高地位」候选
            def _cand_by_code(csrc):
                for c in csrc:
                    st = c.get("stock") or {}
                    if str(st.get("code", "")).strip() == str(stock.get("code", "")).strip():
                        return c
                return None

            if stock:
                valid = {str(c.get("stock", {}).get("code", "")).strip() for c in candidates if c.get("stock")}
                if stock["code"] not in valid and valid:
                    fallback = None
                    for c in candidates:
                        st = c.get("stock") or {}
                        if st.get("is_zt") or str(st.get("role", "")).startswith(("龙", "龙头", "补涨")):
                            fallback = c
                            break
                    if fallback is None and candidates:
                        fallback = candidates[0]
                    if fallback:
                        fst = fallback.get("stock") or {}
                        stock = {
                            "code": str(fst.get("code", "")),
                            "name": str(fst.get("name", "")),
                            "type": s_type,
                            "reason": f"原推荐{stock['name']}({stock['code']})不在候选清单，已回退为 {fst.get('name')}：{stock['reason']}",
                            "support": "", "pressure": "", "entry": "", "entry_high": "",
                            "exit": "", "exit_high": "", "target": "",
                        }
                # LLM 未给价位时，用候选真实价格推算下限（保守区间）
                if stock.get("entry") == "" or stock.get("exit") == "":
                    cand = _cand_by_code(candidates)
                    if cand:
                        st = cand.get("stock") or {}
                        price = st.get("price") or 0
                        if stock.get("entry") == "" and price:
                            stock["entry"] = f"{price * 0.98:.2f}"
                            stock["entry_high"] = stock["entry_high"] or f"{price * 1.005:.2f}"
                        if stock.get("exit") == "" and price:
                            stock["exit"] = f"{price * 1.04:.2f}"
                            stock["exit_high"] = stock["exit_high"] or f"{price * 1.10:.2f}"
        _run_logger.info(
            "[sentiment-ai] LLM 成功 step=%d phase=%s analysis_len=%d suggestion_len=%d stock=%s",
            step, phase, len(analysis), len(suggestion), stock,
        )
        # 保存 AI 分析结果到缓存（所有 step 都保存，避免刷新丢失）
        try:
            from datetime import datetime as _dt
            _save_date = body.get("date") or _dt.now().strftime("%Y-%m-%d")
            _save_path = _PAPER_DIR / f"sentiment_screening_cache_{_save_date}.json"
            _save_data = _read_json(_save_path)
            if isinstance(_save_data, dict):
                _save_data.setdefault("ai_analysis", {})[str(step)] = {
                    "phase": phase,
                    "analysis": analysis,
                    "suggestion": suggestion,
                    "stock": stock,
                    "updated_at": _dt.now().isoformat(timespec="seconds"),
                }
                _atomic_write_json(_save_path, _save_data)
                _run_logger.info("[sentiment-ai] step=%d 结果已保存到 %s", step, _save_path.name)
        except Exception as _save_err:
            _run_logger.warning("[sentiment-ai] 保存 step=%d 结果失败: %s", step, _save_err)

        return {
            "ok": True,
            "step": step,
            "phase": phase,
            "analysis": analysis,
            "suggestion": suggestion,
            "stock": stock,
        }
    except Exception as e:
        _run_logger.error("[sentiment-ai] LLM 调用失败 step=%s 错误=%s", step, e, exc_info=True)
        return {"ok": False, "error": f"LLM 调用失败：{e}", "debug": _dbg}


@router.get("/runaway-price")
def api_runaway_price(code: str = "", date: str = "") -> dict:
    """Calculate runaway price for a stock on a date."""
    if not code or not date:
        raise HTTPException(status_code=400, detail="code and date required")
    code = code.strip().lower()
    date = date.strip()

    # Auto-add market prefix if missing
    if not code.startswith(("sh", "sz")):
        if code.startswith(("6", "9")):
            code = "sh" + code
        elif code.startswith(("0", "3")):
            code = "sz" + code

    # Try runaway_price module first
    try:
        from analysis.runaway_price import calc_runaway_price
        result = calc_runaway_price(code, date)
        if result:
            return result
    except Exception:
        _log.warning("calc_runaway_price failed for %s on %s", code, date)

    # Fallback: query DB directly, handle mixed date formats
    db = _get_db()
    if db is None:
        raise HTTPException(status_code=503, detail="Database not available")
    try:
        date_int = int(date.replace("-", ""))
        # Try both string and integer date formats
        row = db.execute(
            "SELECT open, high, low, close FROM daily_kline WHERE code=? AND (date=? OR trade_date=?)",
            (code, date, date_int),
        ).fetchone()
        if row:
            o, h, l, c = row
            return {
                "code": code, "date": date,
                "open": o, "high": h, "low": l, "close": c,
                "runaway_price": round((h + l + o + c) / 4, 3),
            }
    finally:
        db.close()
    raise HTTPException(status_code=404, detail=f"No data for {code} on {date}")


@router.post("/portfolio/update-field")
def update_position_field(data: dict):
    """Update a single field of a position.

    Expects: {code, portfolio: "v1"|"trend", field, value}
    """
    code = data.get("code", "").strip().lower()
    portfolio = data.get("portfolio", "trend")
    field = data.get("field", "")
    value = data.get("value")

    if not code or not field:
        raise HTTPException(status_code=400, detail="Code and field required")

    state_file = "paper_trading_state.json" if portfolio == "v1" else "paper_trading_state_trend.json" if portfolio == "trend" else "paper_trading_state_ict.json"
    path = _PAPER_DIR / state_file
    state = _read_json(path)
    positions = state.get("positions", [])

    for p in positions:
        if p.get("code") == code:
            p[field] = value
            break
    else:
        raise HTTPException(status_code=404, detail=f"No position for {code}")

    state["positions"] = positions
    _atomic_write_json(path, state)
    return _ok()


@router.post("/portfolio/sell")
def sell_position(data: dict):
    """Sell a position from paper trading.

    Expects: {code, portfolio: "v1"|"trend"|"ict", shares?, reason?}
    """
    code = data.get("code", "").strip().lower()
    portfolio = data.get("portfolio", "trend")
    shares = data.get("shares")  # None means sell all
    reason = data.get("reason", "手动卖出")

    if not code:
        raise HTTPException(status_code=400, detail="Code required")

    # map frontend tab names to state file names
    _portfolio_file = {
        "v1": "paper_trading_state.json",
        "trend": "paper_trading_state_trend.json",
        "v5": "paper_trading_state_trend.json",
        "ict": "paper_trading_state_ict.json",
    }
    state_file = _portfolio_file.get(portfolio, "paper_trading_state_trend.json")
    path = _PAPER_DIR / state_file
    state = _read_json(path)
    positions = state.get("positions", [])

    # Find position
    pos = None
    for p in positions:
        if p.get("code") == code:
            pos = p
            break
    if not pos:
        raise HTTPException(status_code=404, detail=f"No position for {code}")

    sell_shares = shares if shares else pos.get("shares", 0)
    if sell_shares <= 0:
        raise HTTPException(status_code=400, detail="Invalid shares")

    buy_price = pos.get("buy_price", 0)
    # Get current price from Tencent
    current_price = pos.get("current_price", buy_price)
    try:
        from data.tencent_quotes import get_prices
        prices = get_prices([code])
        if code in prices:
            current_price = prices[code]
    except Exception:
        _log.warning("sell_position: get_prices failed for %s", code)

    pnl = (current_price - buy_price) * sell_shares
    pnl_pct = (current_price - buy_price) / buy_price * 100 if buy_price > 0 else 0

    today = date.today().strftime("%Y-%m-%d")

    # Add to history
    history = state.get("history", [])
    history.append({
        "date": today,
        "action": "sell",
        "code": code,
        "name": pos.get("name", ""),
        "price": current_price,
        "shares": sell_shares,
        "pnl": round(pnl, 2),
        "pnl_pct": round(pnl_pct, 2),
        "note": reason,
    })
    state["history"] = history

    # Update or remove position
    remaining = pos.get("shares", 0) - sell_shares
    if remaining <= 0:
        state["positions"] = [p for p in positions if p.get("code") != code]
    else:
        for p in positions:
            if p.get("code") == code:
                p["shares"] = remaining
                p["cost"] = buy_price * remaining
                break

    # Update cash
    state["cash"] = state.get("cash", 0) + current_price * sell_shares

    _atomic_write_json(path, state)
    return _ok(pnl=round(pnl, 2), price=current_price)


# ---------------------------------------------------------------------------
# Stock Data (个股数据)
# ---------------------------------------------------------------------------

@router.get("/stock/{code}")
def get_stock_info(code: str) -> dict:
    """Return basic stock info from the database."""
    db = _get_db()
    if db is None:
        raise HTTPException(status_code=503, detail="Database not available")
    try:
        from utils.config import get_date_col
        date_col, is_int = get_date_col()
        cur = db.cursor()
        # Get latest kline
        cur.execute(
            f"SELECT {date_col}, open, high, low, close, volume FROM daily_kline "
            f"WHERE code = ? ORDER BY {date_col} DESC LIMIT 500",
            (code,),
        )
        rows = cur.fetchall()
        # Get stock name
        cur.execute(f"SELECT name FROM {_stock_table()} WHERE code = ?", (code,))
        name_row = cur.fetchone()
        def _fmt(d):
            s = str(d)
            return f"{s[:4]}-{s[4:6]}-{s[6:8]}" if is_int else s
        return {
            "code": code,
            "name": name_row[0] if name_row else "",
            "kline": [
                {"date": _fmt(r[0]), "open": r[1], "high": r[2], "low": r[3], "close": r[4], "volume": r[5]}
                for r in rows
            ],
        }
    finally:
        db.close()


@router.get("/stock/{code}/intraday")
def get_stock_intraday(code: str) -> dict:
    """今日1分钟分时图，含 price + volume + prev_close。"""
    raw = code
    for pfx in ("sh", "sz", "bj"):
        if code.startswith(pfx):
            raw = code[len(pfx):]
            break
    try:
        from datetime import datetime, timedelta

        # 前收盘（DB 中 code 带 sz/sh 前缀）
        prev_close = None
        try:
            import sqlite3
            from pathlib import Path
            candidates = [r"G:\tdx_data\tdx_daily.db", r"E:\DataBase\tdx_data.db"]
            db_path = next((c for c in candidates if Path(c).exists()), None)
            if db_path:
                conn = sqlite3.connect(db_path)
                prefixes = []
                if code.startswith(("sh", "sz", "bj")):
                    prefixes = [code[:2]]
                else:
                    prefixes = ["sz", "sh", "bj"]
                for pfx in prefixes:
                    row = conn.execute(
                        "SELECT close FROM daily_kline WHERE code=? ORDER BY trade_date DESC LIMIT 1",
                        (f"{pfx}{raw}",),
                    ).fetchone()
                    if row:
                        prev_close = float(row[0])
                        break
                conn.close()
        except Exception:
            pass

        from mootdx.quotes import Quotes
        client = Quotes.factory(market='std')
        df = client.minute(symbol=raw)
        if df is not None and len(df) > 0:
            now = datetime.now()
            open_dt = datetime(now.year, now.month, now.day, 9, 31)
            result = []
            for i, (_, r) in enumerate(df.iterrows()):
                bar_dt = open_dt + timedelta(minutes=i)
                if bar_dt.hour == 11 and bar_dt.minute >= 31:
                    bar_dt += timedelta(minutes=89)
                t = bar_dt.strftime("%H:%M")
                p = float(r["price"])
                v = int(r.get("volume", 0))
                result.append({"t": t, "p": p, "v": v})
            return {"code": code, "bars": result, "prev_close": prev_close}
    except Exception:
        pass
    return {"code": code, "bars": [], "prev_close": None}


@router.get("/stock/{code}/intraday-judge")
def stock_intraday_judge(code: str) -> dict:
    """分时买点五规则判定（实时）：VWAP+回踩质量+底部稳定+二波上攻 → 可以买/观察/不买。"""
    try:
        from analysis.intraday_judge import load as judge_load

        return judge_load(code)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"分时判定失败: {e}") from e


@router.post("/stock/{code}/buy")
def buy_stock(code: str, data: dict):
    """Buy a stock into paper trading portfolio.

    Expects: {strategy: "fibonacci"|"trend"|"ict", name, price, score?, E?, stop?, ...}
    """
    strategy = data.get("strategy", "fibonacci")
    if strategy == "fibonacci":
        state_file = "paper_trading_state.json"
    elif strategy == "ict":
        state_file = "paper_trading_state_ict.json"
    else:
        state_file = "paper_trading_state_trend.json"
    path = _PAPER_DIR / state_file
    state = _read_json(path)
    if not state:
        state = {"initial_capital": 200000, "cash": 200000, "positions": [], "history": []}

    # Check if already held
    if any(p.get("code") == code for p in state.get("positions", [])):
        return _err("已持仓")

    # Check max positions (5)
    if len(state.get("positions", [])) >= 5:
        return _err("持仓已达上限(5只)")

    from utils.config import INITIAL_CAPITAL, COMMISSION, SLIPPAGE

    layer_divisor = 6
    layer = state.get("initial_capital", INITIAL_CAPITAL) / layer_divisor
    buy_amount = min(layer, state["cash"] - layer)
    if buy_amount <= 0:
        return _err("现金不足")

    price = data.get("price", 0)
    if price <= 0:
        return _err("无效价格")

    shares = int(buy_amount / price / 100) * 100
    if shares <= 0:
        return _err("股数不足(最少100股)")

    buy_price_adj = price * (1 + SLIPPAGE)
    total_cost = shares * buy_price_adj * (1 + COMMISSION)

    name = data.get("name", "")
    state["cash"] -= total_cost

    if strategy == "fibonacci":
        pos = {
            "code": code, "name": name,
            "buy_price": buy_price_adj, "shares": shares, "cost": total_cost,
            "current_price": buy_price_adj,
            "E": data.get("E", 0), "stop": data.get("stop", 0),
        }
    elif strategy == "ict":
        pos = {
            "code": code, "name": name,
            "buy_price": buy_price_adj, "shares": shares, "cost": total_cost,
            "current_price": buy_price_adj,
            "highest": buy_price_adj, "score": data.get("score", 0),
            "structure": data.get("structure", 0),
            "sweep_level": data.get("sweep_level"),
        }
    else:  # v5
        score = data.get("score", 0)
        pos = {
            "code": code, "name": name,
            "buy_price": buy_price_adj, "shares": shares, "cost": total_cost,
            "current_price": buy_price_adj,
            "highest": buy_price_adj, "score": score,
        }

    state.setdefault("positions", []).append(pos)
    today = date.today().strftime("%Y-%m-%d")
    state.setdefault("history", []).append({
        "date": today, "action": "buy",
        "code": code, "name": name,
        "price": buy_price_adj, "shares": shares,
    })

    try:
        _atomic_write_json(path, state)
        return _ok(
            message=f"买入 {name} {code}: {shares}股 @{buy_price_adj:.2f}",
            shares=shares, price=buy_price_adj, cost=total_cost,
        )
    except Exception as e:
        return _err(f"保存失败: {e}")


@router.get("/stock/{code}/indicators")
def get_stock_indicators(code: str) -> dict:
    """Return computed indicators for a stock."""
    db = _get_db()
    if db is None:
        raise HTTPException(status_code=503, detail="Database not available")
    try:
        cur = db.cursor()
        cols = {r[1] for r in cur.execute("PRAGMA table_info(daily_kline)").fetchall()}
        date_col = "trade_date" if "trade_date" in cols else "date"
        cur.execute(
            f"SELECT {date_col}, open, high, low, close, volume FROM daily_kline "
            f"WHERE code = ? ORDER BY {date_col} DESC LIMIT 120",
            (code,),
        )
        rows = cur.fetchall()
        if not rows:
            return {"code": code, "indicators": {}}

        # Compute basic indicators
        closes = [r[4] for r in reversed(rows)]
        volumes = [r[5] for r in reversed(rows)]

        def _ma(data: list, n: int) -> float | None:
            if len(data) < n:
                return None
            return sum(data[-n:]) / n

        def _rsi(data: list, n: int = 14) -> float | None:
            if len(data) < n + 1:
                return None
            gains, losses = [], []
            for i in range(-n, 0):
                diff = data[i] - data[i - 1]
                gains.append(max(diff, 0))
                losses.append(max(-diff, 0))
            avg_gain = sum(gains) / n
            avg_loss = sum(losses) / n
            if avg_loss == 0:
                return 100.0
            rs = avg_gain / avg_loss
            return round(100 - 100 / (1 + rs), 2)

        return {
            "code": code,
            "indicators": {
                "ma5": _ma(closes, 5),
                "ma10": _ma(closes, 10),
                "ma20": _ma(closes, 20),
                "ma60": _ma(closes, 60),
                "rsi14": _rsi(closes),
                "avg_volume_5": _ma(volumes, 5),
                "avg_volume_20": _ma(volumes, 20),
            },
        }
    finally:
        db.close()


def _compute_indicators_for_codes(codes: list[str]) -> dict:
    """批量计算多只股票的 MA/RSI，供工作台一次性下发。

    与 GET /stock/{code}/indicators 同口径（同一份 daily_kline 计算逻辑），
    但一次查库算完所有票，避免前端为 12 只票发 12 个请求。
    """
    out: dict = {}
    if not codes:
        return out
    db = _get_db()
    if db is None:
        return out
    try:
        cur = db.cursor()
        cols = {r[1] for r in cur.execute("PRAGMA table_info(daily_kline)").fetchall()}
        date_col = "trade_date" if "trade_date" in cols else "date"
        for code in codes:
            try:
                cur.execute(
                    f"SELECT close, volume FROM daily_kline "
                    f"WHERE code = ? ORDER BY {date_col} DESC LIMIT 120",
                    (code,),
                )
                rows = cur.fetchall()
                if not rows:
                    continue
                closes = [r[0] for r in reversed(rows)]
                volumes = [r[1] for r in reversed(rows)]

                def _ma(data: list, n: int) -> float | None:
                    if len(data) < n:
                        return None
                    return sum(data[-n:]) / n

                def _rsi(data: list, n: int = 14) -> float | None:
                    if len(data) < n + 1:
                        return None
                    gains, losses = [], []
                    for i in range(-n, 0):
                        diff = data[i] - data[i - 1]
                        gains.append(max(diff, 0))
                        losses.append(max(-diff, 0))
                    avg_gain = sum(gains) / n
                    avg_loss = sum(losses) / n
                    if avg_loss == 0:
                        return 100.0
                    rs = avg_gain / avg_loss
                    return round(100 - 100 / (1 + rs), 2)

                out[code] = {
                    "ma5": _ma(closes, 5),
                    "ma10": _ma(closes, 10),
                    "ma20": _ma(closes, 20),
                    "ma60": _ma(closes, 60),
                    "rsi14": _rsi(closes),
                }
            except Exception as exc:  # noqa: BLE001
                _log.warning("indicator compute failed for %s: %s", code, exc)
                continue
    finally:
        db.close()
    return out


# 信号类型识别：告警 key / msg → 归类，用于工作台的「技术信号分布」
_WB_SIGNAL_TYPES: list[tuple[str, str]] = [
    ("VWAP_LOSE", "跌破均价"),
    ("BELOW_VWAP_RUN", "压均价线"),
    ("FAKE_RALLY", "冲高回落"),
    ("ATR_STOP", "ATR止损"),
    ("DIRFLIP", "技术翻偏"),
    ("MACD", "MACD"),
    ("SELL", "卖出信号"),
    ("LIMIT", "逼近涨跌停"),
    ("LEVEL", "关键位"),
    ("MA5", "均线MA5"),
    ("T0", "做T"),
]


def _wb_signal_category(alert: dict) -> str:
    """把一条告警归类到信号类型（取 key 段优先，其次扫 msg）。"""
    key = str(alert.get("key") or "").upper()
    msg = str(alert.get("msg") or alert.get("detail") or "").upper()
    for token, label in _WB_SIGNAL_TYPES:
        if token in key:
            return label
    for token, label in _WB_SIGNAL_TYPES:
        if token in msg:
            return label
    return "其他"


def _wb_alert_stats(alerts: list, positions: list) -> dict:
    """告警统计：类型分布 + 按个股的压力（条数 / 高危数 / 类型明细）。"""
    by_type: dict = {}
    per_stock: dict = {}
    for a in alerts:
        if not isinstance(a, dict):
            continue
        cat = _wb_signal_category(a)
        by_type[cat] = by_type.get(cat, 0) + 1
        code = str(_alert_code(a) or "")
        if not code:
            continue
        slot = per_stock.setdefault(code, {"n": 0, "high": 0, "types": {}})
        slot["n"] += 1
        if str(a.get("level") or "") == "high":
            slot["high"] += 1
        slot["types"][cat] = slot["types"].get(cat, 0) + 1
    total = sum(by_type.values())
    types = sorted(by_type.items(), key=lambda kv: -kv[1])
    # 每只票的类型明细降序排列（前端直接渲染标签）
    for slot in per_stock.values():
        slot["types"] = [
            {"label": k, "count": v}
            for k, v in sorted(slot["types"].items(), key=lambda kv: -kv[1])[:4]
        ]
    return {
        "total": total,
        "by_type": [{"label": k, "count": v} for k, v in types],
        "per_stock": per_stock,
    }


def _wb_sample_alerts_by_code(alerts: list, limit: int) -> list:
    """按个股均匀采样告警，避免同一票同一时刻的告警把配额占满。

    告警按 ts 倒序后直接截断，会出现"只有 1 只票有告警、其余票看不到"的情况
    （同一轮扫描会同时产出几十条同一只票的信号）。这里改成先按 code 分组，
    每组按时间倒序取若干条，再按组交错合并，保证每只票都露脸。

    组内排序额外做一层"实质信号优先"：带完整推理链的卖出/止损/技术翻偏类告警
    排在前面，单纯的价格关键位提醒靠后 —— 否则一只票的十几条"下破关键位"会
    把真正该看的结论淹掉。
    """
    if limit <= 0 or not alerts:
        return []
    groups: dict = {}
    for a in alerts:
        if not isinstance(a, dict):
            continue
        code = str(_alert_code(a) or "")
        groups.setdefault(code, []).append(a)

    def _rank(a: dict) -> tuple:
        """组内排序键：实质信号 > 高危 > 时间倒序。"""
        key = str(a.get("key") or "").upper()
        msg = str(a.get("msg") or a.get("detail") or "")
        substantive = 1 if ("SELL" in key or "【" in msg) else 0
        high = 1 if str(a.get("level") or "") == "high" else 0
        return (-substantive, -high)

    for code, rows in groups.items():
        # 稳定排序：先按实质程度，再按原序（已是 ts 倒序）
        rows.sort(key=_rank)

    per_group = max(2, limit // max(1, len(groups)))
    picked: list = []
    depth = 0
    while len(picked) < limit:
        added = False
        for code in groups:
            rows = groups[code]
            if depth < len(rows):
                picked.append(rows[depth])
                added = True
                if len(picked) >= limit:
                    break
        if not added:
            break
        depth += 1
        if depth >= per_group:
            # 已达到每组配额上限，剩余名额让给还有余量的组
            groups = {c: r for c, r in groups.items() if depth < len(r)}
            if not groups:
                break
    return picked


def _wb_alert_freshness(latest_ts: str | None) -> dict:
    """告警流新鲜度：最新一条信号距今多久（盘中是否还在持续产出）。"""
    if not latest_ts:
        return {"latest_ts": None, "age_minutes": None, "level": "none"}
    try:
        ts = datetime.strptime(str(latest_ts)[:19], "%Y-%m-%d %H:%M:%S")
    except ValueError:
        return {"latest_ts": str(latest_ts), "age_minutes": None, "level": "unknown"}
    age = (datetime.now() - ts).total_seconds() / 60.0
    if age <= 5:
        level = "live"       # 5 分钟内 → 监控线程正在盘中持续产出
    elif age <= 30:
        level = "recent"
    elif age <= 180:
        level = "stale"
    else:
        level = "old"        # 超过 3 小时：今天基本没跑起来
    return {
        "latest_ts": ts.strftime("%Y-%m-%d %H:%M:%S"),
        "age_minutes": round(age, 1),
        "level": level,
    }


# ---------------------------------------------------------------------------
# Market Overview (市场概览)
# ---------------------------------------------------------------------------

@router.get("/market/overview")
def get_market_overview() -> dict:
    """Return market overview stats."""
    db = _get_db()
    if db is None:
        raise HTTPException(status_code=503, detail="Database not available")
    try:
        from utils.config import get_date_col
        date_col, _ = get_date_col()

        cur = db.cursor()
        cur.execute(f"SELECT MAX({date_col}) FROM daily_kline")
        latest = cur.fetchone()[0]
        if not latest:
            return {"latest_date": None, "stats": {}}

        latest_str = str(latest) if isinstance(latest, int) else latest

        # Get the two latest dates for fast join
        cur.execute(f"SELECT DISTINCT {date_col} FROM daily_kline ORDER BY {date_col} DESC LIMIT 2")
        dates = [r[0] for r in cur.fetchall()]
        if len(dates) < 2:
            return {"latest_date": latest_str, "stats": {"total": 0, "up": 0, "down": 0, "flat": 0}}

        cur.execute(
            f"SELECT a.code, a.close, b.close as prev_close "
            f"FROM daily_kline a JOIN daily_kline b ON a.code = b.code "
            f"WHERE a.{date_col} = ? AND b.{date_col} = ?",
            (dates[0], dates[1]),
        )
        rows = cur.fetchall()
        up = sum(1 for r in rows if r[1] and r[2] and r[1] > r[2])
        down = sum(1 for r in rows if r[1] and r[2] and r[1] < r[2])
        flat = len(rows) - up - down

        return {
            "latest_date": latest_str,
            "stats": {"total": len(rows), "up": up, "down": down, "flat": flat},
        }
    finally:
        db.close()


_market_snapshot_cache: dict | None = None
_market_snapshot_time: float = 0
MARKET_SNAPSHOT_TTL = 30  # seconds


def _market_snapshot(limit: int = 20) -> dict:
    """全市场实时快照（腾讯批量行情，30s 缓存）。

    返回：涨跌家数 / 涨跌停家数 / 实时成交额榜 TOP N / 行情时间戳。
    盘中取到的是「此刻」的盘面；盘后取到的是当日收盘快照（成交额榜仍是当日最终值）。
    """
    global _market_snapshot_cache, _market_snapshot_time
    now = time.time()
    if (
        _market_snapshot_cache is not None
        and now - _market_snapshot_time < MARKET_SNAPSHOT_TTL
        and len(_market_snapshot_cache.get("top_amount") or []) >= max(int(limit), 1)
    ):
        return _market_snapshot_cache

    db = _get_db()
    if db is None:
        raise HTTPException(status_code=503, detail="Database not available")
    try:
        cur = db.cursor()
        cur.execute(
            f"SELECT code FROM {_stock_table(db)} WHERE code LIKE 'sh60%' "
            f"OR code LIKE 'sz00%' OR code LIKE 'sz30%'"
        )
        codes_raw = [r[0] for r in cur.fetchall()]
    finally:
        db.close()

    from data.tencent_quotes import fetch_detail

    quotes = fetch_detail(codes_raw) if codes_raw else {}
    up = down = flat = limit_up = limit_down = 0
    quote_time = ""
    for full_code, q in quotes.items():
        chg = q["change_pct"]
        if chg > 0:
            up += 1
        elif chg < 0:
            down += 1
        else:
            flat += 1
        price = q["price"]
        prev_close = q["prev_close"]
        if prev_close > 0 and price > 0:
            actual_pct = (price - prev_close) / prev_close
            threshold = 0.198 if full_code.startswith(("sh68", "sz30")) else 0.098
            if actual_pct >= threshold:
                limit_up += 1
            elif actual_pct <= -threshold:
                limit_down += 1
        qt = str(q.get("quote_time") or "")
        if qt > quote_time:
            quote_time = qt

    # 实时成交额榜：按当日累计成交额（万元）排序 —— 盘中排的是此刻的榜，不是昨天收盘的榜
    top_amount = []
    for full_code, q in sorted(
        quotes.items(), key=lambda kv: -(kv[1].get("amount") or 0)
    )[: max(int(limit), 1)]:
        top_amount.append({
            "code": full_code,
            "name": q.get("name") or "",
            "price": q.get("price"),
            "pct": q.get("change_pct"),
            "amount": q.get("amount") or 0,        # 万元
            "quote_time": q.get("quote_time") or "",
        })

    result = {
        "up": up, "down": down, "flat": flat,
        "limit_up": limit_up, "limit_down": limit_down,
        "total": up + down + flat,
        "as_of": datetime.now().strftime("%H:%M:%S"),
        "quote_time": quote_time,
        "top_amount": top_amount,
        # 全量行情字典：供同一次拉取的其他子源复用（实时涨幅猎手），
        # 避免再打一次腾讯全市场接口（~3s/轮）。fetch_detail 是 fetch_quotes 的超集。
        "quotes": quotes,
    }
    _market_snapshot_cache = result
    _market_snapshot_time = now
    return result


@router.get("/market/realtime")
def get_market_realtime() -> dict:
    """Real-time market advance/decline stats via Tencent API (cached 30s)."""
    snap = _market_snapshot(limit=20)
    return {
        "up": snap["up"], "down": snap["down"], "flat": snap["flat"],
        "limit_up": snap["limit_up"], "limit_down": snap["limit_down"],
        "total": snap["total"],
        "as_of": snap["as_of"], "quote_time": snap["quote_time"],
    }


def _get_auction_breadth(date_str: str = None) -> dict:
    """Calculate market breadth from auction data (after 9:25 auction ends).

    Uses auction_price vs prev_close to determine gap direction,
    and approximates limit_up/limit_down based on gap threshold.
    """
    if date_str is None:
        from datetime import date
        date_str = date.today().isoformat()

    db = _get_db()
    if db is None:
        return {"up": 0, "down": 0, "flat": 0, "limit_up": 0, "limit_down": 0, "total": 0}
    try:
        cur = db.cursor()
        rows = cur.execute(
            "SELECT code, auction_price, prev_close FROM auction WHERE date=? AND prev_close > 0 AND auction_price > 0",
            (date_str,)
        ).fetchall()
    finally:
        db.close()

    up = down = flat = limit_up = limit_down = 0
    for code, auction_price, prev_close in rows:
        if not prev_close or not auction_price:
            continue
        gap = (auction_price - prev_close) / prev_close

        # 确定股票类型 (创业板/科创板涨跌幅20%)
        bare = code[2:] if code.startswith(("sh", "sz", "bj")) else code
        is_20pct = bare.startswith(("30", "68"))
        threshold = 0.198 if is_20pct else 0.098

        if gap > 0:
            up += 1
        elif gap < 0:
            down += 1
        else:
            flat += 1

        if gap >= threshold:
            limit_up += 1
        elif gap <= -threshold:
            limit_down += 1

    return {
        "up": up, "down": down, "flat": flat,
        "limit_up": limit_up, "limit_down": limit_down,
        "total": up + down + flat,
    }


_sw_cache: dict = {}
_sw_cache_time: float = 0
_SW_CACHE_TTL = 30  # 30秒缓存


def _get_sw_industry_changes(date_str: str = None) -> dict:
    """获取各行业竞价平均涨幅 {industry_l1: 涨幅%}，基于竞价数据，30秒缓存。

    腾讯行情不支持申万801xxx指数，改为用 auction 表按 stock_ths_industry.industry_l1
    分组计算竞价均价相对昨收的平均涨幅。
    """
    global _sw_cache, _sw_cache_time
    now = time.time()
    if _sw_cache and now - _sw_cache_time < _SW_CACHE_TTL:
        return _sw_cache

    if date_str is None:
        from datetime import date
        date_str = date.today().isoformat()

    db = _get_db()
    if db is None:
        return _sw_cache or {}
    try:
        rows = db.execute(
            """SELECT t.industry_l1,
                      AVG((a.auction_price - a.prev_close) / a.prev_close * 100)
               FROM auction a
               JOIN stock_ths_industry t
                 ON t.code = CASE WHEN a.code LIKE '6%' THEN 'sh' ELSE 'sz' END || a.code
               WHERE a.date=? AND a.prev_close > 0 AND a.auction_price > 0
               GROUP BY t.industry_l1""",
            (date_str,),
        ).fetchall()
    finally:
        db.close()

    result = {name: float(chg) for name, chg in rows if name}
    if result:
        _sw_cache = result
        _sw_cache_time = now
    return result


def _get_stock_industry_l1(code: str) -> str:
    """获取个股的申万一级行业分类。"""
    db = _get_db()
    if db is None:
        return ""
    try:
        row = db.execute(
            "SELECT industry_l1 FROM stock_ths_industry WHERE code=?",
            (code,)
        ).fetchone()
        return row[0] if row and row[0] else ""
    except Exception:
        return ""
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Daily Review (每日复盘看板) — 移植自 Vibe-Research market.py / gstock.py
# 数据源：腾讯 gtimg（指数，不封IP）+ 东财 push2/push2ex（em_get 内置限流）
# ---------------------------------------------------------------------------

_review_cache: dict = {}
_REVIEW_TTL = 300  # 5 分钟；数据源为空的结果不缓存，下次请求直接重试


def _review_cached(key: str, fn, valid=bool, ttl: float | None = None):
    now = time.time()
    hit = _review_cache.get(key)
    if hit and now - hit[0] < (ttl if ttl is not None else _REVIEW_TTL):
        return hit[1]
    val = fn()
    if valid(val):
        _review_cache[key] = (now, val)
    return val


def _em_num(v) -> int:
    try:
        return int(float(v))
    except (ValueError, TypeError):
        return 0


_A_INDEX_CODES = ["sh000001", "sz399001", "sz399006", "sh000688"]  # 上证/深成/创业板/科创50


@router.get("/market/indices")
def get_market_indices() -> list[dict]:
    """A股大盘指数实时行情（上证/深证成指/创业板指/科创50），腾讯源。"""
    from data.tencent_quotes import fetch_quotes

    quotes = fetch_quotes(_A_INDEX_CODES)
    out = []
    for full in _A_INDEX_CODES:
        q = quotes.get(full)
        if q:
            out.append({"name": q["name"], "price": q["price"], "change_pct": q["change_pct"]})
    return out


_GLOBAL_INDICES = (
    {"key": "dji", "name": "道琼斯", "secid": "100.DJIA", "region": "美股"},
    {"key": "spx", "name": "标普500", "secid": "100.SPX", "region": "美股"},
    {"key": "ndx", "name": "纳斯达克", "secid": "100.NDX", "region": "美股"},
    {"key": "hsi", "name": "恒生指数", "secid": "100.HSI", "region": "港股"},
    {"key": "hstech", "name": "恒生科技", "secid": "124.HSTECH", "region": "港股"},
)


def _push2_stock_get(secid: str, fields: str) -> dict | None:
    """东财 push2 stock/get：push2 优先、失败降级 push2delay（延时行情，看板场景足够）。"""
    from data.eastmoney import em_get

    headers = {"User-Agent": "Mozilla/5.0"}
    for host in ("push2.eastmoney.com", "push2delay.eastmoney.com"):
        try:
            r = em_get(f"https://{host}/api/qt/stock/get",
                       params={"secid": secid, "fields": fields},
                       headers=headers, timeout=10)
            d = r.json().get("data")
        except Exception:
            continue
        if d:
            return d
    return None


def _em_price(d: dict, key: str):
    """f43 等价格字段：除以 10^f59 还原。'-'/None → None。"""
    v = d.get(key)
    if not isinstance(v, (int, float)):
        return None
    dec = d.get("f59")
    if not isinstance(dec, int):
        dec = 2
    return round(v / (10 ** dec), dec)


@router.get("/market/global-indices")
def get_global_indices() -> list[dict]:
    """全球指数快照（道指/标普500/纳指/恒生/恒生科技），5 分钟缓存。"""
    def build():
        out = []
        for idx in _GLOBAL_INDICES:
            d = _push2_stock_get(idx["secid"], "f43,f57,f58,f59,f60,f170")
            if not d:
                continue
            chg = d.get("f170")
            out.append({
                "key": idx["key"], "name": idx["name"], "region": idx["region"],
                "price": _em_price(d, "f43"),
                "change_pct": round(chg / 100, 2) if isinstance(chg, (int, float)) else None,
            })
        return out
    return _review_cached("global_indices", build, valid=bool)


_EM_ZT_UT = "7eea3edcaed734bea9cbfc24409ed989"


def _em_zt_pool_raw(endpoint: str, date_str: str, sort: str = "fbt:asc") -> dict:
    """东财涨停板行情中心原始池（push2ex）—— 返回 {pool, tc, qdate}。

    ⚠️ 两个坑，都实测过：
      1. **`qdate` 不可信**：无论请求哪一天，它都返回「最近有数据的那天」
         （请求 20261217 也返回 qdate=20261218）。真正的池日期只能靠**内容**判断。
      2. **`getYesterdayZTPool` 的 pool 恒为空列表**，但 `tc` 是对的（昨涨停家数）。
         所以昨涨停家数要用 `tc`，拿不到再回退到「上一交易日涨停池」的条数。
    """
    from data.eastmoney import em_get

    url = f"https://push2ex.eastmoney.com/{endpoint}"
    params = {"ut": _EM_ZT_UT, "dpt": "wz.ztzt", "Pageindex": 0,
              "pagesize": 10000, "sort": sort, "date": date_str}
    headers = {"User-Agent": "Mozilla/5.0", "Referer": "https://quote.eastmoney.com/"}
    try:
        r = em_get(url, params=params, headers=headers, timeout=10)
        data = (r.json().get("data") or {})
        return {"pool": data.get("pool") or [], "tc": data.get("tc"), "qdate": data.get("qdate")}
    except Exception:
        return {"pool": [], "tc": None, "qdate": None}


def _em_zt_pool(endpoint: str, date_str: str, sort: str = "fbt:asc") -> list[dict]:
    """东财涨停板行情中心原始池（push2ex）。
    endpoint: getTopicZTPool(涨停) / getTopicZBPool(炸板) / getTopicDTPool(跌停) / getYesterdayZTPool(昨涨停)
    date: YYYYMMDD 交易日；非交易日/参数错 → []。

    ⚠️ 非交易日**不会返回空**，而是返回「最近一个交易日的池」（实测请求 20261219
       拿到 20261218 的 50 家）。所以调用方必须自己保证 date 是交易日，
       否则会把上一场的数据当成今天的。
    """
    return _em_zt_pool_raw(endpoint, date_str, sort)["pool"]


def _wb_is_trade_day(d) -> bool:
    """d 是否 A 股交易日（本地日历，2026 节假日已含；取不到则退化为工作日判断）。"""
    try:
        from data.trading_calendar import is_trading_day
        return bool(is_trading_day(d))
    except Exception:  # noqa: BLE001
        return getattr(d, "weekday", lambda: 5)() < 5


def _wb_prev_trade_day(d):
    """d 的上一个交易日（date 对象）；取不到返回 None。"""
    try:
        from data.trading_calendar import prev_trading_day
        return prev_trading_day(d)
    except Exception:  # noqa: BLE001
        out = d - timedelta(days=1)
        for _ in range(30):
            if _wb_is_trade_day(out):
                return out
            out -= timedelta(days=1)
        return None


def _wb_resolve_session_pool(back_days: int = 12):
    """解析「当前有效的那一场涨停池」。

    返回 ``(target_date, target_pool)``：
      - 盘中交易日 → target = 今天，pool = 今天的实时池（随盘变化）
      - 盘后 / 非交易日 → target = 最近一个交易日，pool = 那一场的定稿池

    ⚠️ 必须**只在交易日上回溯**：东财涨停池对非交易日的请求会返回最近交易日的池
       （实测请求 20261219 拿到 20261218 的 50 家），不按交易日过滤就会把
       上一场的数据挂到今天的日期上。
    """
    today = datetime.now().date()
    for back in range(back_days):
        d = today - timedelta(days=back)
        if not _wb_is_trade_day(d):
            continue
        pool = _em_zt_pool("getTopicZTPool", d.strftime("%Y%m%d"), "fbt:asc")
        if pool:
            return d, pool
    return None, []


def _em_f(v):
    """东财数值字段可能是 '-'（停牌/无数据）→ 归一成 float 或 None。"""
    return v if isinstance(v, (int, float)) else None


@router.get("/market/emotion")
def get_short_term_emotion(max_age: float | None = None) -> dict:
    """短线情绪（聚合口径）：连板梯队 / 最高连板 / 炸板率 / 封板率 / 晋级率 / 涨跌停家数 + 连板股清单。
    数据源＝东财涨停板四池（push2ex）。

    max_age：缓存有效期（秒）。工作台盘中用 20s，避免封板率/炸板率滞后 5 分钟。
    """
    def build():
        # 定位「当前有效的那一场」：只在**交易日**上回溯。
        # ⚠️ 东财涨停池对非交易日的请求会返回最近交易日的池（实测请求 20261219
        #    拿到 20261218 的 50 家）。原来直接按「今天往前回溯」，
        #    非交易日会把 date 标成请求日、数据却是上一场的 → 日期与内容对不上。
        from collections import Counter

        today = datetime.now().date()
        target, zt = _wb_resolve_session_pool()
        if not target:
            return {}
        resolved = target.strftime("%Y%m%d")
        is_today = target == today

        zb = _em_zt_pool("getTopicZBPool", resolved, "fbt:asc")    # 炸板池
        dt = _em_zt_pool("getTopicDTPool", resolved, "fund:asc")   # 跌停池

        boards = [_em_num(p.get("lbc")) or 1 for p in zt]          # 每只连板数（缺省按 1 板）
        lianban = [b for b in boards if b >= 2]                    # 2 板及以上（连板）
        # 连板梯队：2/3/4/5+ 各多少家（5 代表 5 板及以上）
        tiers = Counter(min(b, 5) for b in lianban)
        ladder = [{"boards": b, "count": tiers[b], "plus": b >= 5} for b in sorted(tiers)]

        # 连板股清单（2 板+，客观公开榜单数据；按连板数、成交额降序）
        lianban_stocks = sorted(
            ({
                "code": str(p.get("c", "")), "name": p.get("n", ""),
                "boards": _em_num(p.get("lbc")) or 1,
                "price": round((_em_f(p.get("p")) or 0) / 1000, 2),
                "pct": round(_em_f(p.get("zdp")) or 0, 2),
                "amount": _em_f(p.get("amount")),
                "float_cap": _em_f(p.get("ltsz")),
                "industry": p.get("hybk", ""),
            } for p in zt if (_em_num(p.get("lbc")) or 1) >= 2),
            key=lambda x: (-x["boards"], -(x["amount"] or 0)),
        )

        # 昨涨停家数（晋级率的分母）：
        #   `getYesterdayZTPool` 的 pool 恒空，只能取 tc；再用「上一交易日涨停池」条数兜底。
        yzt_meta = _em_zt_pool_raw("getYesterdayZTPool", resolved, "zs:desc")
        yzt_count = yzt_meta.get("tc") or 0
        prev_day = _wb_prev_trade_day(target)
        prev_pool = []
        if prev_day:
            prev_pool = _em_zt_pool("getTopicZTPool", prev_day.strftime("%Y%m%d"), "fbt:asc")
            yzt_count = len(prev_pool) or yzt_count

        zt_count, zb_count = len(zt), len(zb)
        attempts = zt_count + zb_count                              # 尝试涨停 = 封住 + 炸板
        seal_rate = round(zt_count / attempts, 3) if attempts else None      # 封板率
        break_rate = round(zb_count / attempts, 3) if attempts else None     # 炸板率
        # 晋级率＝本场 2 板+（＝昨涨停今又停）÷ 昨涨停家数
        promotion_rate = round(len(lianban) / yzt_count, 3) if yzt_count else None

        return {
            "date": f"{resolved[:4]}-{resolved[4:6]}-{resolved[6:]}",
            # is_today=False → 这一场已经收盘定稿（不是"今天的盘中实时"）
            "is_today": is_today,
            "basis": "intraday" if is_today else "close",
            "zt_count": zt_count, "dt_count": len(dt), "zb_count": zb_count,
            "max_boards": max(boards) if boards else 0,
            "lianban_count": len(lianban), "ladder": ladder,
            "lianban_stocks": lianban_stocks,
            "seal_rate": seal_rate, "break_rate": break_rate,
            "promotion_rate": promotion_rate, "yzt_count": yzt_count,
        }
    return _review_cached("emotion", build, ttl=max_age)



_EM_ALL_A = "m:0 t:6,m:0 t:80,m:1 t:2,m:1 t:23,m:0 t:81 s:2048"  # 沪深京 A 股


def _em_clist(fs: str, fields: str, fid: str = "f3", pz: int = 20, po: int = 1) -> list[dict]:
    """东财行情中心 clist：push2 优先、失败降级 push2delay。"""
    from data.eastmoney import em_get

    params = {"pn": 1, "pz": pz, "po": po, "np": 1, "fltt": 2, "invt": 2,
              "fid": fid, "fs": fs, "fields": fields}
    headers = {"User-Agent": "Mozilla/5.0"}
    for host in ("push2.eastmoney.com", "push2delay.eastmoney.com"):
        try:
            r = em_get(f"https://{host}/api/qt/clist/get", params=params,
                       headers=headers, timeout=12)
            diff = (r.json().get("data") or {}).get("diff") or []
            if diff:
                return diff
        except Exception:
            continue
    return []


def _em_sectors() -> list[dict]:
    """行业资金流（按主力净流入降序）。东财行业板块 clist。"""
    diff = _em_clist("m:90 t:2", "f12,f14,f3,f62,f104,f135,f136", fid="f62", pz=90)
    out = []
    for d in diff:
        net = _em_f(d.get("f62"))
        inflow = _em_f(d.get("f135"))
        outflow = _em_f(d.get("f136"))
        out.append({
            "name": d.get("f14", ""),
            "pct": round(_em_f(d.get("f3")) or 0, 2),
            "net": round(net / 1e8, 2) if net is not None else None,
            "inflow": round(inflow / 1e8, 2) if inflow is not None else None,
            "outflow": round(outflow / 1e8, 2) if outflow is not None else None,
            "firms": _em_num(d.get("f104")),
        })
    return [s for s in out if s["name"]]


def _em_sentiment() -> dict:
    """市场情绪：涨跌家数（复用腾讯全市场实时统计，30s 缓存）+ 涨停/跌停（东财四池）+ 宽度/投机度机械分档。"""
    try:
        realtime = get_market_realtime()
    except HTTPException:
        return {}
    up, down, flat = realtime.get("up", 0), realtime.get("down", 0), realtime.get("flat", 0)

    today = datetime.now().strftime("%Y%m%d")
    zt_pool = _em_zt_pool("getTopicZTPool", today)
    dt_pool = _em_zt_pool("getTopicDTPool", today)

    def _real(pool: list[dict]) -> int:
        # 真实涨停/跌停：剔除 ST 与未开板次新（名称 N/C 开头）
        return sum(1 for p in pool
                   if "ST" not in str(p.get("n", "")).upper()
                   and not str(p.get("n", "")).startswith(("N", "C")))

    zt, zt_real = len(zt_pool), _real(zt_pool)
    dt, dt_real = len(dt_pool), _real(dt_pool)

    r = up / max(down, 1)
    if up < 600:
        breadth = "冰点"
    elif r < 0.7:
        breadth = "偏弱"
    elif r < 1.2:
        breadth = "中性"
    elif r < 2.5:
        breadth = "偏强"
    else:
        breadth = "普涨"
    speculation = "亢奋" if zt_real >= 100 else "活跃" if zt_real >= 60 else "普通" if zt_real >= 30 else "冰点"

    return {
        "up": up, "down": down, "flat": flat,
        "zt": zt, "zt_real": zt_real, "dt": dt, "dt_real": dt_real,
        "breadth": breadth, "speculation": speculation,
        "date": datetime.now().strftime("%Y-%m-%d"),
    }


@router.get("/market/pulse")
def get_market_pulse() -> dict:
    """市场情绪 + 行业资金流 + 全市场成交额榜 TOP20（每日复盘看板聚合），5 分钟缓存。"""
    def build():
        return {
            "sentiment": _em_sentiment(),
            "sectors": _em_sectors(),
            "turnover": {"stocks": _em_turnover_top(20),
                         "updated": datetime.now().strftime("%Y-%m-%d %H:%M")},
            "updated": datetime.now().strftime("%Y-%m-%d %H:%M"),
        }
    return _review_cached("pulse", build, valid=lambda v: bool(v.get("sentiment") or v.get("sectors")))


def _em_turnover_top(n: int = 20) -> list[dict]:
    """全市场成交额榜（沪深京 A 股按成交额降序 TopN，客观公开榜单）。"""
    diff = _em_clist(_EM_ALL_A, "f12,f14,f2,f3,f6,f20,f21,f100", fid="f6", pz=n)
    return [{
        "code": str(d.get("f12", "")), "name": d.get("f14", ""),
        "price": _em_f(d.get("f2")), "pct": _em_f(d.get("f3")),
        "amount": _em_f(d.get("f6")), "mcap": _em_f(d.get("f20")),
        "float_cap": _em_f(d.get("f21")), "industry": d.get("f100", "") or "",
    } for d in diff]


@router.get("/market/turnover-top")
def get_turnover_top() -> dict:
    """全市场成交额榜 TOP20（客观公开榜单，5 分钟缓存）。"""
    def build():
        return {
            "stocks": _em_turnover_top(20),
            "updated": datetime.now().strftime("%Y-%m-%d %H:%M"),
        }
    return _review_cached("turnover_top", build, valid=lambda v: bool(v.get("stocks")))


@router.post("/ai/review")
def ai_review(data: dict) -> dict:
    """AI 每日复盘：喂入当日大盘客观数据摘要，返回 AI 生成的复盘文本（非流式）。"""
    summary = data.get("summary", "")
    if not summary:
        return {"error": "No data summary provided"}
    try:
        # LLM key 在根项目 .env（agent/.env 中 MIMO 为注释），显式加载
        try:
            from dotenv import load_dotenv

            load_dotenv(_PROJECT_ROOT / ".env")
        except ImportError:
            pass

        from analysis.llm_analyzer import call_llm

        prompt = (
            f"以下是今天 A 股大盘的客观数据：\n{summary}\n\n"
            "请用中文做一段当天大盘复盘：整体涨跌、主要指数表现、盘面值得注意的点。"
            "只做客观陈述与多视角分析，不预测涨跌、不推荐任何标的、不构成投资建议。"
        )
        # agent/.env 的 LANGCHAIN_MODEL_NAME（openrouter 配置）会污染 call_llm 的模型选择，
        # 显式指定 MIMO 模型（与根项目 .env 一致）
        report = call_llm(prompt, model="mimo-v2.5-pro")
        return {"report": report}
    except Exception as e:
        detail = str(e)
        resp = getattr(e, "response", None)
        if resp is not None:
            try:
                detail += " | body=" + str(resp.text[:500])
            except Exception:
                pass
        _log.warning("ai_review failed: %s", detail)
        return {"error": detail}


# ---------------------------------------------------------------------------
# Market Momentum (市场动量)
# ---------------------------------------------------------------------------

# 行业板块指数代码（sz3992xx）
_SECTOR_CODES_FULL = [
    ("sz399231", "农林牧渔"), ("sz399232", "采矿"), ("sz399233", "制造"),
    ("sz399234", "水电燃气"), ("sz399235", "建筑"), ("sz399236", "批发零售"),
    ("sz399237", "交通运输"), ("sz399238", "餐饮住宿"), ("sz399239", "信息技术"),
    ("sz399240", "金融"), ("sz399241", "房地产"), ("sz399242", "商务服务"),
    ("sz399243", "科研服务"), ("sz399244", "公共管理"), ("sz399248", "文化体育"),
    ("sz399274", "汽车"), ("sz399275", "医药生物"), ("sz399276", "机械设备"),
    ("sz399277", "电子"), ("sz399278", "国防军工"), ("sz399279", "通信"),
    ("sz399280", "计算机"), ("sz399281", "传媒"), ("sz399282", "有色金属"),
    ("sz399283", "基础化工"), ("sz399284", "钢铁"), ("sz399285", "建筑材料"),
    ("sz399286", "食品饮料"), ("sz399287", "纺织服装"), ("sz399288", "公用事业"),
]
_SECTOR_CODES_SUBSET = _SECTOR_CODES_FULL[:15]  # 无后15个较新板块索引，更稳健

def _fetch_sector_momentum(sector_codes: list[tuple[str, str]]) -> list[dict]:
    """Fetch sector momentum from Tencent, returns [{name, momentum}]."""
    from data.tencent_quotes import fetch_raw
    codes = [c for c, _ in sector_codes]
    raw = fetch_raw(codes, min_fields=33)
    sectors = []
    for code, fields in raw.items():
        try:
            change_pct = float(fields[32])
        except (ValueError, IndexError):
            continue
        name = next((n for c, n in sector_codes if c == code), fields[1])
        sectors.append({"name": name, "momentum": round(change_pct, 1)})
    sectors.sort(key=lambda x: x["momentum"], reverse=True)
    return sectors


_MOMENTUM_CACHE: dict | None = None
_MOMENTUM_CACHE_TIME: float = 0
_MOMENTUM_CACHE_TTL = 60

@router.get("/market/momentum")
def get_market_momentum() -> dict:
    """市场动量 — 板块排名 + 均线/RSI 分布

    Returns:
        {sectors: [{name, momentum, rank}], ma_distribution: {above5, above10, above20, total},
         rsi_distribution: {oversold, neutral, overbought}}
    """
    global _MOMENTUM_CACHE, _MOMENTUM_CACHE_TIME
    now = time.time()
    if _MOMENTUM_CACHE is not None and now - _MOMENTUM_CACHE_TIME < _MOMENTUM_CACHE_TTL:
        return _MOMENTUM_CACHE

    db = _get_db()
    if db is None:
        return {"error": "数据库不可用"}
    try:
        from utils.config import get_date_col, fmt_date
        date_col, _ = get_date_col()
        cur = db.cursor()

        # 获取最新日期
        cur.execute(f"SELECT MAX({date_col}) FROM daily_kline")
        latest = cur.fetchone()[0]
        if not latest:
            return {"error": "无数据"}

        # ---- 板块动量（Tencent 行业指数） ----
        sectors = _fetch_sector_momentum(_SECTOR_CODES_FULL)
        top5 = [{"name": s["name"], "momentum": s["momentum"], "rank": i+1} for i, s in enumerate(sectors[:5])]
        bottom5 = [{"name": s["name"], "momentum": s["momentum"], "rank": len(sectors)-i} for i, s in enumerate(sectors[-5:])]

        # ---- MA 分布（最近收盘 vs N日前） ----
        ma_result = {"above5": 0, "above10": 0, "above20": 0, "total": 0}
        try:
            # 获取所有股票最新收盘价和前N日收盘价
            dates = [r[0] for r in cur.execute(
                f"SELECT DISTINCT {date_col} FROM daily_kline ORDER BY {date_col} DESC LIMIT 22"
            ).fetchall()]
            if len(dates) >= 2:
                today = dates[0]
                d5 = dates[4] if len(dates) > 4 else dates[-1]
                d10 = dates[9] if len(dates) > 9 else dates[-1]
                d20 = dates[20] if len(dates) > 20 else dates[-1]

                cur.execute(
                    f"SELECT a.close, b.close, c.close, d.close "
                    f"FROM daily_kline a "
                    f"LEFT JOIN daily_kline b ON a.code=b.code AND b.{date_col}=? "
                    f"LEFT JOIN daily_kline c ON a.code=c.code AND c.{date_col}=? "
                    f"LEFT JOIN daily_kline d ON a.code=d.code AND d.{date_col}=? "
                    f"WHERE a.{date_col}=?",
                    (d5, d10, d20, today),
                )
                rows = cur.fetchall()
                ma_result = {
                    "above5": sum(1 for r in rows if r[0] and r[1] and r[0] > r[1]),
                    "above10": sum(1 for r in rows if r[0] and r[2] and r[0] > r[2]),
                    "above20": sum(1 for r in rows if r[0] and r[3] and r[0] > r[3]),
                    "total": len(rows),
                }
        except Exception:
            _log.warning("get_market_momentum: MA distribution failed", exc_info=True)

        # ---- RSI 分布 ----
        rsi_result = {"oversold": 0, "normal": 0, "overbought": 0}
        try:
            # 简化：用 N日涨跌幅 代替 RSI 估算
            # 跌>10% = oversold, 涨>10% = overbought
            if len(dates) >= 14:
                d14 = dates[13] if len(dates) > 13 else dates[-1]
                cur.execute(
                    f"SELECT a.close, b.close FROM daily_kline a "
                    f"JOIN daily_kline b ON a.code=b.code AND b.{date_col}=? "
                    f"WHERE a.{date_col}=?",
                    (d14, today),
                )
                rows = cur.fetchall()
                oversold = normal = overbought = 0
                for r in rows:
                    if r[0] and r[1] and r[1] > 0:
                        pct = (r[0] / r[1] - 1) * 100
                        if pct <= -10:
                            oversold += 1
                        elif pct >= 10:
                            overbought += 1
                        else:
                            normal += 1
                rsi_result = {"oversold": oversold, "normal": normal, "overbought": overbought}
        except Exception:
            _log.warning("get_market_momentum: RSI distribution failed", exc_info=True)

        # ---- 涨跌停结构（今日/昨日对比） ----
        struct = {}
        try:
            for limit_dir in ["up", "down"]:
                limit_pct = 9.8 if limit_dir == "up" else -9.8
                op = ">=" if limit_dir == "up" else "<="
                cur.execute(
                    f"SELECT a.close, b.close FROM daily_kline a "
                    f"JOIN daily_kline b ON a.code=b.code AND b.{date_col}=? "
                    f"WHERE a.{date_col}=? AND b.close > 0 "
                    f"AND (a.close - b.close)/b.close*100 {op} ?",
                    (dates[1] if len(dates) > 1 else today, today, limit_pct),
                )
                limit_count = len(cur.fetchall())
                struct[f"limit_{limit_dir}"] = limit_count
        except Exception:
            _log.warning("get_market_momentum: structure calculation failed", exc_info=True)

        result = {
            "sectors": {"top": top5, "bottom": bottom5},
            "ma_distribution": ma_result,
            "rsi_distribution": rsi_result,
            "structure": struct,
        }
        _MOMENTUM_CACHE = result
        _MOMENTUM_CACHE_TIME = now
        return result
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Market Sentiment (市场情绪)
# ---------------------------------------------------------------------------

@router.get("/market/sentiment")
def get_market_sentiment() -> dict:
    """市场情绪 — 情绪周期 + 涨跌比 + 情绪评分

    Returns:
        {cycle: "up"|"down"|"unknown", cycle_updated: str,
         advance_decline_ratio: float, limit_ratio: float,
         sentiment_score: int (0-100), label: str}
    """
    db = _get_db()
    if db is None:
        return {"error": "数据库不可用"}
    try:
        from utils.config import get_date_col
        date_col, _ = get_date_col()
        cur = db.cursor()

        # 最新两日
        cur.execute(f"SELECT DISTINCT {date_col} FROM daily_kline ORDER BY {date_col} DESC LIMIT 2")
        dates = [r[0] for r in cur.fetchall()]
        if len(dates) < 2:
            return {"cycle": "unknown", "sentiment_score": 50, "label": "数据不足"}

        today, prev = dates[0], dates[1]
        cur.execute(
            f"SELECT a.close, b.close FROM daily_kline a "
            f"JOIN daily_kline b ON a.code=b.code AND b.{date_col}=? "
            f"WHERE a.{date_col}=?",
            (prev, today),
        )
        rows = cur.fetchall()
        total = len(rows)
        up = sum(1 for r in rows if r[0] and r[1] and r[0] > r[1])
        down = sum(1 for r in rows if r[0] and r[1] and r[0] < r[1])
        flat = total - up - down

        # 涨跌比
        ad_ratio = round(up / down, 2) if down > 0 else 99

        # 涨停/跌停
        limit_up = sum(1 for r in rows if r[0] and r[1] and r[1] > 0 and (r[0]-r[1])/r[1] >= 0.098)
        limit_down = sum(1 for r in rows if r[0] and r[1] and r[1] > 0 and (r[0]-r[1])/r[1] <= -0.098)
        limit_ratio = round(limit_up / limit_down, 2) if limit_down > 0 else 99

        # 情绪周期（从文件读取）
        cycle = "unknown"
        cycle_updated = ""
        try:
            state = _read_json(_PAPER_DIR / "market_sentiment_state.json")
            cycle = state.get("cycle", "unknown")
            cycle_updated = state.get("updated_at", "")
        except Exception:
            _log.warning("get_market_sentiment: failed to read sentiment state file")

        # 情绪评分 (0-100)
        score = 50
        # 涨跌比贡献 (0-40): ad_ratio >= 2 -> +20, ad_ratio >= 1 -> +10, ad_ratio <= 0.5 -> -20
        if total > 0:
            up_pct = up / total * 100
            score += min(20, max(-20, (up_pct - 50) * 1.5))
        # 涨跌比额外贡献
        score += 5 if ad_ratio >= 2 else (-5 if ad_ratio <= 0.5 else 0)
        # 涨停跌停比贡献
        score += 10 if limit_ratio >= 3 else (5 if limit_ratio >= 1.5 else (-5 if limit_ratio <= 0.5 else 0))
        # 情绪周期修正
        score += 10 if cycle == "up" else (-10 if cycle == "down" else 0)
        score = max(0, min(100, int(score)))

        # 标签
        if score >= 75:
            label = "乐观 😊"
        elif score >= 60:
            label = "偏暖 🙂"
        elif score >= 40:
            label = "中性 😐"
        elif score >= 25:
            label = "偏冷 🥶"
        else:
            label = "恐慌 😱"

        return {
            "cycle": cycle,
            "cycle_updated": cycle_updated,
            "date": str(today),
            "total": total,
            "up": up, "down": down, "flat": flat,
            "advance_decline_ratio": ad_ratio,
            "limit_up": limit_up,
            "limit_down": limit_down,
            "limit_ratio": limit_ratio,
            "sentiment_score": score,
            "label": label,
        }
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Prices (行情代理，解决浏览器CORS)
# ---------------------------------------------------------------------------

@router.get("/prices")
def get_prices(codes: str = "") -> dict:
    from data.tencent_quotes import add_prefix, fetch_detail

    if not codes:
        return {"prices": {}}
    code_list = [c.strip() for c in codes.split(",") if c.strip()]
    if not code_list:
        return {"prices": {}}

    results = {}
    for i in range(0, len(code_list), 50):
        batch = [add_prefix(c) for c in code_list[i:i+50]]
        try:
            quotes = fetch_detail(batch)
            for full_code, q in quotes.items():
                results[full_code] = {
                    "name": q["name"],
                    "price": q["price"],
                    "change_pct": q["change_pct"],
                    "prev_close": q["prev_close"],
                    "open": q["open"],
                    "high": q["high"],
                    "low": q["low"],
                    "volume": q["volume"],
                }
        except Exception:
            continue
    return {"prices": results}


# ---------------------------------------------------------------------------
# Update Data (数据更新)
# ---------------------------------------------------------------------------

@router.post("/update-data")
def update_data():
    """Trigger data update (TDX zip or Tencent fallback).

    Returns {ok, method, message}.
    """
    # Try TDX zip first
    tdx_script = _PROJECT_ROOT / "data" / "update_tdx_daily.py"
    if tdx_script.exists():
        try:
            result = subprocess.run(
                ["python", str(tdx_script)],
                capture_output=True, text=True, timeout=600,
                cwd=str(_PROJECT_ROOT),
            )
            stdout = result.stdout or ""
            if result.returncode == 0 and "处理完成" in stdout:
                return _ok(method="tdx_zip", message=stdout.strip().split("\n")[-1])
            # Fallback to Tencent
        except subprocess.TimeoutExpired as e:
            e.process.kill()
            e.process.wait()
            _log.warning("update_data: TDX zip timed out")
        except Exception:
            _log.warning("update_data: TDX zip failed", exc_info=True)

    # Fallback: Tencent via utils.update
    try:
        from data.update import step_tencent
        from utils.db import connect_db
        from utils.config import get_date_col
        conn = connect_db()
        date_col, is_int = get_date_col()
        total = step_tencent(conn, date_col, is_int)
        conn.close()
        return _ok(method="tencent", message=f"Tencent fallback completed: {total} rows")
    except Exception as e:
        _log.warning("Tencent fallback failed: %s", e)

    return _err("No update script found or all methods failed", method="none")


# ---------------------------------------------------------------------------
# Trade History (交易记录)
# ---------------------------------------------------------------------------

@router.post("/run-script")
def run_script(data: dict):
    """Run a trading script in background thread, return task id."""
    script = data.get("script", "")
    scripts = {
        "fibonacci": "strategies/fibonacci/daily_check.py",
        "trend": "strategies/trend/daily_check_trend.py",
        "ict": "strategies/ict/ict_scan_fast.py",
        "main_cost": "strategies/main_cost/screening.py",
        "sentiment_leader": "-m strategies.sentiment_leader",
        "sentiment": "-m strategies.sentiment_leader",
        "stops": "-m utils stops",
        "review": "analysis/reports/generate_review.py",
        "review_v5": "analysis/reports/generate_review.py",
    }
    if script not in scripts:
        raise HTTPException(status_code=400, detail=f"Unknown script: {script}")

    task_id = str(uuid.uuid4())[:8]
    cmd = scripts[script]
    output_file = _PAPER_DIR / f"script_output_{task_id}.txt"

    ts_start = datetime.now()

    # 安全处理参数
    if cmd.startswith("-m"):
        # cmd 形如 "-m strategies.sentiment_leader" / "-m utils stops"，
        # 必须按空格拆成 token；不拆的话 Windows 下 subprocess 会把
        # 整个 "strategies.sentiment_leader" 加引号后整体作为 -m 的模块名，
        # Python 收到的就是带前导空格的模块名 → ModuleNotFoundError。
        args = ["python"] + cmd.split()
    else:
        args = ["python", cmd]

    # 支持前端传递额外参数（如日期）
    extra_args = data.get("args", "")
    if extra_args:
        args.append(str(extra_args))

    # 验证脚本路径安全
    script_path = _PROJECT_ROOT / cmd if not cmd.startswith("-m") else None
    if script_path and not script_path.exists():
        output_file.write_text(f"[{datetime.now().strftime('%H:%M:%S')}] 错误: 脚本文件不存在\n", encoding="utf-8")
        return {"task_id": task_id}

    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUNBUFFERED"] = "1"
    # 确保子进程能找到项目根目录的模块
    existing_path = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = str(_PROJECT_ROOT) + (os.pathsep + existing_path if existing_path else "")

    # 初始内容：前端靠"执行中"判断任务是否活跃
    output_file.write_text(f"[{ts_start.strftime('%H:%M:%S')}] 执行中...\n", encoding="utf-8")

    def _run():
        try:
            safe_args = ["python", "-X", "utf8"] + args[1:]
            proc = subprocess.Popen(
                safe_args,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                cwd=str(_PROJECT_ROOT),
                env=env,
                bufsize=1,
                executable=None,
            )
            lines = []
            for line in iter(proc.stdout.readline, b''):
                text = line.decode("utf-8", errors="replace")
                lines.append(text)
                # 保持"执行中"前缀，让前端知道任务还在跑
                content = f"[{ts_start.strftime('%H:%M:%S')}] 执行中...\n" + "".join(lines)
                output_file.write_text(content, encoding="utf-8")
            proc.stdout.close()
            proc.wait(timeout=10)
            ts = datetime.now().strftime("%H:%M:%S")
            # 去除"执行中"前缀，写入最终结果
            content = "".join(lines) + f"\n[{ts}] 执行完成 (exit={proc.returncode})\n"
            output_file.write_text(content, encoding="utf-8")
        except FileNotFoundError as e:
            output_file.write_text(f"[{datetime.now().strftime('%H:%M:%S')}] 错误: 找不到可执行文件 - {str(e)[:200]}\n", encoding="utf-8")
        except Exception as e:
            try:
                existing = output_file.read_text(encoding="utf-8")
            except Exception:
                existing = ""
            output_file.write_text(existing + f"[{datetime.now().strftime('%H:%M:%S')}] 错误: {str(e)[:200]}\n", encoding="utf-8")

    threading.Thread(target=_run, daemon=True).start()
    return {"task_id": task_id}


@router.get("/run-script/{task_id}")
def get_script_output(task_id: str):
    """Get script execution output."""
    output_file = _PAPER_DIR / f"script_output_{task_id}.txt"
    if not output_file.exists():
        raise HTTPException(status_code=404, detail="Task not found")
    content = output_file.read_text(encoding="utf-8")
    is_running = "执行完成" not in content and "超时" not in content and "错误:" not in content
    return {"output": content, "status": "running" if is_running else "completed"}


@router.get("/logs")
def get_logs(subdir: str = "", name: str = "", tail: int = 200) -> dict:
    """返回 logs/<subdir>/<name>_YYYYMMDD.log 的内容（默认今天，找不到则取最新同名日志）。

    供前端「运行日志」面板读取情绪选股 / AI分析 的运行日志。
    参数: subdir=stock_selection|ai_analysis, name=sentiment_leader|auction_ai_analysis, tail=行数
    """
    if not subdir or not name:
        raise HTTPException(status_code=400, detail="subdir 和 name 必填")
    log_dir = _PROJECT_ROOT / "logs" / subdir
    if not log_dir.is_dir():
        return {"ok": False, "error": f"未找到日志目录: {subdir}", "lines": [], "path": ""}
    today = datetime.now().strftime("%Y%m%d")
    cand = log_dir / f"{name}_{today}.log"
    if not cand.exists():
        matches = sorted(log_dir.glob(f"{name}_*.log"), reverse=True)
        cand = matches[0] if matches else None
    if not cand or not cand.exists():
        return {"ok": False, "error": "暂无日志", "lines": [], "path": ""}
    try:
        lines = cand.read_text(encoding="utf-8", errors="replace").splitlines()
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"读取失败: {e}", "lines": [], "path": str(cand)}
    shown = lines[-tail:] if tail and tail > 0 else lines
    return {"ok": True, "path": str(cand), "lines": shown, "total": len(lines)}


@router.get("/trades")
def get_trades() -> dict:
    """Return trade history from paper trading state (newest first)."""
    state = _read_json(_PAPER_DIR / "paper_trading_state.json")
    history = sorted(state.get("history", []), key=lambda x: x.get("date", ""), reverse=True)
    return {"history": history}


@router.get("/trades/v5")
def get_trades_trend() -> dict:
    """Return V5 trade history (newest first)."""
    state = _read_json(_PAPER_DIR / "paper_trading_state_trend.json")
    history = sorted(state.get("history", []), key=lambda x: x.get("date", ""), reverse=True)
    return {"history": history}


@router.get("/watchlist-auction")
def get_watchlist_auction(codes: str = "") -> dict:
    """Return auction data + yesterday volume for watchlist stocks."""
    if not codes:
        return {"auction": {}}
    code_list = [c.strip().lower() for c in codes.split(",") if c.strip()]
    if not code_list:
        return {"auction": {}}

    db = _get_db()
    if db is None:
        return {"auction": {}}
    try:
        dates = [r[0] for r in db.execute(
            "SELECT DISTINCT date FROM auction ORDER BY date DESC LIMIT 1"
        ).fetchall()]
        if not dates:
            return {"auction": {}}

        today_date = dates[0]
        # prev 交易日从 daily_kline 取（auction 表可能缺采集日，用 dates[1] 会错位到 T-2）
        from utils.config import get_date_col, fmt_date
        _dcol, _dis_int = get_date_col()
        _prow = db.execute(
            f"SELECT MAX({_dcol}) FROM daily_kline WHERE {_dcol} < ?",
            (fmt_date(today_date),),
        ).fetchone()
        prev_date = None
        if _prow and _prow[0] is not None:
            _pv = str(_prow[0])
            prev_date = f"{_pv[:4]}-{_pv[4:6]}-{_pv[6:]}" if _dis_int else _pv

        # Auction table stores codes without sh/sz prefix (mostly),
        # but some dates have mixed formats (both bare and prefixed)
        bare_codes = [c[2:] if c.startswith(("sh", "sz")) else c for c in code_list]
        search_codes = list(dict.fromkeys(bare_codes + code_list))  # dedup
        auction_placeholders = ",".join("?" * len(search_codes))

        today_rows = db.execute(
            f"SELECT code, auction_vol, auction_amount, auction_price, prev_close FROM auction WHERE date=? AND code IN ({auction_placeholders})",
            [today_date] + search_codes,
        ).fetchall()
        today_map = {r[0]: {"today_vol": r[1], "auction_amount": r[2], "auction_price": r[3], "prev_close": r[4]} for r in today_rows}

        # 同花顺二级行业（stock_ths_industry 使用带前缀代码）
        def _to_prefixed_ths(c: str) -> str:
            if c.startswith(("sh", "sz", "bj")):
                return c
            if c.startswith("6"):
                return "sh" + c
            if c.startswith(("0", "3")):
                return "sz" + c
            return "bj" + c
        ind_search = list(dict.fromkeys([_to_prefixed_ths(c) for c in code_list] + code_list))
        ip_ph = ",".join("?" * len(ind_search))
        ind_by_prefixed: dict = {}
        ind_by_bare: dict = {}
        try:
            ind_rows = db.execute(
                f"SELECT code, industry_l2 FROM stock_ths_industry WHERE code IN ({ip_ph})",
                ind_search,
            ).fetchall()
            for r in ind_rows:
                if r[1]:
                    ind_by_prefixed[r[0]] = r[1]
                    bare = r[0][2:] if r[0].startswith(("sh", "sz", "bj")) else r[0]
                    ind_by_bare[bare] = r[1]
        except sqlite3.OperationalError:
            pass

        # 同花顺概念（concept_count 使用裸 6 位代码，ths_concepts 为 JSON 数组）
        def _parse_ths_concepts(ths: object) -> list:
            if not ths:
                return []
            if isinstance(ths, (list, tuple)):
                return [str(x) for x in ths if x]
            try:
                obj = json.loads(ths)
                return [str(x) for x in obj if x] if isinstance(obj, (list, tuple)) else []
            except Exception:
                return []
        concepts_by_bare: dict = {}
        try:
            cc_search = list(dict.fromkeys(bare_codes + code_list))
            cc_ph = ",".join("?" * len(cc_search))
            # 列名回退：旧库 ths_concepts，现库 concepts/core_concepts（硬编码会静默降级）
            cc_cols = {r[1] for r in db.execute("PRAGMA table_info(concept_count)").fetchall()}
            cc_col = next((c for c in ("ths_concepts", "concepts", "core_concepts") if c in cc_cols), None)
            cc_rows = db.execute(
                f"SELECT code, {cc_col} FROM concept_count WHERE code IN ({cc_ph})",
                cc_search,
            ).fetchall() if cc_col else []
            for r in cc_rows:
                if r[1]:
                    lst = _parse_ths_concepts(r[1])
                    if lst:
                        concepts_by_bare[r[0]] = lst
        except sqlite3.OperationalError:
            pass

        prev_map = {}
        if prev_date:
            prev_rows = db.execute(
                f"SELECT code, auction_vol FROM auction WHERE date=? AND code IN ({auction_placeholders})",
                [prev_date] + search_codes,
            ).fetchall()
            prev_map = {r[0]: r[1] for r in prev_rows}

        # Yesterday trading volume from daily_kline
        prev_vol_map = {}
        if prev_date:
            from utils.config import get_date_col
            date_col, is_int = get_date_col()
            prev_date_val = int(prev_date.replace("-", "")) if is_int else prev_date

            kline_placeholders = ",".join("?" * len(code_list))
            kline_rows = db.execute(
                f"SELECT code, volume FROM daily_kline WHERE {date_col}=? AND code IN ({kline_placeholders})",
                [prev_date_val] + code_list,
            ).fetchall()
            prev_vol_map = {r[0]: r[1] for r in kline_rows}

        # Build result - try bare code first, fall back to prefixed
        result = {}
        for i, code in enumerate(code_list):
            bare = bare_codes[i]
            pref = _to_prefixed_ths(code)
            t = today_map.get(bare) or today_map.get(code) or {}
            industry = (ind_by_prefixed.get(code) or ind_by_prefixed.get(pref)
                        or ind_by_bare.get(bare) or ind_by_bare.get(code) or "")
            concepts = concepts_by_bare.get(bare) or concepts_by_bare.get(code) or []

            # 打分（竞价超预期五步法：CL/T → 形态档 → 预期中枢 → R → 量价交叉；VR 仅透传展示）
            score = None
            try:
                auction_price = t.get("auction_price", 0)
                prev_close = t.get("prev_close", 0)
                auction_amount = t.get("auction_amount", 0) or 0
                auction_vol = t.get("today_vol", 0) or 0  # 竞价量(手)，量能比 R 新口径的分子
                if auction_price and prev_close and prev_date:
                    from utils.config import get_date_col
                    date_col_kl, is_int_kl = get_date_col()
                    prev_date_val = int(prev_date.replace("-", "")) if is_int_kl else prev_date
                    db_kl = _get_db()
                    if db_kl:
                        try:
                            # daily_kline 的 code 带 sh/sz/bj 前缀，必须用 pref 查（裸码查不到→verdict=null）
                            kl_row = db_kl.execute(
                                f"SELECT open, high, low, close, volume, amount FROM daily_kline WHERE code=? AND {date_col_kl}=?",
                                (pref, prev_date_val),
                            ).fetchone()
                            # 昨日之前的两个交易日收盘（连板判定）
                            older_rows = db_kl.execute(
                                f"SELECT close, volume FROM daily_kline WHERE code=? AND {date_col_kl}<? ORDER BY {date_col_kl} DESC LIMIT 2",
                                (pref, prev_date_val),
                            ).fetchall()
                            # 昨日之前 5 日成交量（VR 分母）
                            vols5 = [r5[0] for r5 in db_kl.execute(
                                f"SELECT volume FROM daily_kline WHERE code=? AND {date_col_kl}<? ORDER BY {date_col_kl} DESC LIMIT 5",
                                (pref, prev_date_val),
                            ).fetchall()]
                            if kl_row and older_rows:
                                o, h, l, c, v, amt = kl_row
                                c_prev = older_rows[0][0]
                                c_pp = older_rows[1][0] if len(older_rows) > 1 else None
                                if o and h and l and c and v and v > 0 and c_prev:
                                    gap_pct = (auction_price - prev_close) / prev_close * 100
                                    cl_pct = (c - l) / (h - l) * 100 if h > l else 100.0
                                    # 连板：昨日与前日收盘涨幅均达涨停线（S1 形态档用）
                                    bare_kl = code[2:] if code.startswith(("sh", "sz", "bj")) else code
                                    lim = 19.8 if bare_kl.startswith(("30", "68")) else 9.8
                                    pct_y = (c / c_prev - 1) * 100
                                    pct_d = (c_prev / c_pp - 1) * 100 if c_pp else None
                                    is_lb = pct_d is not None and pct_y >= lim and pct_d >= lim
                                    avg5 = sum(vols5) / len(vols5) if vols5 else 0
                                    vr = v / avg5 if avg5 else None
                                    # 昨日换手率 T = 昨日成交量 / 流通股本（股本由 fund_daily 换手率反推）
                                    shares = _float_shares_from_fund(db_kl, code)
                                    t_pct = v / shares * 100 if shares else None
                                    # 量能比 R（2026-11-19 改成交量口径）：竞价量(手)×100=股 ÷ 昨日全天量(股)×100
                                    # 纯股数比，剔除高开幅度对量能读数的放大（R额/R量 = 竞价价/昨收 = 1+gap%）
                                    r_pct = auction_vol * 100 / v * 100 if (auction_vol and v and v > 0) else None
                                    # 市值分档用 T-1 快照（防未来函数）；auction_amount 单位为万元，×1e4 转元
                                    mcap_yi = _mcap_yi_from_fund(db_kl, code, prev_date)
                                    # 位置 pos60：昨日收盘在近60日高低区间的位置（只用T-1及之前，防未来函数）
                                    pos60 = None
                                    # 区间取 T-1 及之前60日（与验证脚本 rows[1:61] 一致），分子=T-1收盘
                                    k60 = db_kl.execute(
                                        f"SELECT high, low, close FROM daily_kline WHERE code=? AND {date_col_kl}<=? "
                                        f"ORDER BY {date_col_kl} DESC LIMIT 61",
                                        (pref, prev_date_val),
                                    ).fetchall()
                                    if len(k60) >= 41:
                                        hist60 = k60[1:61]
                                        hi60 = max(x[0] for x in hist60 if x[0])
                                        lo60 = min(x[1] for x in hist60 if x[1])
                                        if hi60 > lo60 and k60[0][2]:
                                            pos60 = (k60[0][2] - lo60) / (hi60 - lo60) * 100
                                    score = auction_five_step_score(
                                        cl_pct=cl_pct,
                                        turnover_pct=t_pct,
                                        vol_ratio=vr,
                                        gap_pct=gap_pct,
                                        r_pct=r_pct,
                                        is_lianban=is_lb,
                                        yday_yin=c < o,
                                        mcap_yi=mcap_yi,
                                        pos60=pos60,
                                    )
                        finally:
                            db_kl.close()
            except Exception as _e:
                _log.debug("watchlist score failed for %s: %s", code, _e)

            result[code] = {
                "today_vol": t.get("today_vol", 0),
                "prev_vol": prev_map.get(bare) or prev_map.get(code) or 0,
                "auction_price": t.get("auction_price", 0),
                "prev_volume": prev_vol_map.get(code, 0),
                "prev_close": t.get("prev_close", 0),
                "industry": industry,
                "concepts": concepts,
                "score": score,
            }

        # Step6 联动校验：同板块（同花顺二级）同向 ≥2 只才升级为板块级信号（样本限于自选池）
        ind_groups: dict = {}
        for _c, _it in result.items():
            if _it.get("industry"):
                ind_groups.setdefault(_it["industry"], []).append(_c)
        for _ind, _cs in ind_groups.items():
            signs: dict = {}
            for _c in _cs:
                _g = (result[_c].get("score") or {}).get("gap")
                signs[_c] = 0 if _g is None else (1 if _g > 0 else -1)
            for _c in _cs:
                _s = result[_c].get("score")
                if not _s:
                    continue
                _same = 1 + sum(1 for _x in _cs if _x != _c and signs[_x] == signs[_c] and signs[_c] != 0)
                _s["sector_peers"] = _same
                _s["sector_signal"] = _same >= 2
                _s["sector_desc"] = (
                    f"{_ind} · 同向 {_same} 只 → 板块级信号" if _same >= 2
                    else f"{_ind} · 同向 {_same} 只 → 按个股噪音处理"
                )
        for _c, _it in result.items():
            _s = _it.get("score")
            if _s and "sector_signal" not in _s:
                _s["sector_signal"] = False
                _s["sector_peers"] = 1
                _s["sector_desc"] = "无行业归属 → 按个股噪音处理"

        return {"auction": result}
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Trade Journal (交易日志)
# ---------------------------------------------------------------------------

@router.get("/journal")
def get_journal(days: int = 30) -> dict:
    """Get trade journal entries."""
    try:
        from trading.trade_journal import TradeJournal
        tj = TradeJournal()
        trades = tj.get_recent_trades(days)
        stats = tj.stats(days)
        closed = tj.get_closed_trades()
        return {"trades": trades, "closed": closed, "stats": stats,
                "by_emotion": tj.stats_by_emotion(days)}
    except Exception as e:
        return {"trades": [], "closed": [], "stats": {}, "error": str(e)}


@router.get("/journal/report")
def journal_report(days: int = 90) -> dict:
    """交易日志复盘报告：板位对账/纪律检查/复查清单/模式卡/XIRR。"""
    try:
        from trading.trade_journal import TradeJournal
        tj = TradeJournal()
        return {
            "days": days,
            "by_emotion": tj.stats_by_emotion(days),
            "by_board": tj.stats_by_board(days),
            "discipline": tj.discipline(days),
            "pending_review": tj.pending_review(days),
            "patterns": tj.pattern_cards(days),
            "xirr": tj.xirr_closed(max(days, 180)),
        }
    except Exception as e:
        return {"error": str(e)}


@router.post("/journal/log")
def log_trade(data: dict) -> dict:
    """Log a new trade entry."""
    try:
        from trading.trade_journal import TradeJournal
        tj = TradeJournal()
        tj.log_trade(
            code=data.get("code", ""),
            name=data.get("name", ""),
            action=data.get("action", "buy"),
            price=data.get("price", 0),
            shares=data.get("shares", 0),
            reason=data.get("reason", ""),
            stop=data.get("stop"),
            target=data.get("target"),
        )
        return _ok()
    except Exception as e:
        return _err(str(e))


@router.post("/journal/close")
def close_trade(data: dict) -> dict:
    """Close a trade in journal."""
    try:
        from trading.trade_journal import TradeJournal
        tj = TradeJournal()
        tj.close_trade(
            code=data.get("code", ""),
            exit_price=data.get("exit_price", 0),
            exit_reason=data.get("exit_reason", ""),
        )
        return _ok()
    except Exception as e:
        return _err(str(e))


@router.get("/journal/weekly")
def weekly_report() -> dict:
    """Get weekly trade report."""
    try:
        from trading.trade_journal import TradeJournal
        tj = TradeJournal()
        report = tj.weekly_report()
        return {"report": report}
    except Exception as e:
        return {"report": "", "error": str(e)}


# ---------------------------------------------------------------------------
# AI Analysis (AI分析)
# ---------------------------------------------------------------------------

def _db_detail_map(prefixed_codes: list[str]) -> dict[str, dict[str, Any]]:
    """行情源不可用/缺数时，用 daily_kline 最新收盘补出 fetch_detail 同构字段。

    字段单位与 tencent_quotes.fetch_detail 保持一致（amount=万元, mcap=亿元,
    volume=手），这样上层拼装逻辑无需区分数据来源。
    """
    if not prefixed_codes:
        return {}
    db = _get_db()
    if db is None:
        return {}
    try:
        cur = db.cursor()
        cols = {r[1] for r in cur.execute("PRAGMA table_info(daily_kline)").fetchall()}
        dc = "trade_date" if "trade_date" in cols else "date"
        name_table = _stock_table(db)

        def _bare(c: str) -> str:
            return c[2:] if c[:2] in ("sh", "sz", "bj") else c

        # 估值字段（fund_daily 只有 6 位裸代码且可能滞后，取不到就为 0）
        bares = [_bare(c) for c in prefixed_codes]
        fund: dict[str, tuple] = {}
        try:
            ph = ",".join("?" * len(bares))
            for r in cur.execute(
                f"SELECT code, pe_ttm, pb, mcap_yi FROM fund_daily "
                f"WHERE code IN ({ph}) ORDER BY date DESC",
                bares,
            ).fetchall():
                fund.setdefault(r[0], r[1:])
        except Exception:
            pass

        out: dict[str, dict[str, Any]] = {}
        for pref, bare in zip(prefixed_codes, bares):
            rows = cur.execute(
                f"SELECT {dc}, open, high, low, close, volume, amount "
                f"FROM daily_kline WHERE code IN (?, ?) ORDER BY {dc} DESC LIMIT 2",
                (pref, bare),
            ).fetchall()
            if not rows:
                continue
            latest = rows[0]
            close = float(latest[4] or 0)
            prev_close = float(rows[1][4] or 0) if len(rows) > 1 and rows[1][0] != latest[0] else 0
            if prev_close <= 0:
                prev_close = close
            nrow = cur.execute(
                f"SELECT name FROM {name_table} WHERE code IN (?, ?) LIMIT 1", (pref, bare)
            ).fetchone()
            volume_share = float(latest[5] or 0)              # 库内单位: 股
            amount_yuan = float(latest[6] or 0) or volume_share * close  # amount 常为 NULL
            pe, pb, mcap_yuan = fund.get(bare, (0, 0, 0))
            out[pref] = {
                "name": nrow[0] if nrow else "",
                "price": close,
                "open": float(latest[1] or 0),
                "high": float(latest[2] or 0),
                "low": float(latest[3] or 0),
                "prev_close": prev_close,
                "change_pct": (close / prev_close - 1) * 100 if prev_close else 0,
                "volume": volume_share / 100,
                "amount": amount_yuan / 1e4,
                "pe_ttm": float(pe or 0),
                "pb": float(pb or 0),
                "mcap": float(mcap_yuan or 0) / 1e8,
                "float_mcap": 0,
            }
        return out
    finally:
        db.close()


@router.post("/ai/analyze")
def ai_analyze(data: dict) -> dict:
    """Analyze stocks using LLM."""
    codes = data.get("codes", [])
    if not codes:
        return {"error": "No codes provided"}

    try:
        from analysis.llm_analyzer import analyze_stocks

        # Gather stock data
        stocks = []
        db = _get_db()
        if db:
            try:
                cur = db.cursor()
                for code in codes:
                    cur.execute(f"SELECT name FROM {_stock_table()} WHERE code=?", (code,))
                    row = cur.fetchone()
                    name = row[0] if row else code
                    stocks.append({"code": code, "name": name})
            finally:
                db.close()

        report = analyze_stocks(stocks)
        return {"report": report}
    except Exception as e:
        return {"error": str(e)}


def _resolve_input_codes(raw_items: list[str]) -> tuple[list[tuple[str, str]], list[str]]:
    """把用户输入（代码或股票名）解析成6位代码，返回 ([(code, 原始输入)...], unresolved)。

    中文名称若不解析，会拼进腾讯 URL 导致 ascii 编码失败（行情源整体无返回）。
    """
    pairs: list[tuple[str, str]] = []
    unresolved: list[str] = []
    db = None
    for item in raw_items:
        s = str(item).strip()
        if not s:
            continue
        code = None
        if s.isdigit() and len(s) == 6:
            code = s
        elif s[:2] in ("sh", "sz", "bj") and s[2:].isdigit():
            code = s[2:]
        else:
            # 可能是股票名称 → 查库
            if db is None:
                db = _get_db()
            if db is not None:
                try:
                    cur = db.cursor()
                    table = _stock_table(db)
                    cur.execute(f"SELECT code FROM {table} WHERE name=? LIMIT 1", (s,))
                    row = cur.fetchone()
                    if row is None:
                        cur.execute(f"SELECT code FROM {table} WHERE name LIKE ? LIMIT 1", (f"{s}%",))
                        row = cur.fetchone()
                    if row is None:
                        # 包含匹配（如输入「茅台」→「贵州茅台」），仅在唯一命中时采纳
                        cur.execute(f"SELECT code FROM {table} WHERE name LIKE ?", (f"%{s}%",))
                        rows = cur.fetchall()
                        if len(rows) == 1:
                            row = rows[0]
                    if row:
                        code = str(row[0])
                except Exception:
                    code = None
        if code is None:
            unresolved.append(s)
            continue
        pairs.append((code, s))
    if db is not None:
        db.close()
    # 去重保序
    seen = set()
    pairs = [p for p in pairs if not (p[0] in seen or seen.add(p[0]))]
    return pairs, unresolved


@router.post("/ai/reasons")
def ai_reasons(data: dict) -> dict:
    """实时价格 + 买/不买双向理由分析。

    入参: {"codes": ["sh600519", "300717", "sz000725", "贵州茅台"]}
    返回: {"stocks":[{"code","name","price","change_pct",
                      "buy_reasons":[...],"no_buy_reasons":[...]}]}
    """
    codes = data.get("codes", [])
    if not codes:
        return {"error": "No codes provided"}

    try:
        from data.tencent_quotes import fetch_detail, add_prefix
        from analysis.llm_analyzer import analyze_stock_reasons

        pairs, unresolved = _resolve_input_codes(codes)
        if not pairs:
            return {"error": f"无法识别的代码或股票名称: {'、'.join(unresolved)}"}

        # 带前缀的代码 → 展示用代码（输入是代码则原样回传，输入是名称则回传解析出的代码）
        def _is_code_input(t: str) -> bool:
            body = t[2:] if t[:2] in ("sh", "sz", "bj") else t
            return body.isdigit() and len(body) == 6

        code_by_prefixed = {
            add_prefix(code): (raw if _is_code_input(raw) else code) for code, raw in pairs
        }
        prefixed = list(code_by_prefixed.keys())

        detail_map = fetch_detail(prefixed)  # key 为带前缀代码
        # 行情源缺数（非交易时段/网络异常）→ 用数据库最新收盘兜底
        missing = [p for p in prefixed if p not in detail_map]
        if missing:
            detail_map.update(_db_detail_map(missing))
        if not detail_map:
            return {"error": "行情源未返回数据（可能非交易时段或网络异常）"}

        stocks = []
        for pref, q in detail_map.items():
            stocks.append(
                {
                    "code": pref,
                    "name": q.get("name", ""),
                    "price": q.get("price", 0),
                    "change_pct": q.get("change_pct", 0),
                    "open": q.get("open", 0),
                    "high": q.get("high", 0),
                    "low": q.get("low", 0),
                    "prev_close": q.get("prev_close", 0),
                    # fetch_detail 返回的 amount 单位为万元、mcap/float_mcap 单位为亿，
                    # 这里统一换算成「元」再交给 LLM formatter（其展示逻辑按元设计）。
                    "amount": (q.get("amount") or 0) * 1e4,
                    "volume": q.get("volume", 0),
                    "pe_ttm": q.get("pe_ttm", 0),
                    "pb": q.get("pb", 0),
                    "mcap": (q.get("mcap") or 0) * 1e8,
                    "float_mcap": (q.get("float_mcap") or 0) * 1e8,
                }
            )

        result = analyze_stock_reasons(stocks)
        # 回传时把代码换回用户输入的原值，并补上实时价格便于前端展示
        for s in result.get("stocks", []):
            q = detail_map.get(s.get("code"))
            if q:
                s["price"] = q.get("price", 0)
                s["change_pct"] = q.get("change_pct", 0)
                s["name"] = s.get("name") or q.get("name", "")
            s["code"] = code_by_prefixed.get(s.get("code"), s.get("code"))
        return result
    except Exception as e:
        return {"error": str(e)}


# ---------------------------------------------------------------------------
# Backtest Evaluation (回测评估)
# ---------------------------------------------------------------------------

@router.post("/backtest/eval")
def backtest_eval(data: dict) -> dict:
    """Evaluate stock picks by computing forward returns."""
    picks = data.get("picks", [])
    eval_days = data.get("eval_days", 5)
    if not picks:
        return {"error": "No picks provided"}

    try:
        from analysis.backtest_eval import evaluate_picks
        report = evaluate_picks(picks, eval_days)
        return {"report": report}
    except Exception as e:
        return {"error": str(e)}


# ---------------------------------------------------------------------------
# News Search (新闻查询)
# ---------------------------------------------------------------------------

@router.get("/news")
def search_news(q: str = "", stock_code: str = "") -> dict:
    """Search news by keyword or stock code."""
    try:
        from analysis.external.news_search import get_stock_news

        if stock_code:
            db = _get_db()
            name = ""
            if db:
                try:
                    cur = db.cursor()
                    cur.execute(f"SELECT name FROM {_stock_table()} WHERE code=?", (stock_code,))
                    row = cur.fetchone()
                    name = row[0] if row else ""
                finally:
                    db.close()
            items = get_stock_news(stock_code, name)
            return {"items": items}

        # General search — use iwencai
        from analysis.external.iwencai import search as iwencai_search
        results = iwencai_search(q, channel="news", size=10)
        return {"items": results}
    except Exception as e:
        return {"items": [], "error": str(e)}


# ---------------------------------------------------------------------------
# Sector Momentum (板块动量)
# ---------------------------------------------------------------------------

@router.get("/sectors/momentum")
def sector_momentum() -> dict:
    """Get sector momentum via Tencent industry index quotes (no DB dependency)."""
    try:
        sectors = _fetch_sector_momentum(_SECTOR_CODES_SUBSET)
        return {"sectors": sectors}
    except Exception:
        return {"sectors": []}


@router.get("/sectors/stocks")
def sector_stocks(industry: str = "") -> dict:
    """Get stocks in a specific sector."""
    if not industry:
        return {"stocks": []}
    try:
        from data.sector_utils import get_industry_map
        industry_map = get_industry_map()
        stocks = [{"code": c, "industry": ind} for c, ind in industry_map.items() if ind == industry]
        return {"stocks": stocks[:50]}
    except Exception as e:
        return {"stocks": [], "error": str(e)}


# ---------------------------------------------------------------------------
# Scheduled Runs Proxy (定时任务代理)
# ---------------------------------------------------------------------------

@router.get("/scheduled-runs")
def list_scheduled_runs() -> dict:
    """List scheduled research runs (proxy to main API)."""
    try:
        url = f"{_BASE_URL}/scheduled-runs"
        req = urllib.request.Request(url)
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read())
    except Exception:
        return {"jobs": []}


@router.post("/scheduled-runs")
def create_scheduled_run(data: dict) -> dict:
    """Create a scheduled research run (proxy to main API)."""
    try:
        url = f"{_BASE_URL}/scheduled-runs"
        body = json.dumps(data).encode()
        req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read())
    except Exception as e:
        return {"error": str(e)}


@router.delete("/scheduled-runs/{job_id}")
def delete_scheduled_run(job_id: str) -> dict:
    """Delete a scheduled run (proxy to main API)."""
    try:
        url = f"{_BASE_URL}/scheduled-runs/{job_id}"
        req = urllib.request.Request(url, method="DELETE")
        with urllib.request.urlopen(req, timeout=10) as resp:
            return _ok()
    except Exception as e:
        return _err(str(e))


# ---------------------------------------------------------------------------
# Review Report (复盘报告)
# ---------------------------------------------------------------------------

@router.get("/review-report")
def get_review_report(date: str = "") -> dict:
    """Return the generated review report markdown content.

    When no report exists for the requested date (e.g. weekends /
    non-trading days), falls back to the most recent existing review
    report on or before that date so the page is never blank.
    """
    report_date = date if date else datetime.now().strftime("%Y-%m-%d")
    safe_name = Path(report_date).name
    for report_dir in (_PROJECT_ROOT / "reports" / "output", _PROJECT_ROOT / "reports"):
        if not report_dir.exists():
            continue
        for pattern in (f"{safe_name}.md", f"review_{safe_name}.md", f"{safe_name}_review.md"):
            report_file = report_dir / pattern
            if report_file.exists() and report_file.parent == report_dir:
                return {"content": report_file.read_text(encoding="utf-8"), "date": report_date}
    # fallback: most recent review file on/before requested date
    best_file = None
    best_date = None
    for report_dir in (_PROJECT_ROOT / "reports" / "output", _PROJECT_ROOT / "reports"):
        if not report_dir.exists():
            continue
        for f in report_dir.glob("review_*.md"):
            name = f.name
            if not name.startswith("review_") or not name.endswith(".md"):
                continue
            fd = name[len("review_"):-len(".md")]
            if len(fd) == 10 and fd <= report_date and (best_date is None or fd > best_date):
                best_date, best_file = fd, f
    if best_file is not None:
        return {"content": best_file.read_text(encoding="utf-8"), "date": best_date, "fallback": True}
    return {"content": "", "date": report_date}


# ---------------------------------------------------------------------------
# Review AI (复盘 AI 多源分析：豆包 + DeepSeek + 综合)
# ---------------------------------------------------------------------------

def _norm_compact(s: str) -> str:
    """Normalize a date string to 8-digit compact form (YYYYMMDD)."""
    return "".join(ch for ch in (s or "")) if False else "".join(ch for ch in (s or "") if ch.isdigit())[:8]


def _norm_dashed(s: str) -> str:
    """Normalize a date string to YYYY-MM-DD form."""
    c = _norm_compact(s)
    return f"{c[:4]}-{c[4:6]}-{c[6:8]}" if len(c) == 8 else (s or "")


def _build_review_summary(date_str: str):
    """Build a structured yesterday-market summary text from the local DB.

    Returns (summary_text, normalized_compact_date). Relies on daily_kline
    (compact trade_date) for indices / breadth / limit-up-down / turnover and
    fund_daily (dashed date) for per-stock main-net-flow when available.
    """
    dc = _norm_compact(date_str)
    db = _get_db()
    if not db:
        return "（本地行情数据库不可用）", dc
    try:
        cur = db.cursor()
        # 确认日期存在（daily_kline 用紧凑格式，兼容带杠传入）
        row = cur.execute("SELECT 1 FROM daily_kline WHERE trade_date=? LIMIT 1", (dc,)).fetchone()
        if not row:
            dd = _norm_dashed(date_str)
            row = cur.execute("SELECT 1 FROM daily_kline WHERE trade_date=? LIMIT 1", (dd,)).fetchone()
            if row:
                dc = dd
        prev = cur.execute("SELECT MAX(trade_date) FROM daily_kline WHERE trade_date < ?", (dc,)).fetchone()
        prev_dc = prev[0] if prev and prev[0] else None

        lines = [f"## 交易日：{_norm_dashed(dc)}"]

        # 1) 主要指数
        idx_codes = [("sh000001", "上证指数"), ("sz399001", "深证成指"),
                     ("sz399006", "创业板指"), ("sh000688", "科创50")]
        idx_lines = ["### 主要指数"]
        for code, name in idx_codes:
            r = cur.execute("SELECT close FROM daily_kline WHERE code=? AND trade_date=? LIMIT 1", (code, dc)).fetchone()
            if not r:
                continue
            close = r[0]
            chg = ""
            if prev_dc:
                p = cur.execute("SELECT close FROM daily_kline WHERE code=? AND trade_date=? LIMIT 1", (code, prev_dc)).fetchone()
                if p and p[0]:
                    chg = f"（{(close / p[0] - 1) * 100:+.2f}%）"
            idx_lines.append(f"- {name}：{close}{chg}")
        lines.append("\n".join(idx_lines))

        # 2) 市场宽度 + 涨停/跌停（与上一交易日 self-join）
        if prev_dc:
            b = cur.execute(
                """
                SELECT
                  SUM(CASE WHEN t.close > p.close THEN 1 ELSE 0 END) up,
                  SUM(CASE WHEN t.close < p.close THEN 1 ELSE 0 END) down,
                  SUM(CASE WHEN t.close = p.close THEN 1 ELSE 0 END) flat,
                  SUM(CASE WHEN t.close >= p.close * 1.095 THEN 1 ELSE 0 END) lu,
                  SUM(CASE WHEN t.close <= p.close * 0.905 THEN 1 ELSE 0 END) ld
                FROM daily_kline t
                JOIN daily_kline p ON t.code = p.code AND t.market = p.market
                WHERE t.trade_date = ? AND p.trade_date = ?
                  AND t.code NOT IN ('sh000001','sz399001','sz399006','sh000688')
                """,
                (dc, prev_dc),
            ).fetchone()
            if b:
                up, down, flat, lu, ld = b
                tot = (up or 0) + (down or 0) + (flat or 0)
                lines.append(
                    "### 市场宽度\n"
                    f"- 上涨 {up or 0} 家 / 下跌 {down or 0} 家 / 平盘 {flat or 0} 家（共 {tot} 只）\n"
                    f"- 涨停约 {lu or 0} 只 / 跌停约 {ld or 0} 只"
                )

        # 3) 成交额 TOP10（daily_kline.amount 在本库多为 NULL，仅在可用时输出）
        name_map = {c: n for c, n in cur.execute("SELECT code, name FROM stock_names").fetchall()}
        amount_rows = cur.execute(
            "SELECT COUNT(*) FROM daily_kline WHERE trade_date=? AND amount IS NOT NULL AND amount > 0 "
            "AND code NOT IN ('sh000001','sz399001','sz399006','sh000688')",
            (dc,),
        ).fetchone()[0]
        if amount_rows:
            top = cur.execute(
                "SELECT code, amount, close FROM daily_kline "
                "WHERE trade_date=? AND amount IS NOT NULL AND amount > 0 "
                "AND code NOT IN ('sh000001','sz399001','sz399006','sh000688') "
                "ORDER BY amount DESC LIMIT 10",
                (dc,),
            ).fetchall()
            tl = ["### 成交额 TOP10"]
            for i, (code, amt, close) in enumerate(top, 1):
                nm = name_map.get(code, code)
                amt_yi = (amt or 0) / 1e8
                tl.append(f"{i}. {nm}({code})：成交额 {amt_yi:.1f}亿，收盘 {close}")
            lines.append("\n".join(tl))
        else:
            lines.append("### 成交额\n- （该日 daily_kline 未提供成交额字段，未列出成交额榜）")

        # 4) 主力净流入 TOP10（fund_daily 为带杠日期，且数据可能稀疏）
        dd = _norm_dashed(dc)
        frows = cur.execute(
            "SELECT code, main_net_flow FROM fund_daily WHERE date=? ORDER BY main_net_flow DESC LIMIT 10",
            (dd,),
        ).fetchall()
        if frows:
            fl = ["### 主力净流入 TOP10（个股）"]
            for i, (code, net) in enumerate(frows, 1):
                nm = name_map.get(code, code)
                net_yi = (net or 0) / 1e8
                fl.append(f"{i}. {nm}({code})：主力净流入 {net_yi:+.2f}亿")
            lines.append("\n".join(fl))
        else:
            lines.append("### 主力资金\n- （该日 fund_daily 无数据，未提供个股主力净流入）")
    except Exception as e:
        _log.warning("review summary failed: %s", e)
        lines = [f"（本地数据汇总失败：{e}）"]
    finally:
        db.close()
    return "\n\n".join(lines), dc


# 复盘分析框架 = 提示词合集《六、综合实战版》原文 + 《七、通用增强要求》原文，严格照搬，不自行发挥
_REVIEW_FRAMEWORK = """请对昨日 A 股市场做一份综合行情分析，兼顾指数、情绪、热点、资金、风险和应对思路，要求结构化输出，逻辑清晰，避免空话。

请按以下结构展开：

一、指数与市场结构
- 上证指数、深证成指、创业板指等主要指数表现
- 市场整体是普涨普跌还是结构分化
- 指数强弱与个股赚钱效应是否一致

二、情绪周期
- 当前市场情绪属于修复、分歧、高潮、退潮还是混沌阶段
- 高标股、连板股、核心题材股反馈如何
- 当前短线生态是改善还是恶化

三、热点与主线
- 当前最强的 3 个方向是什么
- 每个方向的催化逻辑、市场认可度、持续性如何
- 是否已经形成主线，还是快速轮动

四、资金风格
- 资金更偏权重、防御、红利、科技成长还是小盘题材
- 资金风格是否稳定
- 市场是增量推动还是存量博弈

五、风险评估
- 当前市场最大的风险点是什么
- 哪些板块或风格最容易出现回撤
- 哪些信号会破坏当前行情结构

六、应对思路
- 当前更适合进攻、控制仓位、等待确认还是偏防守
- 短线和波段投资者分别应关注什么
- 后续最重要的观察变量是什么

七、总结
- 用"市场状态、主线方向、风险提示、后续观察点"做简要总结

要求：
- 每个结论尽量给出依据
- 区分事实、判断、推演
- 不做绝对化预测
- 输出风格偏专业复盘和交易研判

补充要求：
- 不要只复述指数涨跌，要解释市场结构
- 不要只罗列热点名称，要说明热点逻辑与持续性
- 不要只说情绪好或差，要给出判断依据
- 明确区分：事实、判断、推演
- 如果出现数据不确定或无法确认，请直接说明
- 输出尽量偏交易复盘，而不是新闻摘要
- 如果数据不确定，请明确说明；不要自行编造。"""


# 明日预演框架 = 提示词合集《二、盘前版：盘前研判》原文 + 《七、通用增强要求》原文，严格照搬，不自行发挥
_PREVIEW_FRAMEWORK = """请对今日 A 股市场做一份盘前分析，目标是判断今天大盘可能的运行节奏、热点方向和风险点。

请按以下框架输出：

1. 外围与宏观影响
- 隔夜海外市场表现对 A 股可能有哪些影响
- 宏观政策、消息面、行业新闻中，哪些最可能影响今日开盘情绪
- 富时 A50 期货夜盘、纳斯达克中国金龙指数、费城半导体指数 SOX
- 每项给出涨跌幅，并用一句话说明对今日 A 股开盘意味着什么（偏多 / 偏空 / 中性）
- 美股：道指、纳指、标普，以及特斯拉、英伟达、苹果等重点个股，涨跌幅超过 ±2% 的请标注
- 商品与汇率：原油、黄金、铜、美元指数、离岸人民币、美债收益率，并注明各自对应 A 股哪条线
- 美联储表态、地缘政治、海外政策（关税 / 出口管制）、海外大公司事件
- 每条注明重要程度（高 / 中 / 低）和发布时间
- 外围明显利空、但 A50 期货没跟跌 → 请单独指出，这可能是 A 股走独立行情的信号
- 列出本期外围中"看似重要但对 A 股基本无效"的项，并说明原因

2. 大盘预期
- 今日大盘更可能高开、低开还是震荡开盘
- 市场整体偏进攻、偏防守还是偏观望
- 影响今日市场节奏的关键变量是什么

3. 重点方向
- 今日最值得关注的 3 个方向或板块
- 每个方向的逻辑是什么
- 哪些方向只是消息刺激，哪些方向可能具备持续性
- 最有预期差的方向是什么，并说明逻辑

4. 情绪与短线接力
- 今日短线情绪更可能修复、延续、分歧还是退潮
- 昨日连板股、高标股、强势板块是否有参考意义
- 今日短线博弈要重点防什么

5. 风险提示
- 哪些方向可能高开低走
- 哪些板块已经透支预期
- 哪些信号出现后要转为谨慎

6. 盘前结论
- 用简洁语言概括今日市场可能的主基调
- 说明今天更适合观察什么，而不是盲目追什么

要求：
- 明确区分"已知事实"和"盘前推演"
- 不做绝对化预测
- 尽量写出条件判断，而不是单向结论

补充要求：
- 不要只复述指数涨跌，要解释市场结构
- 不要只罗列热点名称，要说明热点逻辑与持续性
- 不要只说情绪好或差，要给出判断依据
- 明确区分：事实、判断、推演
- 如果出现数据不确定或无法确认，请直接说明
- 输出尽量偏交易复盘，而不是新闻摘要
- 如果数据不确定，请明确说明；不要自行编造。"""


def _prev_bizday(dashed: str) -> str:
    """dashed 日期的前一交易日（仅跳过周末，不判断节假日）。"""
    from datetime import date as _d, timedelta as _td

    d = _d(int(dashed[:4]), int(dashed[5:7]), int(dashed[8:10]))
    d -= _td(days=1)
    while d.weekday() >= 5:  # 5=周六 6=周日
        d -= _td(days=1)
    return d.strftime("%Y-%m-%d")


@router.get("/review/preview-prompt")
def review_preview_prompt(date: str = "") -> dict:
    """返回发给豆包/DeepSeek 的今日预演 prompt（盘前研判当日）。

    date = 研判对象日（盘前触发传当天）；基础数据日 = 其前一交易日。
    用户要求：只发「提示词合集」第二节（盘前版）+ 第七节（通用增强要求）的**原文**，
    不附加本地数据（本地数据仅由后端 /review/preview-analysis 在综合阶段用于交叉验证）。
    """
    if not date:
        date = datetime.now().strftime("%Y-%m-%d")
    dd = _norm_dashed(date)
    pd_ = _prev_bizday(dd)
    # 框架原文以「今日」指代研判对象、「昨日」指代前一交易日，需锚定具体日期避免歧义
    prompt = (
        f"（本次盘前研判对象为 {dd}，即 {pd_}（前一交易日）之后的交易日；"
        f"下文「今日」均指 {dd}，「昨日」均指 {pd_}。）\n\n{_PREVIEW_FRAMEWORK}"
    )
    return {"prompt": prompt, "date": dd, "prev_bizday": pd_}


@router.get("/review/report")
def review_report(date: str = "", kind: str = "preview") -> dict:
    """读取已导出的 AI 复盘/预演 md 文件内容（reports/output/ai_review/{date}_{kind}.md）。

    kind: "preview"(今日预演) | "review"(昨日复盘)。文件不存在返回 exists=False。
    前端以此为当日结果的权威来源：有文件直接回显，避免每次重跑分析。
    """
    if kind not in ("preview", "review"):
        kind = "preview"
    dd = _norm_dashed(date) if date else datetime.now().strftime("%Y-%m-%d")
    path = _PROJECT_ROOT / "reports" / "output" / "ai_review" / f"{dd}_{kind}.md"
    if not path.exists():
        return {"exists": False, "date": dd, "kind": kind}
    try:
        content = path.read_text(encoding="utf-8")
        mtime = datetime.fromtimestamp(path.stat().st_mtime).strftime("%Y-%m-%d %H:%M")
    except OSError:
        return {"exists": False, "date": dd, "kind": kind}
    return {"exists": True, "date": dd, "kind": kind, "content": content, "mtime": mtime}


@router.get("/review/ai-prompt")
def review_ai_prompt(date: str = "") -> dict:
    """返回发给豆包/DeepSeek 的昨日复盘 prompt。

    用户要求：只发「提示词合集」第六节（综合实战版）+ 第七节（通用增强要求）的**原文**，
    不附加本地数据摘要（本地数据仅由后端 /review/ai-analysis 在综合阶段用于交叉验证）。
    因此这里不再调用 _build_review_summary（该查询约 9s），接口可即时返回。
    """
    if not date:
        date = datetime.now().strftime("%Y-%m-%d")
    dd = _norm_dashed(date)
    # 框架原文以「昨日」指代复盘对象；按钮已改为盘后分析当天，需一行日期锚定避免差一天
    prompt = f"（本次复盘交易日为 {dd}，下文「昨日」均指 {dd}。）\n\n{_REVIEW_FRAMEWORK}"
    return {"prompt": prompt, "date": dd, "summary": ""}


def _extract_conclusion(report: str) -> str:
    """从 MiMo 综合结果中提取浓缩结论（「【最终结论】」标记之后到文末），无则返回空串。"""
    if not report:
        return ""
    marker = "【最终结论】"
    idx = report.rfind(marker)
    if idx < 0:
        return ""
    seg = report[idx + len(marker):].strip().lstrip("：:。 ")
    return seg[:2000]


def _save_ai_report(
    kind: str, date: str, report: str, sources: list[tuple[str, str]] | None = None
) -> str:
    """把 AI 复盘/预演导出为 md：含豆包/DeepSeek 各来源原始回答 + 项目 LLM 综合结论。

    kind: "review"(复盘) | "preview"(预演)
    sources: [(label, answer), ...] 各路 LLM 原始回答；report: MiMo 综合结论。
    返回文件路径；写入失败返回空串。原子写入（tmp+replace）。
    """
    if not report:
        return ""
    out = _PROJECT_ROOT / "reports" / "output" / "ai_review"
    try:
        out.mkdir(parents=True, exist_ok=True)
        path = out / f"{date}_{kind}.md"
        now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        title = "AI 多源复盘" if kind == "review" else "AI 今日预演"
        lines = [f"# {title}（{date}）", "", f"> 生成于 {now}", ""]
        if sources:
            lines += ["## 各来源原始回答", ""]
            for label, ans in sources:
                lines += [f"### {label}", "", ans.strip(), ""]
        lines += ["---", "", f"## {title}综合结论（项目 LLM）", "", report.strip(), ""]
        tmp = path.with_suffix(".tmp")
        tmp.write_text("\n".join(lines), encoding="utf-8")
        tmp.replace(path)
        return str(path)
    except Exception as exc:  # noqa: BLE001
        _log.warning("保存 AI%s(%s) 失败：%s", kind, date, str(exc)[:200])
        return ""


@router.post("/review/ai-analysis")
def review_ai_analysis(data: dict) -> dict:
    """复盘多源 AI 分析：综合豆包+DeepSeek 的回答，结合本地数据交叉验证输出最终复盘。

    Body: { "date": "YYYY-MM-DD", "web_answers": [{target,label,answer}...] }
    项目 LLM 只综合 web_answers，不自己独立分析；无回答时返回 error 提示先获取/粘贴。
    """
    # 与本项目其他 LLM 调用保持一致：函数内局部导入，并显式加载根项目 .env。
    # （agent/.env 里的 LANGCHAIN_MODEL_NAME 等 openrouter 配置会污染 call_llm 的模型/密钥选择）
    try:
        from dotenv import load_dotenv

        load_dotenv(_PROJECT_ROOT / ".env")
    except ImportError:
        pass

    from analysis.llm_analyzer import call_llm

    date_str = data.get("date", "") or datetime.now().strftime("%Y-%m-%d")
    dd = _norm_dashed(date_str)

    web_answers = data.get("web_answers") or []
    blocks = []
    labels: list[str] = []
    src_pairs: list[tuple[str, str]] = []
    for w in web_answers:
        if not isinstance(w, dict):
            continue
        label = (w.get("label") or w.get("target") or "AI")
        ans = (w.get("answer") or "").strip()
        if ans:
            blocks.append(f"### {label} 的回答\n{ans[:3000]}")
            labels.append(label)
            src_pairs.append((label, ans[:3000]))

    if not blocks:
        # 项目 LLM 只综合豆包/DeepSeek 的回答，不自己独立分析本地数据
        return {
            "report": "",
            "error": "没有可综合的回答：请先一键发送或手动粘贴豆包/DeepSeek 的回答，再做多源综合复盘",
            "date": dd,
            "synthesized": False,
        }

    summary, _dc = _build_review_summary(dd)

    if blocks:
        # 来源数量按实际传入动态生成：若某路（如豆包）失败只剩一路，
        # 写死「豆包与 DeepSeek 两个模型」会让 LLM 凭空编造未提供的那一方的观点。
        src_desc = "、".join(labels)
        synth_sys = (
            f"你是 A 股复盘多源分析师。任务：综合 {src_desc} 对昨日 A 股的复盘分析，"
            "结合下方本地客观数据交叉验证，输出最终复盘。\n"
            "要求：\n"
            f"1. 观点对比：提炼各家核心判断（实际来源共 {len(labels)} 个：{src_desc}），指出方向一致处与分歧点\n"
            "2. 数据验证：哪些观点与本地数据（指数涨跌/市场宽度/涨停跌停/成交额/主力资金）吻合，哪些缺乏支持\n"
            "3. 按【指数与市场结构 / 情绪周期 / 热点与主线 / 资金风格 / 风险评估 / 应对思路 / 总结】七段输出最终复盘\n"
            "4. 结论明确，拒绝和稀泥；区分事实、判断、推演；禁止编造数字。\n"
            f"5. 严格限制：只依据下方实际给出的 {len(labels)} 个来源作答；"
            "若只有一个来源，就如实说明「仅单一来源，缺少交叉验证」，"
            "**严禁虚构任何未提供来源的名称或观点**。\n"
            f"6. 最后单独以一行「【最终结论】」开头，按上面各段（指数与市场结构/情绪周期/热点与主线/资金风格/风险评估/应对思路/总结）**逐维度写出详细结论**，"
            "每个维度 2~4 句（明确的判断 + 核心理由 + 关键数据支撑），并对比 {src_desc} 各来源在该维度上观点的一致处与分歧点、给出你的裁决依据；"
            "用「1. 2. 3. …」分条列出。复盘时间充裕，结论要求完整详实、可独立成文，**不要**压缩成一句话或省略论证。"
        )
        synth_prompt = (
            f"### 本地客观数据（{dd}）\n{summary[:5000]}\n\n"
            + "\n\n".join(blocks)
            + "\n\n请按上述要求输出多源综合最终复盘。"
        )
        try:
            synthesis = call_llm(synth_prompt, model="mimo-v2.5-pro", system_prompt=synth_sys)
        except Exception as exc:  # noqa: BLE001
            _log.warning("review synthesis failed: %s", str(exc)[:200])
            synthesis = f"（LLM 综合失败：{str(exc)[:200]}）"
        _save_ai_report("review", dd, synthesis, src_pairs or None)
        return {"report": synthesis, "conclusion": _extract_conclusion(synthesis), "date": dd, "sources": len(blocks), "synthesized": True}


@router.post("/review/preview-analysis")
def review_preview_analysis(data: dict) -> dict:
    """今日预演多源 AI 分析：综合豆包+DeepSeek 的回答，结合前一交易日本地收盘数据输出当日预演。

    Body: { "date": "YYYY-MM-DD", "web_answers": [{target,label,answer}...] }
    date = 研判对象日（盘前触发传当天）；web_answers 非空时做多源综合；
    为空时退化为仅本地数据的 AI 预演。
    """
    try:
        from dotenv import load_dotenv

        load_dotenv(_PROJECT_ROOT / ".env")
    except ImportError:
        pass

    from analysis.llm_analyzer import call_llm

    date_str = data.get("date", "") or datetime.now().strftime("%Y-%m-%d")
    target = _norm_dashed(date_str)  # 研判对象日（今日）
    base = _prev_bizday(target)  # 基础数据日（前一交易日）
    summary, dc = _build_review_summary(base)
    logs: list[str] = []
    logs.append(f"本地数据摘要就绪（base={dc} · summary={len(summary)} 字符）")

    web_answers = data.get("web_answers") or []
    blocks = []
    labels: list[str] = []
    src_pairs: list[tuple[str, str]] = []
    for w in web_answers:
        if not isinstance(w, dict):
            continue
        label = (w.get("label") or w.get("target") or "AI")
        ans = (w.get("answer") or "").strip()
        if ans:
            blocks.append(f"### {label} 的回答\n{ans[:3000]}")
            labels.append(label)
            src_pairs.append((label, ans[:3000]))
    logs.append(f"收到 {len(blocks)} 路外部回答：{('、'.join(labels) or '无')}")

    if blocks:
        # 来源数量按实际传入动态生成，严禁让 LLM 虚构未提供的来源观点
        src_desc = "、".join(labels)
        synth_sys = (
            f"你是 A 股盘前研判多源分析师。任务：综合 {src_desc} 对 {target}（今日）的盘前研判，"
            f"结合 {dc}（前一交易日）本地收盘数据交叉验证，输出对 {target} 的最终预演。\n"
            "要求：\n"
            f"1. 观点对比：提炼各家核心判断（实际来源共 {len(labels)} 个：{src_desc}），指出方向一致处与分歧点\n"
            "2. 数据验证：哪些观点与前一交易日本地数据（指数涨跌/市场宽度/涨停跌停/成交额/主力资金）吻合，哪些缺乏支持\n"
             "3. 按【外围与宏观影响 / 大盘预期 / 重点方向 / 情绪与短线接力 / 风险提示 / 盘前结论】六段输出最终预演\n"
            "4. 结论明确，拒绝和稀泥；区分事实、判断、推演；禁止编造数字。\n"
            f"5. 严格限制：只依据下方实际给出的 {len(labels)} 个来源作答；"
            "若只有一个来源，就如实说明「仅单一来源，缺少交叉验证」，"
            "**严禁虚构任何未提供来源的名称或观点**。\n"
            "6. 最后单独以一行「【最终结论】」开头，把上面各段（外围与宏观影响/大盘预期/重点方向/情绪与短线接力/风险提示/盘前结论）的结论**每个维度各提炼一条**，"
            "用「1. 2. 3. …」分条列出——每条覆盖一个维度，给出明确的判断和核心理由，保留各维度自己的结论（忽略完整分析的长篇论证与数据罗列）。"
        )
        synth_prompt = (
            f"### 前一交易日本地客观数据（{dc}）\n{summary[:5000]}\n\n"
            + "\n\n".join(blocks)
            + "\n\n请按上述要求输出多源综合最终预演。"
        )
        try:
            synthesis = call_llm(synth_prompt, model="mimo-v2.5-pro", system_prompt=synth_sys, timeout=180, log=logs.append)
        except Exception as exc:  # noqa: BLE001
            _log.warning("preview synthesis failed: %s", str(exc)[:200])
            synthesis = f"（LLM 综合失败：{str(exc)[:200]}）"
            logs.append(f"综合调用异常：{str(exc)[:200]}")
        _save_ai_report("preview", target, synthesis, src_pairs or None)
        logs.append(f"综合完成（{len(synthesis)} 字），md 已落盘 reports/output/ai_review/{target}_preview.md")
        return {"report": synthesis, "conclusion": _extract_conclusion(synthesis), "date": target, "base_date": dc, "sources": len(blocks), "synthesized": True, "logs": logs}

    # 退化：仅本地数据 AI 预演
    logs.append("无外部回答，退化为仅本地数据 AI 预演")
    base_sys = "你是 A 股盘前研判分析师，基于前一交易日收盘客观数据预判当日，结论明确、区分事实与推演、禁止编造数字。"
    base_prompt = (
        f"以下是 {dc}（前一交易日）A股本地收盘数据，请预判 {target}（今日），"
        f"按【外围与宏观影响/大盘预期/重点方向/情绪与短线接力/风险提示/盘前结论】六段输出预演：\n\n{summary[:5000]}"
    )
    try:
        report = call_llm(base_prompt, model="mimo-v2.5-pro", system_prompt=base_sys, timeout=180, log=logs.append)
    except Exception as exc:  # noqa: BLE001
        _log.warning("preview base analysis failed: %s", str(exc)[:200])
        report = f"（AI 预演生成失败：{str(exc)[:200]}）"
        logs.append(f"AI 预演调用异常：{str(exc)[:200]}")
    _save_ai_report("preview", target, report)
    return {"report": report, "conclusion": _extract_conclusion(report), "date": target, "base_date": dc, "sources": 0, "synthesized": False, "logs": logs}


def _read_vibe_review(date_str: str) -> dict:
    """读取 ~/.duanxian-agents/reviews/{date}.json 当日复盘结论。"""
    review = Path.home() / ".duanxian-agents" / "reviews" / f"{_norm_dashed(date_str)}.json"
    try:
        return json.loads(review.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, UnicodeDecodeError):
        return {}


def _build_verify_context(target: str):
    """组装盘后验证上下文：早晨预演（今日盘前 AI 预演）+ 今日收盘实况。

    返回 (prompt 上下文文本, 结构 dict)。早晨预演来源：
    ① reports/output/ai_review/{target}_preview.md（盘前 AI 预演六段）
    ② 退化：vibe 复盘结论中的明日关注点+验证条件（自体面交代数据缺失）
    """
    preview_path = _PROJECT_ROOT / "reports" / "output" / "ai_review" / f"{target}_preview.md"
    preview_text = ""
    try:
        if preview_path.exists() and preview_path.stat().st_size > 0:
            preview_text = preview_path.read_text(encoding="utf-8")
    except OSError:
        pass

    summary, _dc = _build_review_summary(target)

    if preview_text:
        blocks = [f"## 今日（{target}）早晨预演（盘前 AI 预演）\n{preview_text[:6000]}"]
        ctx = {
            "date": _norm_dashed(target),
            "prev_date": _norm_dashed(_prev_bizday(target)),
            "phase": "",
            "directions": [],
            "verification_items": [],
            "oneliner": "",
            "source": "preview",
        }
    else:
        # 退化：无今日预演，回退读昨日 vibe 复盘结论（明日关注点）
        prev = _prev_bizday(target)
        review = _read_vibe_review(prev)
        focus = review.get("focus") or {}
        directions = focus.get("focus_directions") or []
        vitems = focus.get("verification_items") or []
        phase = focus.get("emotion_phase", "")
        oneliner = focus.get("market_oneliner", "")
        blocks = [f"## 昨日（{_norm_dashed(prev)}）复盘结论（无今日预演，退化来源）"]
        blocks.append(f"- 情绪档位：{phase or '未知'}\n- 一句话判断：{oneliner or '（无）'}")
        if directions:
            d_lines = ["### 明日关注方向（昨日给出）"]
            for i, d in enumerate(directions, 1):
                d_lines.append(f"{i}. {d.get('direction','')}：{d.get('logic','')}（风险：{d.get('risk','')}）")
            blocks.append("\n".join(d_lines))
        else:
            blocks.append("- 昨日未给明日方向")
        if vitems:
            v_lines = ["### 明日验证条件（昨日给出，待今日核验）"]
            for i, v in enumerate(vitems, 1):
                v_lines.append(f"{i}. {v.get('metric','')} 预期「{v.get('direction','')}」——{v.get('reason','')}")
            blocks.append("\n".join(v_lines))
        else:
            blocks.append("- 昨日未给验证条件")
        ctx = {
            "date": _norm_dashed(target),
            "prev_date": _norm_dashed(prev),
            "phase": phase,
            "directions": directions,
            "verification_items": vitems,
            "oneliner": oneliner,
            "source": "vibe_fallback",
        }

    blocks.append(f"\n## 今日（{_norm_dashed(target)}）收盘实况\n{summary}")
    return "\n\n".join(blocks), ctx


_VERIFY_FRAMEWORK = """你是一名 A 股盘后验证分析师。任务：用【今日收盘实况】逐条核验【今日早晨预演（盘前 AI 预演）】给出的六段预判，输出一份"早晨预判兑现了吗"的核验报告。

要求：
1. 逐条判定：从早晨预演中提炼各维度核心判断（大盘方向、重点方向、情绪节奏、风险点等），结合今日收盘数据逐一评分。
2. 判定口径：每个维度判「兑现 / 部分兑现 / 未兑现 / 数据不足」，并给出数据依据。
3. 数据说话：引用今日具体的指数涨跌、涨停跌停、连板、封板/炸板率、成交额、资金流读数来支撑判定。数据缺失或不足以判定的，如实说明，禁止编造。
4. 输出结构：
   - 一、结论总览：早晨预演总体兑现情况（兑现 / 部分兑现 / 证伪 / 无法判断），一句话总结
   - 二、逐维度核验：按预演六段分别核验（含评分与依据）
   - 三、含金量评估：对早晨预演质量做一个复盘式点评
   - 四、修正意见：若判断有误，明日应如何修正，明日关注什么
5. 结论明确，拒绝和稀泥；区分事实、判断、推演；禁止编造数字。"""


@router.get("/review/verify-prompt")
def review_verify_prompt(date: str = "") -> dict:
    """返回发给豆包/DeepSeek 的盘后验证 prompt（早晨预演 vs 今日收盘核验）。

    date = 待验证的交易日本身（盘后触发传当天）。早晨预演取
    reports/output/ai_review/{date}_preview.md（盘前 AI 预演完整 md）；
    若无预演文件则回退 vibe 复盘结论。
今日收盘实况由 verify-analysis 综合阶段用于交叉验证，故 prompt 只发预判骨架，
    不在接口内拼接重量级本地数据（保持即时返回）。
    """
    if not date:
        date = datetime.now().strftime("%Y-%m-%d")
    dd = _norm_dashed(date)
    preview_path = _PROJECT_ROOT / "reports" / "output" / "ai_review" / f"{dd}_preview.md"
    preview_text = ""
    try:
        if preview_path.exists() and preview_path.stat().st_size > 0:
            preview_text = preview_path.read_text(encoding="utf-8")
    except OSError:
        pass

    lines = [f"（本次盘后验证对象：{dd}，下文「今日」均指 {dd}。）", _VERIFY_FRAMEWORK]
    if preview_text:
        lines.append(f"\n## 今日（{dd}）早晨预演（盘前 AI 预演）\n{preview_text[:5000]}")
    else:
        prev = _prev_bizday(dd)
        review = _read_vibe_review(prev)
        focus = review.get("focus") or {}
        directions = focus.get("focus_directions") or []
        vitems = focus.get("verification_items") or []
        lines.append(
            f"\n## 昨日（{prev}）给出的预判（无今日预演时的退化来源）\n"
            f"- 情绪档位：{focus.get('emotion_phase','未知')}"
        )
        if directions:
            lines.append("\n### 明日方向")
            for i, d in enumerate(directions, 1):
                lines.append(f"{i}. {d.get('direction','')}：{d.get('logic','')}")
        if vitems:
            lines.append("\n### 明日验证条件（今日待核验）")
            for i, v in enumerate(vitems, 1):
                lines.append(f"{i}. {v.get('metric','')} 预期「{v.get('direction','')}」——{v.get('reason','')}")
    return {"prompt": "\n\n".join(lines), "date": dd, "prev_date": dd, "summary": ""}


def _save_verify_narrative(report: str, ctx: dict) -> None:
    """把 MiMo 盘后验证结论写进 vibe reflection（prediction_date=昨日）。

    reflection 由 vibe 次日回评自动生成 keyed by prediction_date；这里合并写入一个
    llm_narrative 字段，与结构化 per-item 核验并存，随次日复盘展示。文件不存在则创建。
    """
    import uuid as _uuid

    pred = ctx.get("prev_date") or ""
    eval_date = ctx.get("date") or ""
    if not pred or not report:
        return
    refl_dir = Path.home() / ".duanxian-agents" / "reflections"
    path = refl_dir / f"{pred}.json"
    env: dict = {}
    try:
        if path.is_file():
            env = json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001 坏文件则重建
        env = {}
    env["llm_narrative"] = {
        "eval_date": eval_date,
        "prev_date": pred,
        "report": report,
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "phase": ctx.get("phase", ""),
        "directions": ctx.get("directions", []),
        "verification_items": ctx.get("verification_items", []),
        "oneliner": ctx.get("oneliner", ""),
    }
    try:
        refl_dir.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.{_uuid.uuid4().hex[:8]}.tmp")
        tmp.write_text(json.dumps(env, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(path)
    except Exception as exc:  # noqa: BLE001
        _log.warning("保存验证 narrative 失败(%s)：%s", pred, str(exc)[:200])


@router.post("/review/verify-analysis")
def review_verify_analysis(data: dict) -> dict:
    """盘后验证多源 AI 分析：综合豆包+DeepSeek 的回答，结合今日收盘数据输出核验结论。

    Body: { "date": "YYYY-MM-DD", "web_answers": [{target,label,answer}...] }
    web_answers 非空做多源综合；为空退化为仅本地数据的验证。
    结论落盘到 vibe reflection（~/.duanxian-agents/reflections/{prev_date}.json）的 llm_narrative 字段，
    与结构化 per-item 核验并存，随次日复盘自动展示。
    """
    try:
        from dotenv import load_dotenv

        load_dotenv(_PROJECT_ROOT / ".env")
    except ImportError:
        pass

    from analysis.llm_analyzer import call_llm

    date_str = data.get("date", "") or datetime.now().strftime("%Y-%m-%d")
    target = _norm_dashed(date_str)
    context, ctx = _build_verify_context(target)

    web_answers = data.get("web_answers") or []
    blocks = []
    labels: list[str] = []
    for w in web_answers:
        if not isinstance(w, dict):
            continue
        label = (w.get("label") or w.get("target") or "AI")
        ans = (w.get("answer") or "").strip()
        if ans:
            blocks.append(f"### {label} 的回答\n{ans[:3000]}")
            labels.append(label)

    if blocks:
        src_desc = "、".join(labels)
        synth_sys = (
            f"你是 A 股盘后验证多源分析师。任务：综合 {src_desc} 对今日核验的判断，"
            "结合下方本地收盘数据交叉验证，输出最终核验报告。\n"
            "要求：\n"
            f"1. 观点对比：提炼各家核验结论（实际来源共 {len(labels)} 个：{src_desc}），指出一致处与分歧点\n"
            "2. 数据验证：哪些核验与本地数据（指数/宽度/涨停跌停/成交额/资金流）吻合，哪些缺乏支持\n"
            "3. 按【方向核验 / 条件核验 / 含金量评估 / 修正意见 / 总结】五段输出最终核验报告\n"
            "4. 结论明确，拒绝和稀泥；区分事实、判断、推演；禁止编造数字。\n"
            f"5. 严格限制：只依据下方实际给出的 {len(labels)} 个来源作答；"
            "若只有一个来源，就如实说明「仅单一来源，缺少交叉验证」，"
            "**严禁虚构任何未提供来源的名称或观点**。"
        )
        synth_prompt = f"### 本次待核验预判与今日收盘实况\n{context[:6000]}\n\n" + "\n\n".join(blocks) + "\n\n请按上述要求输出多源综合最终核验报告。"
        try:
            synthesis = call_llm(synth_prompt, model="mimo-v2.5-pro", system_prompt=synth_sys)
        except Exception as exc:  # noqa: BLE001
            _log.warning("verify synthesis failed: %s", str(exc)[:200])
            synthesis = f"（LLM 综合失败：{str(exc)[:200]}）"
        _save_verify_narrative(synthesis, ctx)
        return {"report": synthesis, "date": target, "sources": len(blocks), "synthesized": True, **ctx}

    # 退化：仅本地数据盘后验证
    try:
        report = call_llm(
            f"{_VERIFY_FRAMEWORK}\n\n以下为待核验上下文与今日收盘实况：\n\n{context[:7000]}",
            model="mimo-v2.5-pro",
            system_prompt="你是 A 股盘后验证分析师，基于本地客观数据逐条核验昨日预判，结论明确、区分事实与推演、禁止编造数字。",
        )
    except Exception as exc:  # noqa: BLE001
        _log.warning("verify base analysis failed: %s", str(exc)[:200])
        report = f"（盘后验证生成失败：{str(exc)[:200]}）"
    _save_verify_narrative(report, ctx)
    return {"report": report, "date": target, "sources": 0, "synthesized": False, **ctx}


# ---------------------------------------------------------------------------
# Auction Board (集合竞价看板)
# ---------------------------------------------------------------------------

def _import_auction_excel(db, date_str: str) -> int:
    """Import auction data from Excel file in project root.

    Looks for 竞价数据_YYYY-MM-DD.xlsx, imports into auction table.
    Returns number of rows imported, or 0 if no file / import failed.
    """
    xlsx = _PROJECT_ROOT / f'竞价数据_{date_str}.xlsx'
    if not xlsx.exists():
        return 0
    try:
        import pandas as pd
        df = pd.read_excel(str(xlsx))
        cur = db.cursor()
        imported = 0
        for _, row in df.iterrows():
            code = str(row.get('代码', '')).strip()
            if not code:
                continue
            name = str(row.get('名称', ''))
            vol = int(row.get('竞价量(手)', 0))  # 单位=手（与DB一致）
            amount = float(row.get('竞价额(万元)', 0))  # 单位=万元（与DB一致）
            open_px = float(row.get('开盘价', 0))
            prev_close = float(row.get('昨收', 0))
            collect_time = str(row.get('采集时间', ''))
            # Excel没有竞价价列，用开盘价近似
            price = open_px
            cur.execute(
                "INSERT OR REPLACE INTO auction (date, code, name, auction_vol, auction_amount, auction_price, open_price, collect_time, prev_close) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (date_str, code, name, vol, amount, price, open_px, collect_time, prev_close)
            )
            imported += 1
        db.commit()
        _log.info("imported %d auction rows from %s", imported, xlsx.name)
        return imported
    except Exception as ex:
        _log.warning("auction Excel import failed: %s", ex)
        return 0


@router.post("/auction/import-date")
def import_auction_date(date: str = ""):
    """从项目根的 竞价数据_YYYY-MM-DD.xlsx 手动导入指定日期的竞价数据到数据库。

    用于 xlsx 已生成但未入库（如当日盘前补导历史数据）的情况。
    """
    if not date:
        return _err("缺少 date 参数（YYYY-MM-DD）")
    xlsx = _PROJECT_ROOT / f"竞价数据_{date}.xlsx"
    if not xlsx.exists():
        return _err(f"未找到 {xlsx.name}")
    db = _get_db(writable=True)
    if db is None:
        return _err("no database")
    try:
        cur = db.cursor()
        existing = cur.execute("SELECT COUNT(*) FROM auction WHERE date=?", (date,)).fetchone()[0]
        imported = _import_auction_excel(db, date)
        if imported == 0:
            return _err(f"导入失败（{xlsx.name} 读取出错）")
        return _ok(count=imported, date=date, existed=existing)
    finally:
        db.close()


def _check_auction_time() -> tuple[bool, dict | None]:
    """Check if auction collection is allowed.

    Returns (blocked, response). If blocked, response contains the payload to return.
    After 09:30, checks DB first; if empty, tries importing from Excel file.
    """
    now = datetime.now()
    after_cutoff = now.hour > 9 or (now.hour == 9 and now.minute >= 30)
    if not after_cutoff:
        return False, None

    db = _get_db(writable=True)
    if db is None:
        return True, _err("no database")
    try:
        today_str = date.today().isoformat()
        cur = db.cursor()
        existing = cur.execute("SELECT COUNT(*) FROM auction WHERE date=?", (today_str,)).fetchone()[0]
        if existing > 0:
            return True, _ok(count=existing, status="exists")
        # DB没数据，尝试从Excel导入
        imported = _import_auction_excel(db, today_str)
        if imported > 0:
            return True, _ok(count=imported, status="imported")
        return True, _err("今日尚无竞价数据（09:30后无法采集）", status="no_data")
    finally:
        db.close()


@router.post("/auction/collect")
def collect_auction_data():
    """Collect auction data from Tencent for all stocks and store in DB.

    Only collects during auction period (09:15~09:30). After 09:30, returns
    existing data if available. Before 09:15, rejects because auction hasn't started.
    """
    now = datetime.now()
    minute_of_day = now.hour * 60 + now.minute
    if minute_of_day < 9 * 60 + 15:
        return _err(f"竞价尚未开始（当前{now.strftime('%H:%M')}，09:15后才能采集）", status="too_early")

    from data.trading_calendar import is_trading_day
    if not is_trading_day(now):
        return _err("当前为非交易日（周末/节假日），不采集竞价数据", status="not_trading_day")

    blocked, resp = _check_auction_time()
    if blocked:
        return resp

    db = _get_db(writable=True)
    if db is None:
        return _err("no database")
    today_str = date.today().isoformat()
    try:
        from data.tencent_quotes import fetch_raw, _parse_basic, add_prefix
        row = _latest_trade_date(db)
        if not row:
            return _err("no kline data")
        latest_date = row

        cur = db.cursor()
        cur.execute(f"SELECT code FROM {_stock_table()} WHERE code LIKE 'sh%' OR code LIKE 'sz%' OR code LIKE 'bj%'")
        all_codes = [row[0] for row in cur.fetchall()]
        prefixed = [add_prefix(c) for c in all_codes]

        # 预加载昨日收盘（用于 prev_close 兜底：竞价时段腾讯 fields[4] 可能为空）
        cols = {r[1] for r in db.execute("PRAGMA table_info(daily_kline)").fetchall()}
        dc = "trade_date" if "trade_date" in cols else "date"
        prev_close_map: dict[str, float] = {}
        try:
            for r in db.execute(f"SELECT code, close FROM daily_kline WHERE {dc}=?", (latest_date,)).fetchall():
                prev_close_map[r[0]] = float(r[1])
        except Exception:
            pass

        raw = fetch_raw(prefixed)
        collected = 0
        for raw_code, fields in raw.items():
            if len(fields) < 48:
                continue
            basic = _parse_basic(fields)
            code = raw_code
            vol = int(basic["volume"])
            if vol <= 0:
                continue
            # 腾讯 fields[37]=amount 单位是"万元"；统一存"万元"
            amount = round(basic["amount"], 2)
            # 竞价期间 price(fields[3]) 经常为 0，用 open(fields[5]) 作为竞价价兜底
            price = basic["price"] if basic["price"] > 0 else basic["open"]
            open_px = basic["open"]
            name = fields[1]
            prev_close = float(fields[4]) if fields[4] else 0
            # 竞价时 prev_close(fields[4]) 也常为 0，从 daily_kline 兜底取
            if prev_close <= 0 and code in prev_close_map:
                prev_close = prev_close_map[code]
            # bare_code 对应 prev_close_map 里带前缀的 code
            if prev_close <= 0:
                bare_tmp = code[2:] if code.startswith(("sh", "sz", "bj")) else code
                for _pfx in ("sh", "sz", "bj"):
                    if (_pfx + bare_tmp) in prev_close_map:
                        prev_close = prev_close_map[_pfx + bare_tmp]
                        break
            try:
                bare_code = code[2:] if code.startswith(("sh", "sz", "bj")) else code
                cur.execute(
                    "INSERT OR REPLACE INTO auction (date, code, name, auction_vol, auction_amount, auction_price, open_price, collect_time, prev_close) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (today_str, bare_code, name, vol, amount, price, open_px, datetime.now().strftime("%H:%M:%S"), prev_close)
                )
                collected += 1
            except Exception:
                _log.warning("auction insert failed for %s", code, exc_info=True)
        db.commit()
        # 只读端点用 immutable 连接（不读 WAL），写入后必须 checkpoint 才可见
        try:
            db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        except Exception:
            _log.warning("auction wal_checkpoint failed", exc_info=True)
        # 导出 Excel
        try:
            import pandas as pd
            rows = cur.execute(
                "SELECT date, code, name, auction_vol, auction_amount, auction_price, open_price, collect_time, prev_close FROM auction WHERE date=? ORDER BY auction_vol DESC",
                (today_str,)
            ).fetchall()
            if rows:
                df = pd.DataFrame(rows, columns=['日期', '代码', '名称', '竞价量(手)', '竞价额(万元)', '竞价价', '开盘价', '采集时间', '昨收'])
                df = df.drop(columns=['竞价价'])
                out = _PROJECT_ROOT / f'竞价数据_{today_str}.xlsx'
                df.to_excel(str(out), index=False, sheet_name='竞价数据')
                _log.info("auction Excel exported: %s", out.name)
        except Exception as ex:
            _log.warning("auction Excel export failed: %s", ex)
        return _ok(count=collected, status="collected")
    except Exception as e:
        _log.warning("auction collect failed", exc_info=True)
        return _err(str(e))
    finally:
        db.close()


@router.get("/auction/dates")
def get_auction_dates():
    """Return list of dates with auction data."""
    db = _get_db()
    if db is None:
        return {"dates": []}
    try:
        cur = db.cursor()
        cur.execute("SELECT date, COUNT(*), COALESCE(SUM(auction_vol), 0) FROM auction GROUP BY date ORDER BY date DESC")
        dates = [{"date": r[0], "count": r[1], "total_vol": r[2]} for r in cur.fetchall()]
        return {"dates": dates}
    except Exception as e:
        _log.warning("auction dates failed", exc_info=True)
        return {"dates": []}
    finally:
        db.close()


@router.post("/auction/snapshot")
def register_auction_snapshot_task():
    """Register Windows scheduled task for auction snapshot collection (9:15/9:18/9:20/9:26)."""
    import subprocess
    try:
        snapshot_script = str(_PROJECT_ROOT / "data" / "snapshot_collector.py")
        import sys as _sys
        python_exe = _sys.executable
        ps_cmd = (
            f'$taskName = "AuctionSnapshot"; '
            f'$action = New-ScheduledTaskAction -Execute "{python_exe}" '
            f'-Argument "`\"{snapshot_script}`\" collect" '
            f'-WorkingDirectory "{_PROJECT_ROOT}"; '
            f'$t1 = New-ScheduledTaskTrigger -Daily -At "09:15"; '
            f'$t2 = New-ScheduledTaskTrigger -Daily -At "09:20"; '
            f'$t3 = New-ScheduledTaskTrigger -Daily -At "09:23"; '
            f'$t4 = New-ScheduledTaskTrigger -Daily -At "09:25"; '
            f'Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue; '
            f'Register-ScheduledTask -TaskName $taskName -Action $action '
            f'-Trigger $t1,$t2,$t3,$t4 -Description "AuctionSnapshot(9:15/9:20/9:23/9:26)" -RunLevel Limited'
        )
        result = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps_cmd],
            capture_output=True, text=True, timeout=30
        )
        if result.returncode == 0:
            return _ok(status="registered", message="竞价快照定时任务已注册 (9:14/9:17/9:19/9:26)")
        else:
            return _err(f"注册失败: {result.stderr or result.stdout}")
    except Exception as e:
        _log.warning("register auction snapshot task failed", exc_info=True)
        return _err(str(e))


@router.get("/auction/latest")
def get_auction_latest(date: str = "", limit: int = 100):
    """Return auction stocks for a given date."""
    if not date:
        return {"stocks": [], "leaders": [], "stats": None}
    db = _get_db()
    if db is None:
        return {"stocks": [], "leaders": [], "stats": None}
    try:
        cur = db.cursor()
        cur.execute("SELECT code, name, auction_vol, auction_amount, auction_price, open_price FROM auction WHERE date=? ORDER BY auction_vol DESC LIMIT ?", (date, limit))
        rows = cur.fetchall()
        stocks = []
        for r in rows:
            stocks.append({
                "code": r[0], "name": r[1], "auction_vol": r[2], "auction_amount": r[3],
                "auction_price": r[4], "open_price": r[5],
            })
        count = len(stocks)
        total_vol = sum(s["auction_vol"] for s in stocks)
        total_amount = sum(s["auction_amount"] for s in stocks)
        leaders = sorted(stocks, key=lambda s: s["auction_vol"], reverse=True)[:5]
        return {
            "stocks": stocks,
            "leaders": leaders,
            "stats": {"count": count, "total_vol": total_vol, "total_amount": total_amount},
        }
    except Exception as e:
        _log.warning("auction latest failed", exc_info=True)
        return {"stocks": [], "leaders": [], "stats": None, "error": str(e)}
    finally:
        db.close()


@router.get("/auction/compare")
def get_auction_compare(date1: str = "", date2: str = "", top: int = 30):
    """Compare auction data between two dates."""
    if not date1 or not date2:
        return {"gainers": [], "losers": [], "increase": 0, "decrease": 0, "total": 0}
    db = _get_db()
    if db is None:
        return {"gainers": [], "losers": [], "increase": 0, "decrease": 0, "total": 0}
    try:
        cur = db.cursor()
        cur.execute("SELECT code, name, auction_vol, auction_price, prev_close FROM auction WHERE date=?", (date1,))
        d1_map = {}
        for r in cur.fetchall():
            d1_map[r[0]] = {"name": r[1], "vol": r[2], "price": r[3], "prev_close": r[4] or 0}
        cur.execute("SELECT code, name, auction_vol, auction_price, prev_close FROM auction WHERE date=?", (date2,))
        d2_map = {}
        for r in cur.fetchall():
            d2_map[r[0]] = {"name": r[1], "vol": r[2], "price": r[3], "prev_close": r[4] or 0}

        all_codes = set(d1_map) | set(d2_map)
        if not all_codes:
            return {"date1": date1, "date2": date2, "gainers": [], "losers": [],
                    "increase": 0, "decrease": 0, "total": 0}

        # Compute diff list first (no DB needed)
        # date1 = 今日, date2 = 昨日；vol_today 应为今天的量，vol_prev 为昨天的量
        diff = []
        for code in all_codes:
            v1 = d1_map.get(code, {}).get("vol", 0) or 0
            v2 = d2_map.get(code, {}).get("vol", 0) or 0
            name = d1_map.get(code, d2_map.get(code, {})).get("name", "")
            chg = v1 - v2
            pct = round((v1 - v2) / v2 * 100, 2) if v2 else 0
            info = d1_map.get(code) or d2_map.get(code) or {}
            diff.append({
                "code": code, "name": name,
                "vol_today": v1, "vol_prev": v2,
                "vol_chg": chg, "vol_pct": pct,
                "price_today": info.get("price", 0) or 0,
            })

        diff.sort(key=lambda x: x["vol_chg"], reverse=True)
        gainers = [d for d in diff if d["vol_chg"] > 0][:top]
        losers = [d for d in diff if d["vol_chg"] < 0][:top]
        increase = sum(1 for d in diff if d["vol_chg"] > 0)
        decrease = sum(1 for d in diff if d["vol_chg"] < 0)

        # 竞价涨幅 = (竞价价 - 昨收) / 昨收，优先用 date1 数据
        for d in gainers + losers:
            code = d["code"]
            info = d1_map.get(code) or d2_map.get(code) or {}
            auction_price = info.get("price", 0) or 0
            pc = info.get("prev_close", 0) or 0
            d["auction_chg_today"] = round((auction_price - pc) / pc * 100, 2) if pc and auction_price else None
        return {
            "date1": date1, "date2": date2,
            "gainers": gainers, "losers": losers,
            "increase": increase, "decrease": decrease,
            "total": len(diff),
        }
    except Exception as e:
        _log.warning("auction compare failed", exc_info=True)
        return {"gainers": [], "losers": [], "increase": 0, "decrease": 0, "total": 0}
    finally:
        db.close()


def _board_max_pct(code: str, name: str = "") -> float:
    """涨跌停比例（统一口径，见 data/board.py）。"""
    from data.board import board_limit_pct
    return board_limit_pct(code, name) * 100


def _is_limit_up(code: str, price: float, prev_close: float, name: str = "") -> bool:
    """Check if price is at limit-up (涨停) for the given stock. 统一口径见 data/board.py."""
    from data.board import is_limit_up
    return is_limit_up(code, price, prev_close, name)


def _limit_pct(code: str, name: str = "") -> float:
    """Return the limit-up percentage threshold for the given stock code. 统一口径见 data/board.py."""
    from data.board import limit_up_ratio
    return (limit_up_ratio(code, name) - 1.0) * 100


# ---------------------------------------------------------------------------
# 自选股/观察股竞价打分模型（剧本→基准→修正→验证 四步法）
# 来源：文档《竞价预期量化打分模型》，用于非涨停预期股的次日竞价评估
# ---------------------------------------------------------------------------

# 剧本分类 → 基准溢价率 r_base（中值）
_SCENARIO_RBASE = {
    "涨停封死":     +3.5,   # R=涨停价，未开板，封单/成交额>5%
    "涨停炸板强":   -1.5,   # 曾涨停，R/C_prev-1 > 5%
    "涨停炸板弱":   -2.5,   # 曾涨停，3% < R/C_prev-1 ≤ 5%
    "高开低走":     -2.0,   # O/C_prev-1 > 1%，R < O，R/C_prev-1 < 1%
    "冲高回落":     -1.0,   # H/C_prev-1 > 5%，上影线 > 3%，R/C_prev-1 在 0~3%
    "放量滞涨":     -1.0,   # 量比 > 1.5，R/C_prev-1 在 -1%~1%
    "温和小阳":      0.0,   # 量比 1.1~1.5，R/C_prev-1 在 1%~4%
    "逆势抗跌":     +0.5,   # 大盘跌 > 0.5%，个股 R/C_prev-1 > -0.5%
    "跟风后排":     -0.25,  # 龙头涨停，个股涨停时间晚于龙头30分钟
}


def _classify_scenario(
    open_pct: float, close_pct: float, high_pct: float,
    upper_shadow_pct: float,实体_pct: float,
    vol_ratio: float, main_net_flow_pct: float,
    market_chg_pct: float = 0.0,
    stock_was_limit: bool = False,
) -> tuple[str, float]:
    """剧本分类：输入昨日K线指标，返回 (剧本名, r_base)。

    open_pct:  (O/C_prev - 1) * 100
    close_pct: (R/C_prev - 1) * 100
    high_pct:  (H/C_prev - 1) * 100
    upper_shadow_pct: 上影线比例 (H - max(O,R)) / C_prev * 100
    实体_pct: (R - O) / O * 100
    vol_ratio: V / V_prev（量比）
    main_net_flow_pct: 主力净流入 / 成交额 * 100
    market_chg_pct: 大盘涨跌幅（用于逆势抗跌判断）
    stock_was_limit: 昨日是否曾涨停（用于炸板/跟风判断）
    """
    if stock_was_limit:
        if close_pct >= 9.8:
            return "涨停封死", _SCENARIO_RBASE["涨停封死"]
        elif close_pct > 5:
            return "涨停炸板强", _SCENARIO_RBASE["涨停炸板强"]
        elif close_pct > 3:
            return "涨停炸板弱", _SCENARIO_RBASE["涨停炸板弱"]

    if open_pct > 1 and close_pct < 1 and close_pct < open_pct:
        return "高开低走", _SCENARIO_RBASE["高开低走"]

    if high_pct > 5 and upper_shadow_pct > 3 and 0 <= close_pct <= 3:
        return "冲高回落", _SCENARIO_RBASE["冲高回落"]

    if vol_ratio > 1.5 and -1 <= close_pct <= 1:
        return "放量滞涨", _SCENARIO_RBASE["放量滞涨"]

    if 1.1 <= vol_ratio <= 1.5 and 1 <= close_pct <= 4:
        return "温和小阳", _SCENARIO_RBASE["温和小阳"]

    if market_chg_pct < -0.5 and close_pct > -0.5:
        return "逆势抗跌", _SCENARIO_RBASE["逆势抗跌"]

    # 未命中特异剧本：中性震荡，r_base=0
    return "震荡整理", 0.0


def _sector_correction(
    sector_zt_count: int,
    stock_chg: float,
    sector_avg_chg: float = 0.0,
) -> tuple[str, float]:
    """板块修正：返回 (状态描述, r_sector)。

    优先使用 sector_avg_chg（行业竞价平均涨幅）。
    sector_zt_count: 板块内涨停家数（备用，无数据时传0）
    stock_chg: 个股今日涨幅（%）
    sector_avg_chg: 板块竞价平均涨幅（%），来自 auction 表按 industry_l1 分组
    """
    # 优先用行业指数涨跌幅判断
    if sector_avg_chg != 0.0:
        if sector_avg_chg >= 2.0:
            if stock_chg >= sector_avg_chg:
                return "板块极强+个股同步", +0.5
            else:
                return "板块极强+个股掉队", -0.5
        elif sector_avg_chg >= 0.0:
            return "板块偏暖", 0.0
        elif sector_avg_chg >= -1.0:
            return "板块分化", -0.5
        else:
            return "板块退潮", -1.0

    # 备用：用涨停家数判断（无行业指数数据时）
    if sector_zt_count >= 5:
        if stock_chg >= sector_avg_chg:
            return "板块极强+个股同步", +0.5
        else:
            return "板块极强+个股掉队", -0.5
    elif sector_zt_count >= 2:
        return "板块分化", 0.0
    else:
        return "板块退潮", -1.0


def _market_correction(
    limit_up: int,
    limit_down: int,
    up_count: int,
    down_count: int,
) -> tuple[str, float]:
    """大盘修正：返回 (状态描述, r_market)。适配竞价数据（高开/低开家数）。"""
    up_down_ratio = up_count / max(down_count, 1)
    # 竞价阶段涨停家数天然较少，重点看涨跌比
    if up_down_ratio > 2 and limit_up >= 10:
        return "情绪高潮", +0.5
    elif up_down_ratio > 1.3:
        return "情绪偏暖", 0.0
    elif up_down_ratio < 0.7:
        return "情绪降温", -0.5
    else:
        return "情绪退潮", -1.0


def _price_score(auction_price: float, expected_price: float) -> tuple[int, float, str]:
    """价格偏离度评分（满分40）。返回 (得分, 偏离度%, 判定)。"""
    if not auction_price or not expected_price or expected_price <= 0:
        return 0, 0.0, "无数据"
    deviation = (auction_price - expected_price) / expected_price * 100
    if deviation > 3:
        return 40, round(deviation, 2), "极强超预期"
    elif deviation > 1.5:
        return 30, round(deviation, 2), "超预期"
    elif deviation > -1.5:
        return 20, round(deviation, 2), "符合预期"
    elif deviation > -3:
        return 10, round(deviation, 2), "低于预期"
    else:
        return 0, round(deviation, 2), "严重低于预期"


def _volume_score(auction_amount: float, prev_day_amount: float) -> tuple[int, float, str]:
    """量能验证评分（满分30）。返回 (得分, 量比%, 判定)。"""
    if not auction_amount or not prev_day_amount or prev_day_amount <= 0:
        return 0, 0.0, "无数据"
    pct = auction_amount / prev_day_amount * 100
    if pct > 6:
        return 30, round(pct, 2), "爆量"
    elif pct > 4:
        return 25, round(pct, 2), "强放量"
    elif pct > 2.5:
        return 20, round(pct, 2), "正常"
    elif pct > 1.5:
        return 10, round(pct, 2), "偏弱"
    else:
        return 0, round(pct, 2), "无量"


def _context_score(
    sector_status: str,
    market_status: str,
) -> tuple[int, str]:
    """板块+大盘状态评分（满分30）。返回 (得分, 综合描述)。"""
    _map = {
        ("板块极强+个股同步", "情绪高潮"): 30,
        ("板块极强+个股同步", "情绪偏暖"): 25,
        ("板块分化", "情绪偏暖"): 20,
        ("板块分化", "情绪降温"): 20,
        ("板块极强+个股同步", "情绪降温"): 25,
        ("板块极强+个股掉队", "情绪降温"): 10,
        ("板块极强+个股掉队", "情绪偏暖"): 15,
        ("板块退潮", "情绪退潮"): 0,
        ("板块退潮", "情绪降温"): 5,
    }
    key = (sector_status, market_status)
    score = _map.get(key, 15)
    desc = f"{sector_status}+{market_status}"
    return score, desc


def _auction_score_verdict(total: int) -> tuple[str, str]:
    """综合判定。返回 (判定, 操作含义)。"""
    if total >= 80:
        return "超预期", "重点观察，盘中确认（开盘后15分钟站上关键位）"
    elif total >= 60:
        return "符合预期", "正常消化，等盘中信号"
    elif total >= 40:
        return "低于预期", "谨慎，不参与，持仓考虑减仓"
    else:
        return "严重低于预期", "回避，持仓果断离场"


def watchlist_stock_score(
    auction_price: float,
    prev_close: float,
    auction_amount: float,
    prev_day_amount: float,
    open_pct: float, close_pct: float, high_pct: float,
    upper_shadow_pct: float, 实体_pct: float,
    vol_ratio: float, main_net_flow_pct: float,
    sector_zt_count: int = 0,
    sector_avg_chg: float = 0.0,
    stock_chg: float = 0.0,
    limit_up: int = 0, limit_down: int = 0,
    up_count: int = 0, down_count: int = 0,
    market_chg_pct: float = 0.0,
    stock_was_limit: bool = False,
) -> dict:
    """自选股/观察股竞价打分模型（四步法）。

    返回 dict 含 r_base, expected_price, price_score, volume_score, context_score,
    total_score, verdict, action, 各步骤描述。
    """
    # 第一步：剧本分类
    scenario, r_base = _classify_scenario(
        open_pct, close_pct, high_pct, upper_shadow_pct, 实体_pct,
        vol_ratio, main_net_flow_pct, market_chg_pct, stock_was_limit,
    )

    # 第二步：基准预期价 E = 昨收 × (1 + r_base/100)
    expected_price = prev_close * (1 + r_base / 100) if prev_close else 0

    # 第三步：板块修正 + 大盘修正
    sector_status, r_sector = _sector_correction(sector_zt_count, stock_chg, sector_avg_chg)
    market_status, r_market = _market_correction(limit_up, limit_down, up_count, down_count)
    expected_price_final = expected_price * (1 + r_sector / 100 + r_market / 100) if expected_price else 0

    # 第四步：实际竞价评分
    p_score, p_deviation, p_judgement = _price_score(auction_price, expected_price_final)
    v_score, v_pct, v_judgement = _volume_score(auction_amount, prev_day_amount)
    c_score, c_desc = _context_score(sector_status, market_status)
    total = p_score + v_score + c_score
    verdict, action = _auction_score_verdict(total)

    return {
        "scenario": scenario,
        "r_base": r_base,
        "expected_price": round(expected_price, 2),
        "r_sector": r_sector,
        "sector_status": sector_status,
        "r_market": r_market,
        "market_status": market_status,
        "expected_price_final": round(expected_price_final, 2),
        "price_score": p_score,
        "price_deviation": p_deviation,
        "price_judgement": p_judgement,
        "volume_score": v_score,
        "volume_pct": v_pct,
        "volume_judgement": v_judgement,
        "context_score": c_score,
        "context_desc": c_desc,
        "total_score": total,
        "verdict": verdict,
        "action": action,
    }


# ---------------------------------------------------------------------------
# 竞价超预期五步法（expectation-framework：CL/T → 形态档 → 预期中枢 → R → 量价交叉）
# ---------------------------------------------------------------------------

_ZONE_NAMES = {
    # 2026-11-19 改名：旧「缩量/换手/天量」实为昨日换手率T高低，易与Step4竞价量能R混淆
    "S1": "低换手强势", "S2": "中换手强势", "S3": "高换手分歧(强)",
    "S4": "低换手整理", "S5": "中性震荡", "S6": "高换手震荡",
    "S7": "低换手阴跌", "S8": "中换手走弱", "S9": "高换手出货",
}

# Step3 预期中枢表: (中枢下限, 中枢上限, 超预期线, 不及线)，单位 %
# 口径：各形态档竞价 gap 的经验分位（hub=[p25,p75]，sup=p90，fail=p10）。
# 校准窗 2026-06-30~2026-10-15（auction 表全量，64 个竞价日，n=269534）。
# 13 个月（2025-10~2026-10，日线开盘价代理竞价价，n=153 万）验证：主要档
# 两时段分位差 ≤0.15pp、月度 p90 漂移 ≤0.6pp，非单一行情窗口产物。
# S1_lb（低换手强势+连板）为双峰分布（一字开 ~10% vs 平开），分位无意义，保留手拍值。
_EXPECT_TABLE = {
    "S1_lb": (3.0, 5.0, 7.0, 1.0),   # S1 低换手强势且连板（手拍，双峰分布）
    "S1": (-0.59, 0.17, 0.73, -1.05),
    "S2": (-1.24, 0.41, 1.82, -2.30),
    "S3": (-2.81, 0.40, 2.74, -4.89),
    "S4": (-0.47, 0.26, 0.82, -0.95),
    "S5": (-1.20, 0.35, 1.44, -2.18),
    "S6": (-2.45, 0.07, 1.50, -4.40),
    "S7": (-0.38, 0.44, 1.16, -0.91),
    "S8": (-1.01, 0.95, 2.11, -2.16),
    "S9": (-2.49, 0.53, 2.00, -4.56),
}


def _classify_zone(cl_pct: float, t_pct: float | None) -> str:
    """Step2: CL × 换手率 → 形态档 S1~S9。换手缺失时按中位 10% 假设定档。"""
    t = 10.0 if t_pct is None else t_pct
    if cl_pct >= 70:
        return "S1" if t < 5 else ("S2" if t <= 15 else "S3")
    if cl_pct >= 30:
        return "S4" if t < 5 else ("S5" if t <= 15 else "S6")
    return "S7" if t < 5 else ("S8" if t <= 15 else "S9")


_DEFAULT_R_THRESHOLDS = (3.0, 5.0, 8.0)  # (缩量下沿, 正常上沿, 放量上沿)

# 市值分档（2026-11-20）：R 阈值按市值调整；小盘另设绝对竞价额爆量线。
# 依据：小盘换手/竞价额天然偏高（to3 爆量红线 1.5亿·100亿，strategies/to3/confirm.py:43-44）。
# 缺市值时回退 _DEFAULT_R_THRESHOLDS，判定与旧版一致。
# 2026-11-20 移除小盘爆量降档：原 to3 二进三规则(竞额>1.5亿&市值<100亿→降档)移植到
# 五步法后实证降反——425个触发样本87%在低位(pos60<20%)、当日+3.63%/胜率75.7%，
# 高位样本仅1只；「高位派发」由位置修正层负责，爆量线已从判定中移除。
# burst_yuan 列保留仅作向后兼容（恒不触发），第三位数值不再参与判定。
_MCAP_R_TIERS = (
    (100.0, (4.0, 7.0, 10.0), None, "小盘"),
    (300.0, (3.0, 5.0, 8.0), None, "中盘"),
    (float("inf"), (2.0, 4.0, 6.0), None, "大盘"),
)


def _mcap_r_policy(mcap_yi: float | None) -> tuple[tuple[float, float, float], float | None, str | None]:
    """按总市值返回 (R 阈值, 爆量线/元, 档位名)；缺市值回退全局默认。"""
    if mcap_yi is None:
        return _DEFAULT_R_THRESHOLDS, None, None
    for cap, thresholds, burst_yuan, label in _MCAP_R_TIERS:
        if mcap_yi < cap:
            return thresholds, burst_yuan, label
    return _DEFAULT_R_THRESHOLDS, None, None


def _r_level(r_pct: float | None, thresholds: tuple[float, float, float] = _DEFAULT_R_THRESHOLDS) -> str:
    """Step4: 竞价量能比 R 定性（阈值随市值档调整）。"""
    if r_pct is None:
        return "无数据"
    r_shrink, r_ok, r_strong = thresholds
    if r_pct < r_shrink:
        return "缩量竞价"
    if r_pct <= r_ok:
        return "正常"
    if r_pct <= r_strong:
        return "放量"
    return "巨量"


def auction_five_step_score(
    cl_pct: float,
    turnover_pct: float | None,
    vol_ratio: float | None,
    gap_pct: float,
    r_pct: float | None,
    is_lianban: bool = False,
    yday_yin: bool | None = None,
    mcap_yi: float | None = None,
    pos60: float | None = None,
) -> dict:
    """竞价超预期五步法打分（Step1~Step5，Step6 联动由调用方按同板块分组补充）。

    cl_pct: 昨日 CL 收盘位置 (收-低)/(高-低)*100
    turnover_pct: 昨日换手率 T（%），None 时按中位 10% 定档并标记 turnover_assumed
    vol_ratio: 昨日量比 VR（昨日量/前5日均量）——不参与定档/判定，仅透传给前端展示
    gap_pct: 竞价 gap（竞价价 vs 昨收，%）
    r_pct: 量能比 R = 竞价成交量/昨日全天成交量*100（2026-11-19 改，纯股数比；旧口径为成交额比）
    yday_yin: 昨日是否收阴（收<开）。放量出清形态仅在收阴（放量杀跌）时标记；
        None 视为不可确认 → 不标记（保守）。
    mcap_yi: 昨日总市值（亿），用于 R 阈值与小盘爆量线分档；None 回退全局默认（旧行为）。
    pos60: 昨日收盘在近60日高低区间的位置（%），None 表示不做位置修正。
    """
    zone = _classify_zone(cl_pct, turnover_pct)
    key = "S1_lb" if (zone == "S1" and is_lianban) else zone
    hub_lo, hub_hi, sup, fail = _EXPECT_TABLE[key]
    sup_ge = zone in ("S7", "S8", "S9")  # 弱势档超预期线为「>=」，其余为「>」
    r_thresholds, _burst_yuan, mcap_tier = _mcap_r_policy(mcap_yi)
    r_shrink, r_ok, r_strong = r_thresholds
    r_level = _r_level(r_pct, r_thresholds)

    def _r_txt() -> str:
        return f"R {r_pct:.2f}%" if r_pct is not None else "R 无数据"

    if (gap_pct >= sup) if sup_ge else (gap_pct > sup):
        # 开盘位置 ≥ 超预期线：量能决定强弱
        strong_thr = (r_strong + 1.0) if zone == "S1" else r_strong  # Step4 例外：S1 昨日基数小，抢筹线上浮
        if r_pct is not None and r_pct >= strong_thr:
            verdict, action = "强超预期", "可追，打最快板"
            rule = f"gap {gap_pct:+.2f}% ≥ 超预期线 {sup:+.1f}% 且 {_r_txt()} ≥ {strong_thr:.0f}% → 位置+量能双强"
        elif r_pct is not None and r_pct >= r_ok:
            verdict, action = "超预期", "可参与，开盘后确认承接"
            rule = f"gap {gap_pct:+.2f}% ≥ 超预期线 {sup:+.1f}% 且 {_r_txt()} 放量 → 超预期且有承接"
        else:
            verdict, action = "弱超预期", "防诱多，等回封/站稳确认"
            rule = f"gap {gap_pct:+.2f}% ≥ 超预期线 {sup:+.1f}% 但 {_r_txt()}（{r_level}）量能不足 → 位置强、承接存疑"
    elif gap_pct >= hub_lo:
        # 预期中枢附近
        if gap_pct > hub_hi:
            verdict, action = "偏强", "观察延续性，不追高"
            rule = (f"gap {gap_pct:+.2f}% 高于中枢上沿 {hub_hi:+.1f}% 但未及超预期线 {sup:+.1f}%"
                    f" → 偏强但未触发超预期")
        else:
            verdict, action = "正常", "按原计划，不追高"
            rule = f"gap {gap_pct:+.2f}% 落在预期中枢 [{hub_lo:+.1f}%, {hub_hi:+.1f}%]，{_r_txt()} {r_level}"
    else:
        # 低于预期中枢（不及区）：量能 R × 昨日换手 T 交叉
        if r_pct is not None and r_pct >= r_ok:
            verdict, action = "出货加速", "回避 / 离场"
            rule = f"gap {gap_pct:+.2f}% 低于中枢下沿 {hub_lo:+.1f}% 且 {_r_txt()} ≥ {r_ok:.0f}% → 放量低于中枢，出货加速"
        elif gap_pct < fail:
            verdict, action = "不及预期", "回避，不追（跌破不及线）"
            rule = (f"gap {gap_pct:+.2f}% 跌破不及线 {fail:+.1f}%（中枢下沿 {hub_lo:+.1f}%）"
                    f" → 深度低于预期")
        elif gap_pct >= 0:
            verdict, action = "不及预期", "回避，不追（承接不足）"
            rule = (f"gap {gap_pct:+.2f}% 未达预期中枢下沿 {hub_lo:+.1f}% 且 {_r_txt()}（{r_level}）"
                    f" → 高开但承接不足")
        elif turnover_pct is None:
            verdict, action = "不及预期", "回避，不追（换手率缺失）"
            rule = f"gap {gap_pct:+.2f}% 低于中枢下沿 {hub_lo:+.1f}%，换手率缺失无法判出清形态 → 保守回避"
        elif turnover_pct > 15 and cl_pct >= 30 and yday_yin:
            # 2026-10-16 验证降级：62日仅45例，中位 -2.38%/胜率40%（均值靠少数V反右偏），
            # 「衰竭→可低吸」不成立 → 改名+删买入语义，仅留物理标记作观察项
            verdict, action = "放量出清待确认", "观察，不买（出清未确认）"
            rule = (f"gap {gap_pct:+.2f}% 低于中枢、{_r_txt()}（{r_level}），且昨日换手 {turnover_pct:.2f}% > 15%"
                    f" 且 CL {cl_pct:.0f} ≥ 30 且收阴 → 昨日放量杀跌形态成立，但出清后反抽未验证，仅观察")
        elif r_pct is not None and r_pct < r_shrink:
            verdict, action = "抛压未释放", "回避"
            rule = (f"gap {gap_pct:+.2f}% 低于中枢、{_r_txt()} < {r_shrink:.0f}% 缩量无承接，"
                    f"昨日（换手 {turnover_pct:.2f}%、CL {cl_pct:.0f}）未构成有效杀跌出清 → 抛压未确认释放")
        elif turnover_pct > 15:
            verdict, action = "不及预期", "回避，不追（放量未出清）"
            rule = (f"gap {gap_pct:+.2f}% 低于中枢下沿 {hub_lo:+.1f}%，昨日换手 {turnover_pct:.2f}% 放量"
                    f" 但{'未收阴' if yday_yin is not True else 'CL 低于 30'}（非杀跌出清形态）→ 不判出清")
        else:
            verdict, action = "不及预期", "回避，不追"
            rule = f"gap {gap_pct:+.2f}% 低于中枢下沿 {hub_lo:+.1f}%，{_r_txt()} 量能中性 → 不及预期"

    # 小盘爆量降档已移除（2026-11-20 实证该规则在五步法场景降反，见 _MCAP_R_TIERS 注释）。

    # 位置修正（2026-11-20，26.6万样本验证）：pos60 是判词的交互项，非独立好坏。
    # 出货加速：低位当日 +0.67%/胜52.6%，高位 −0.47%/36.7% → 低位是真启动假摔，不该无脑离场。
    # 弱超预期：低位 −0.51% 比高位 +0.04% 更危险 → 低位要更坚决走。
    # 强超预期：高位 +1.20%/胜68.5%(n=89) 主升延续 → 提示拿住。
    pos_note = None
    if pos60 is not None:
        if verdict == "出货加速" and pos60 < 20:
            verdict, action = "低位放量·观察启动", "不急着割，看能否翻红站稳；翻红放量可留，续跌再走"
            pos_note = f"位置 pos60={pos60:.0f}%<20%（低位）→ 放量可能是启动洗盘而非派发，从「出货加速」改判观察"
        elif verdict == "弱超预期" and pos60 < 20:
            action = "低位更危险，坚决回避（低位弱于高位）"
            pos_note = f"位置 pos60={pos60:.0f}%<20%（低位）→ 弱超预期在低位杀伤更大，强化回避"
        elif verdict == "强超预期" and pos60 > 80:
            action = "高位主升延续，可持有盯封单"
            pos_note = f"位置 pos60={pos60:.0f}%>80%（高位）→ 强超预期在高位为主升延续，非派发"
        elif verdict in ("弱超预期", "出货加速") and pos60 > 80:
            pos_note = f"位置 pos60={pos60:.0f}%>80%（高位）→ 高位派发确认，维持{verdict}"
        elif pos60 < 20:
            pos_note = f"位置 pos60={pos60:.0f}%<20%（低位）"
        else:
            pos_note = f"位置 pos60={pos60:.0f}%"
        if pos_note:
            rule += f"；[{pos_note}]"

    return {
        "framework": "非涨停股预期",
        "cl": round(cl_pct, 1),
        "turnover": round(turnover_pct, 2) if turnover_pct is not None else None,
        "turnover_assumed": turnover_pct is None,
        "vr": round(vol_ratio, 2) if vol_ratio is not None else None,
        "zone": zone,
        "zone_name": _ZONE_NAMES[zone],
        "lianban": bool(is_lianban),
        "yday_yin": bool(yday_yin) if yday_yin is not None else None,
        "hub": [hub_lo, hub_hi],
        "sup": sup,
        "sup_ge": sup_ge,
        "fail": fail,
        "gap": round(gap_pct, 2),
        "r": round(r_pct, 2) if r_pct is not None else None,
        "r_level": r_level,
        "r_thresholds": list(r_thresholds),
        "mcap": round(mcap_yi, 1) if mcap_yi is not None else None,
        "mcap_tier": mcap_tier,
        "burst": False,  # 小盘爆量降档已移除，保留字段兼容前端
        "pos60": round(pos60, 1) if pos60 is not None else None,
        "pos_note": pos_note,
        "verdict": verdict,
        "action": action,
        "rule": rule,
    }


def _float_shares_from_fund(db, code: str) -> float | None:
    """用 fund_daily 最新换手率反推流通股本（股），失败返回 None。

    fund_daily 只覆盖到 2026-07-21，股本变化慢，用于估算昨日换手率足够。
    """
    bare = code[2:] if code.startswith(("sh", "sz", "bj")) else code
    try:
        row = db.execute(
            "SELECT turnover_pct, date FROM fund_daily WHERE code=? AND turnover_pct > 0 ORDER BY date DESC LIMIT 1",
            (bare,),
        ).fetchone()
        if not row:
            return None
        t_pct, fdate = row
        from utils.config import get_date_col
        date_col, is_int = get_date_col()
        dv = int(str(fdate).replace("-", "")) if is_int else str(fdate)
        vol_row = db.execute(
            f"SELECT volume FROM daily_kline WHERE code=? AND {date_col}=?",
            (code, dv),
        ).fetchone()
        if not vol_row or not vol_row[0]:
            return None
        return float(vol_row[0]) / (float(t_pct) / 100.0)
    except Exception:
        return None


def _mcap_yi_from_fund(db, code: str, before_date: str | None = None) -> float | None:
    """fund_daily 总市值（亿元），取 before_date 及之前最近快照（防未来函数）。

    fund_daily.mcap_yi 存的是元（与 strategies/auction_firstboard/scan.py 一致），此处 /1e8。
    缺失返回 None → 分档逻辑回退全局默认。
    """
    bare = code[2:] if code.startswith(("sh", "sz", "bj")) else code
    try:
        if before_date:
            row = db.execute(
                "SELECT mcap_yi FROM fund_daily WHERE code=? AND date<=? AND mcap_yi>0 "
                "ORDER BY date DESC LIMIT 1",
                (bare, before_date),
            ).fetchone()
        else:
            row = db.execute(
                "SELECT mcap_yi FROM fund_daily WHERE code=? AND mcap_yi>0 "
                "ORDER BY date DESC LIMIT 1",
                (bare,),
            ).fetchone()
        return float(row[0]) / 1e8 if row and row[0] else None
    except Exception:
        return None


@router.get("/auction/limit-up-compare")
def get_auction_limit_up_compare(date1: str = "", date2: str = ""):
    """涨停次日竞价预期对比 — 实现已移植根项目 data/auction_limit_compare.py（单一实现）。

    本路由薄封装转发，保持前端 /tools/auction/limit-up-compare 行为不变。
    """
    if not date1 or not date2:
        return {"prev_limitup": [], "today_limitup": [], "both_limitup": []}
    try:
        from data.auction_limit_compare import get_auction_limit_up_compare as _impl
        return _impl(date1=date1, date2=date2)
    except Exception:
        _log.warning("auction limit-up-compare failed", exc_info=True)
        return {"prev_limitup": [], "today_limitup": [], "both_limitup": []}


@router.get("/auction/search")
def get_auction_search(keyword: str = "", date1: str = "", date2: str = "", top: int = 30):
    """Search stocks by keyword across two dates and compare auction data."""
    if not keyword or not date1 or not date2:
        return {"results": [], "total": 0}
    db = _get_db()
    if db is None:
        return {"results": [], "total": 0}
    try:
        cur = db.cursor()
        like = f"%{keyword}%"
        cur.execute(
            "SELECT code, name, auction_vol, auction_amount, auction_price, collect_time, prev_close "
            "FROM auction WHERE date=? AND (code LIKE ? OR name LIKE ?)",
            (date1, like, like),
        )
        d1_map = {}
        for r in cur.fetchall():
            d1_map[r[0]] = {"name": r[1], "vol": r[2], "amount": r[3], "price": r[4], "time": r[5], "prev_close": r[6] or 0}
        cur.execute(
            "SELECT code, name, auction_vol, auction_amount, auction_price, collect_time, prev_close "
            "FROM auction WHERE date=? AND (code LIKE ? OR name LIKE ?)",
            (date2, like, like),
        )
        d2_map = {}
        for r in cur.fetchall():
            d2_map[r[0]] = {"name": r[1], "vol": r[2], "amount": r[3], "price": r[4], "time": r[5], "prev_close": r[6] or 0}

        all_codes = set(d1_map) | set(d2_map)
        results = []
        for code in sorted(all_codes):
            t = d1_map.get(code)
            p = d2_map.get(code)
            if t and p:
                t_vol, p_vol = t["vol"] or 0, p["vol"] or 0
                vol_pct = round(t_vol / p_vol * 100, 2) if p_vol > 0 else 999.0
                amt_pct = round(t["amount"] / p["amount"] * 100, 2) if (p.get("amount") or 0) > 0 else 0
                results.append({
                    "code": code, "name": t["name"],
                    "is_new": False, "is_gone": False,
                    "vol_today": t["vol"] or 0, "vol_prev": p["vol"] or 0,
                    "vol_pct": vol_pct,
                    "amt_today": t["amount"] or 0, "amt_prev": p["amount"] or 0,
                    "amt_pct": amt_pct,
                    "price_today": t["price"] or 0, "price_prev": p["price"] or 0,
                    "prev_close": t["prev_close"],
                })
            elif t and not p:
                results.append({
                    "code": code, "name": t["name"],
                    "is_new": True, "is_gone": False,
                    "vol_today": t["vol"] or 0, "vol_prev": 0,
                    "vol_pct": 999.0,
                    "amt_today": t["amount"] or 0, "amt_prev": 0,
                    "amt_pct": 0,
                    "price_today": t["price"] or 0, "price_prev": 0,
                    "prev_close": t["prev_close"],
                })
            elif p and not t:
                results.append({
                    "code": code, "name": p["name"],
                    "is_new": False, "is_gone": True,
                    "vol_today": 0, "vol_prev": p["vol"] or 0,
                    "vol_pct": 0,
                    "amt_today": 0, "amt_prev": p["amount"] or 0,
                    "amt_pct": 0,
                    "price_today": 0, "price_prev": p["price"] or 0,
                    "prev_close": p["prev_close"],
                })

        results.sort(key=lambda x: (0 if x["is_new"] else 1, 0 if x["is_gone"] else 1, -x["vol_pct"]))
        new_count = sum(1 for r in results if r["is_new"])
        gone_count = sum(1 for r in results if r["is_gone"])
        up = sum(1 for r in results if not r["is_new"] and not r["is_gone"] and r["vol_pct"] > 120)
        down = sum(1 for r in results if not r["is_new"] and not r["is_gone"] and r["vol_pct"] < 80)

        return {
            "date1": date1, "date2": date2,
            "keyword": keyword,
            "results": results[:top],
            "total": len(results),
            "new_count": new_count, "gone_count": gone_count,
            "up": up, "down": down,
        }
    except Exception as e:
        _log.warning("auction search failed: %s", e, exc_info=True)
        return {"results": [], "total": 0}
    finally:
        db.close()


@router.get("/auction/concept-analysis")
def get_auction_concept_analysis(date: str = "", source: str = "industry"):
    """Return sector-level auction analysis (超预期/锚点/中军/弹性/最高板).
    
    Args:
        date: 日期 YYYY-MM-DD
        source: 'industry' 东财行业分组, 'concept' 概念板块分组
    """
    _log.warning("[concept-analysis] hit endpoint date=%s source=%s", date, source)
    if not date:
        db = _get_db()
        if db:
            try:
                r = db.execute("SELECT DISTINCT date FROM auction ORDER BY date DESC LIMIT 1").fetchone()
                if r:
                    date = r[0]
            except Exception:
                pass
            finally:
                db.close()
    if not date:
        _log.warning("[concept-analysis] no date, returning empty")
        return {"date": "", "concepts": []}
    try:
        _log.warning("[concept-analysis] importing analyze_to_json...")
        from data.auction_concept_analysis import analyze_to_json
        result = analyze_to_json(date, top_concepts=50, source=source)
        _log.warning("[concept-analysis] success, concepts=%d", len(result.get("concepts", [])))
        return result
    except Exception as e:
        _log.warning("[concept-analysis] FAILED for %s: %s", date, e, exc_info=True)
        return {"date": date, "concepts": [], "error": str(e)}


@router.get("/auction/sector-strength")
def get_auction_sector_strength(
    date: str = "",
    top_sectors: int = 15,
    top_stocks: int = 5,
    source: str = "ths_industry",
    basket: str = "",
) -> dict:
    """竞价板块强度：按同花顺行业分组排名，并从最强板块挑可交易最强个股。

    Args:
        date: 日期 YYYY-MM-DD，默认取最近一个竞价价完整的交易日
        top_sectors: 返回最强板块数量
        top_stocks: 每个板块返回的个股数量
        source: 目前仅 'ths_industry'（同花顺行业）；预留扩展
        basket: 备选池对照（备/新机会标注）。空=关闭；"1"/"auto"=自动取晚于 date 的最晚
                basket_*.json；其余按 日期 或 路径 解析
    """
    try:
        from data.auction_sector_strength import sector_strength

        basket_arg = None
        if basket and basket.strip() not in ("1", "auto", "true"):
            basket_arg = basket.strip()
        elif basket:
            basket_arg = True
        return sector_strength(
            date=date, top_sectors=top_sectors, top_stocks=top_stocks,
            source=source, basket=basket_arg,
        )
    except Exception as e:
        _log.warning("[sector-strength] FAILED: %s", e, exc_info=True)
        return {"date": date, "source": source, "sectors": [], "error": str(e)}


@router.get("/auction/gap-up")
def get_auction_gap_up(
    date: str = "",
    min_chg: float = 3.0,
    max_chg: float = 9.0,
    min_vol_ratio: float = 1.0,
    limit: int = 100,
) -> dict:
    """竞价跳空高开筛选。

    筛选条件（严格按需求，无额外门槛）：
      - 竞价涨幅 [min_chg%, max_chg%]（默认 3%~9%，排除一字涨停和微涨）
      - 量比 ≥ min_vol_ratio（默认 1，竞价量必须大于前日竞价量）
      - 排除 ST/退市股
    按竞价金额倒序。返回字段含 gap_break_prev_high（是否跳空突破昨日K线高点）。
    """
    if not date:
        db = _get_db()
        if db:
            try:
                r = db.execute("SELECT DISTINCT date FROM auction ORDER BY date DESC LIMIT 1").fetchone()
                if r:
                    date = r[0]
            except Exception:
                pass
            finally:
                db.close()
    if not date:
        return {"date": "", "stocks": []}

    # 昨日竞价日期
    prev_date = None
    db = _get_db()
    if db:
        try:
            dr = db.execute(
                "SELECT DISTINCT date FROM auction WHERE date < ? ORDER BY date DESC LIMIT 1",
                (date,),
            ).fetchone()
            if dr:
                prev_date = dr[0]
        finally:
            db.close()

    db = _get_db()
    if db is None:
        return {"date": date, "stocks": []}
    try:
        # 直接检测当前库的日期列名（避免 get_date_col() 误判到其它库）
        cols = {r[1] for r in db.execute("PRAGMA table_info(daily_kline)").fetchall()}
        date_col = "trade_date" if "trade_date" in cols else "date"
        is_int = date_col == "trade_date"

        cur = db.cursor()
        # 先按最宽门槛拉候选（覆盖 30cm 北交所上限），Python层按板块二次过滤
        sql_max = max(max_chg, 30.0)
        cur.execute(
            """
            SELECT code, name, auction_price, prev_close, auction_vol, auction_amount
            FROM auction
            WHERE date=? AND prev_close>0 AND auction_price>0
              AND (auction_price*1.0/prev_close) >= ?
              AND (auction_price*1.0/prev_close) <= ?
              AND name NOT LIKE '%ST%' AND name NOT LIKE '%退%'
            ORDER BY auction_amount DESC
            LIMIT ?
            """,
            (date, 1 + min_chg / 100, 1 + sql_max / 100, limit * 2),
        )
        today_rows = cur.fetchall()
        if not today_rows:
            return {"date": date, "stocks": []}

        # 板块区分：创业板/科创板/北交所用真实涨跌停上限，主板用调用方 max_chg（排除一字涨停/微涨）
        from data.board import board_limit_pct as _board_limit_pct

        def _board_max_chg(code: str) -> float:
            bare = code[2:] if code.startswith(("sh", "sz", "bj")) else code
            if bare.startswith(("300", "301", "302", "688", "689", "8", "4")):
                return _board_limit_pct(bare) * 100
            return max_chg  # 默认 9%（主板）

        filtered = []
        for r in today_rows:
            code = r[0]
            ap, pc = r[2], r[3]
            if pc and pc > 0 and ap:
                chg = (ap / pc - 1) * 100
                board_max = _board_max_chg(code)
                if min_chg <= chg <= board_max:
                    filtered.append(r)
        today_rows = filtered
        if not today_rows:
            return {"date": date, "stocks": []}

        # 昨日竞价量
        codes = [r[0] for r in today_rows]
        prev_auction_map: dict = {}
        if prev_date:
            placeholders = ",".join("?" * len(codes))
            prev_rs = cur.execute(
                f"SELECT code, auction_vol FROM auction WHERE date=? AND code IN ({placeholders})",
                [prev_date] + codes,
            ).fetchall()
            prev_auction_map = {r[0]: r[1] for r in prev_rs}

        # 昨收K线 high（判断是否跳空突破前高）
        prev_date_val = None
        if prev_date:
            prev_date_val = int(prev_date.replace("-", "")) if is_int else prev_date
        daily_high_map: dict = {}
        if prev_date_val:
            prefixed_codes = []
            for c in codes:
                if c.startswith(("sh", "sz")):
                    prefixed_codes.append(c)
                else:
                    # auction 存的是裸代码，daily_kline 可能带前缀
                    if c.startswith("6"):
                        prefixed_codes.append("sh" + c)
                    else:
                        prefixed_codes.append("sz" + c)
            # 同时尝试裸代码和带前缀代码
            all_codes = list(dict.fromkeys(codes + prefixed_codes))
            placeholders2 = ",".join("?" * len(all_codes))
            daily_rows = cur.execute(
                f"SELECT code, high FROM daily_kline WHERE {date_col}=? AND code IN ({placeholders2})",
                [prev_date_val] + all_codes,
            ).fetchall()
            code_to_high: dict = {}
            for r in daily_rows:
                code_to_high[r[0]] = r[1]
            # 映射回 auction 里的裸代码
            for i, bare in enumerate(codes):
                pre = prefixed_codes[i]
                h = code_to_high.get(bare) or code_to_high.get(pre)
                if h:
                    daily_high_map[bare] = h

        stocks: list[dict] = []
        for r in today_rows:
            code, name, auction_price, prev_close, auction_vol, auction_amount = r
            chg_pct = (auction_price / prev_close - 1) * 100
            prev_vol = prev_auction_map.get(code) or 0
            vol_ratio = (auction_vol / prev_vol) if prev_vol > 0 else None
            # 量比过滤：竞价量必须大于前日竞价量；前日无数据时不做过滤（避免新上市/首次采集被误伤）
            if vol_ratio is not None and vol_ratio < min_vol_ratio:
                continue
            prev_high = daily_high_map.get(code)
            # 是否跳空突破昨日高点
            gap_break_prev_high = bool(prev_high and auction_price > prev_high)

            stocks.append({
                "code": code,
                "name": name,
                "auction_price": auction_price,
                "prev_close": prev_close,
                "chg_pct": round(chg_pct, 2),
                "auction_vol": auction_vol,
                "auction_amount_wan": round(auction_amount, 0) if auction_amount else 0,
                "prev_auction_vol": prev_vol,
                "vol_ratio": round(vol_ratio, 2) if vol_ratio else None,
                "prev_high": prev_high,
                "gap_break_prev_high": gap_break_prev_high,
            })

        # 给每只股票匹配同花顺行业板块（L2），按行业竞价平均涨幅倒序
        try:
            from collections import defaultdict as _dd

            # 1) 裸代码 -> 带前缀代码（用于 stock_ths_industry 查询）
            def _to_prefixed(bare: str) -> str:
                if bare.startswith(("sh", "sz", "bj")):
                    return bare
                if bare.startswith("6"):
                    return "sh" + bare
                if bare.startswith(("0", "3")):
                    return "sz" + bare
                return "bj" + bare

            prefixed = [_to_prefixed(c) for c in codes]
            placeholders = ",".join("?" * len(prefixed))
            # 2) 查询每只股票的同花顺行业 L2
            ind_rows = cur.execute(
                f"SELECT code, industry_l2 FROM stock_ths_industry WHERE code IN ({placeholders})",
                prefixed,
            ).fetchall()
            code_to_l2 = {r[0]: r[1] for r in ind_rows if r[1]}

            # 3) 按行业分组，计算每组竞价平均涨幅
            ind_stocks: dict[str, list[float]] = _dd(list)
            for s in stocks:
                l2 = code_to_l2.get(_to_prefixed(s["code"]))
                if l2:
                    ind_stocks[l2].append(s["chg_pct"])
            industry_chg = {nm: round(sum(vs) / len(vs), 2) for nm, vs in ind_stocks.items() if vs}

            # 4) 给每只股票挂 top_industry / top_industry_chg
            for s in stocks:
                l2 = code_to_l2.get(_to_prefixed(s["code"]))
                s["top_industry"] = l2
                s["top_industry_chg"] = industry_chg.get(l2) if l2 else None
            # 按行业板块涨幅倒序；同分按竞价金额倒序
            stocks.sort(
                key=lambda s: (-(s.get("top_industry_chg") or -999), -(s.get("auction_amount_wan") or 0)),
            )
        except Exception as e:
            _log.warning("auction gap-up: top_industry matching failed: %s", e)

        return {"date": date, "stocks": stocks}
    finally:
        db.close()


@router.get("/auction/hot100")
def get_auction_hot100(top: int = 100) -> dict:
    """东财人气榜前 N × 竞价超预期五步法。

    复用根项目 data.auction_collector.hot100_expectation（东财排行 + get_watchlist_auction
    打分）。外网排行腿约 1~3 秒；push2 行情失败时名称由本地库兜底，不影响打分。
    """
    from data.auction_collector import hot100_expectation

    try:
        items = hot100_expectation(None, top=max(1, min(int(top), 100)), push=False)
    except Exception as e:
        _log.warning("auction hot100 failed: %s", e)
        return {"ok": False, "detail": str(e), "items": []}
    return {"ok": True, "items": items}


def _save_ai_report(date_str: str, stage_arg, report: str, log_line=None) -> str:
    """把综合报告落盘到 reports/output/auction_ai/{date}/stage{card}.md，返回相对路径。

    card = stage+1（前端卡片 ①~④ 对应 stage 0~3）。stage 无效时返回空串不落盘。
    """
    saved = ""
    if stage_arg in (None, "", "auto", "null", "None"):
        return saved
    try:
        card = max(0, min(int(stage_arg), 3)) + 1
        path = _AI_REPORT_DIR / date_str / f"stage{card}.md"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            f"# 竞价情绪 AI 分析 · {date_str} · 阶段{card}\n\n{report}",
            encoding="utf-8",
        )
        saved = str(path.relative_to(_PROJECT_ROOT))
        if log_line:
            log_line(f"✓ 结果已保存：{saved}")
    except Exception as exc:
        _log.warning("auction AI: save report failed: %s", exc)
    return saved


def _auction_ai_analysis(data: dict, log=None) -> dict:
    """AI 竞价分析核心：汇总当日竞价数据，调用 LLM 生成分析报告。

    log 回调时，把各阶段进度写入日志（供 /auction/ai-analysis/run 后台任务实时回显）；
    无回调时落到文件 logs/ai_analysis/auction_ai_analysis_YYYYMMDD.log。
    Body: { "date": "YYYY-MM-DD", "concept_source": "industry|concept",
            "web_answers": [{target,label,answer}...] }
    web_answers 非空时，把已收到的豆包/DeepSeek 多源回答交给项目 LLM 交叉验证并追加最终结论。
    """
    from utils.logging_setup import get_run_logger
    _run_logger = get_run_logger("auction_ai_analysis", "ai_analysis")

    def log_line(msg: str) -> None:
        line = f"[{datetime.now().strftime('%H:%M:%S')}] {msg}"
        if log:
            log(line)
        else:
            _run_logger.info(msg)

    date_str = data.get("date", "")
    source = data.get("concept_source", "industry")

    if not date_str:
        db = _get_db()
        if db:
            try:
                r = db.execute("SELECT DISTINCT date FROM auction ORDER BY date DESC LIMIT 1").fetchone()
                if r:
                    date_str = r[0]
            except Exception:
                pass
            finally:
                db.close()
    if not date_str:
        return {"error": "无法确定竞价日期"}

    log_line(f"开始分析：{date_str}（板块源：{source}）")

    # 1) 汇总竞价数据
    sections: list[str] = [f"## 竞价日期: {date_str}"]

    # 1a) 板块分析
    try:
        from data.auction_concept_analysis import analyze_to_json
        concept_result = analyze_to_json(date_str, top_concepts=20, source=source)
        concepts = concept_result.get("concepts", [])
        if concepts:
            lines = ["### 板块竞价分析"]
            for c in concepts[:15]:
                sig = c.get("signal", "") or ""
                anchor = c.get("anchor")
                zhongjun = c.get("zhongjun")
                line = (
                    f"- {c['tag']}: 评分{c['score']:.0f}, 红盘率{c['red_ratio']*100:.0f}%, "
                    f"均涨幅{c['avg_chg']:+.2f}%, {c['n']}只"
                )
                if sig:
                    line += f", 信号:{sig}"
                if anchor:
                    line += f" | 锚点:{anchor.get('name','')}({anchor.get('code','')}){anchor.get('chg_pct',0):+.2f}%"
                if zhongjun:
                    line += f" | 中军:{zhongjun.get('name','')}"
                if c.get("max_limit", 0) > 0:
                    line += f" | 最高板:{c['max_limit']}板"
                lines.append(line)
            sections.append("\n".join(lines))
    except Exception as e:
        _log.warning("auction AI: concept analysis failed: %s", e)

    # 1b) 涨停竞价对比
    try:
        db = _get_db()
        if db:
            cur = db.cursor()
            # 今日竞价涨停数（宽查候选，Python按板块口径过滤）
            cur.execute(
                "SELECT code, name, auction_price, prev_close FROM auction WHERE date=? AND prev_close>0 AND auction_price > prev_close*1.02",
                (date_str,),
            )
            today_lu = [r for r in cur.fetchall() if _is_limit_up(r[0], r[2], r[3], r[1])]
            # 昨日涨停今日竞价
            cur.execute("SELECT DISTINCT date FROM auction WHERE date < ? ORDER BY date DESC LIMIT 1", (date_str,))
            prev_row = cur.fetchone()
            prev_lu = []
            if prev_row:
                prev_date = prev_row[0]
                cur.execute(
                    "SELECT code, name, auction_price, prev_close FROM auction WHERE date=? AND prev_close>0 AND auction_price > prev_close*1.02",
                    (prev_date,),
                )
                prev_lu = [r for r in cur.fetchall() if _is_limit_up(r[0], r[2], r[3], r[1])]
            db.close()

            lu_lines = ["### 涨停竞价分析"]
            lu_lines.append(f"- 今日竞价涨停: {len(today_lu)}只")
            if today_lu:
                top5 = today_lu[:10]
                lu_lines.append("  " + ", ".join(f"{r[1]}({r[0]})" for r in top5))
            lu_lines.append(f"- 昨日涨停股: {len(prev_lu)}只")
            if prev_lu:
                # 检查今日竞价表现
                if today_lu:
                    today_codes = {r[0] for r in today_lu}
                    both = [r for r in prev_lu if r[0] in today_codes]
                    lu_lines.append(f"- 昨日涨停今日竞价继续涨停: {len(both)}只")
                    if both:
                        lu_lines.append("  " + ", ".join(f"{r[1]}({r[0]})" for r in both[:10]))
            sections.append("\n".join(lu_lines))
    except Exception as e:
        _log.warning("auction AI: limit-up analysis failed: %s", e)

    # 1c) 竞价量排行 TOP10
    try:
        db = _get_db()
        if db:
            cur = db.cursor()
            cur.execute(
                "SELECT code, name, auction_vol, auction_amount, auction_price, prev_close FROM auction WHERE date=? ORDER BY auction_vol DESC LIMIT 10",
                (date_str,),
            )
            top_stocks = cur.fetchall()
            db.close()
            if top_stocks:
                vol_lines = ["### 竞价量排行 TOP10"]
                for i, r in enumerate(top_stocks, 1):
                    chg = ""
                    if r[5] and r[5] > 0 and r[4] and r[4] > 0:
                        chg_pct = (r[4] / r[5] - 1) * 100
                        chg = f", 竞价涨幅{chg_pct:+.2f}%"
                    vol_lines.append(f"{i}. {r[1]}({r[0]}): 竞价量{r[2]:,}, 金额{r[3]:,.0f}元{chg}")
                sections.append("\n".join(vol_lines))
    except Exception as e:
        _log.warning("auction AI: top stocks failed: %s", e)

    # 1d) 自选股竞价分析
    try:
        exp_state = _read_json(_PAPER_DIR / "expectation_state.json")
        positions = exp_state.get("positions", []) if isinstance(exp_state, dict) else []
        if positions:
            # 获取昨日竞价日期用于量比计算
            db = _get_db()
            prev_date = None
            if db:
                try:
                    dr = db.execute(
                        "SELECT DISTINCT date FROM auction WHERE date < ? ORDER BY date DESC LIMIT 1",
                        (date_str,),
                    ).fetchone()
                    if dr:
                        prev_date = dr[0]
                finally:
                    db.close()

            code_list = [p.get("code", "") for p in positions if p.get("code")]
            bare_list = [c[2:] if c.startswith(("sh", "sz")) else c for c in code_list]
            search_codes = list(dict.fromkeys(bare_list + code_list))

            db = _get_db()
            today_map: dict = {}
            prev_map: dict = {}
            if db and search_codes:
                try:
                    placeholders = ",".join("?" * len(search_codes))
                    # 今日竞价
                    today_rows = db.execute(
                        f"SELECT code, name, auction_vol, auction_amount, auction_price, prev_close "
                        f"FROM auction WHERE date=? AND code IN ({placeholders})",
                        [date_str] + search_codes,
                    ).fetchall()
                    today_map = {}
                    for r in today_rows:
                        today_map[r[0]] = {
                            "name": r[1], "vol": r[2], "amount": r[3],
                            "price": r[4], "prev_close": r[5],
                        }
                    # 昨日竞价
                    if prev_date:
                        prev_rows = db.execute(
                            f"SELECT code, auction_vol FROM auction WHERE date=? AND code IN ({placeholders})",
                            [prev_date] + search_codes,
                        ).fetchall()
                        prev_map = {r[0]: r[1] for r in prev_rows}
                finally:
                    db.close()

            wl_lines = ["### 自选股竞价分析"]
            n_watch = 0

            # 获取市场宽度数据（用于大盘修正）
            try:
                breadth = get_market_realtime()
            except Exception:
                breadth = {"limit_up": 0, "limit_down": 0, "up": 0, "down": 0}

            for i, p in enumerate(positions):
                code = p.get("code", "")
                name = p.get("name", "")
                if not code:
                    continue
                bare = bare_list[i] if i < len(bare_list) else (code[2:] if code.startswith(("sh", "sz")) else code)
                t = today_map.get(bare) or today_map.get(code) or {}
                price = t.get("price") or 0
                prev_close = t.get("prev_close") or p.get("prev_close") or 0
                vol_amount = t.get("amount") or 0  # 竞价金额（auction_amount）
                vol_prev = prev_map.get(bare) or prev_map.get(code) or 0
                # 竞价涨幅
                chg_pct = ((price / prev_close - 1) * 100) if (price and prev_close) else 0
                # 量比（今日竞价量 / 昨日竞价量）
                vol_ratio = (t.get("vol") or 0) / vol_prev if (vol_prev and vol_prev > 0) else 0
                # 支撑/压力位
                support = p.get("support") or 0
                resistance = p.get("resistance") or 0
                # 与支撑压力位关系
                pos_tag = ""
                if price and support and resistance:
                    if price <= support * 1.02:
                        pos_tag = "【贴近支撑位】"
                    elif price >= resistance * 0.98:
                        pos_tag = "【接近压力位】"
                    elif support < price < resistance:
                        pos_tag = "【支撑压力之间】"
                    elif price > resistance:
                        pos_tag = "【突破压力位⚠️】"
                    elif price < support:
                        pos_tag = "【跌破支撑位⚠️】"

                chg_str = f"竞价{chg_pct:+.2f}%" if (price and prev_close) else "无竞价价"
                vol_str = ""
                if t.get("vol"):
                    vol_str = f", 竞价量{(t.get('vol') or 0)/10000:.2f}万手"
                if vol_amount:
                    # auction_amount 单位为万元，转亿元/万元展示
                    vol_str += f", 额{vol_amount/10000:.2f}亿" if vol_amount >= 10000 else f", 额{vol_amount:.0f}万"
                if vol_ratio:
                    vol_str += f", 量较昨日{vol_ratio:.1f}倍"
                sr_str = ""
                if support and resistance:
                    sr_str = f" 支撑{support:.2f}/压力{resistance:.2f}"

                # 打分模型（四步法）
                score_str = ""
                try:
                    # 获取昨日K线数据（用于剧本分类）
                    from utils.config import get_date_col
                    date_col_kl, is_int_kl = get_date_col()
                    prev_kline_date = p.get("prev_kline_date") or ""
                    if not prev_kline_date:
                        # 从 daily_kline 取最近交易日
                        db_kl = _get_db()
                        if db_kl:
                            try:
                                dr = db_kl.execute(
                                    f"SELECT MAX({date_col_kl}) FROM daily_kline WHERE code=?",
                                    (code,),
                                ).fetchone()
                                if dr:
                                    prev_kline_date = str(dr[0])
                            finally:
                                db_kl.close()

                    if prev_kline_date and prev_close:
                        db_kl = _get_db()
                        if db_kl:
                            try:
                                kl_row = db_kl.execute(
                                    f"SELECT open, high, low, close, volume FROM daily_kline WHERE code=? AND {date_col_kl}=?",
                                    (code, prev_kline_date),
                                ).fetchone()
                                # 前一交易日收盘/量（剧本分类基准）
                                prev_kl_row = db_kl.execute(
                                    f"SELECT close, volume FROM daily_kline WHERE code=? AND {date_col_kl}<? ORDER BY {date_col_kl} DESC LIMIT 1",
                                    (code, prev_kline_date),
                                ).fetchone()
                                if kl_row and prev_kl_row:
                                    o, h, l, c, v = kl_row
                                    c_prev, v_prev = prev_kl_row
                                    if o and h and l and c and v and v > 0 and c_prev and v_prev:
                                        # 计算剧本指标（相对前日收盘）
                                        open_pct = (o / c_prev - 1) * 100
                                        close_pct = (c / c_prev - 1) * 100
                                        high_pct = (h / c_prev - 1) * 100
                                        upper_shadow = (h - max(o, c)) / c_prev * 100
                                        body_pct = (c - o) / o * 100 if o else 0
                                        # 昨日量比 = 昨日全天量 / 前日全天量
                                        vol_ratio_kl = v / v_prev if v_prev else 0
                                        bare_kl2 = code[2:] if code.startswith(("sh", "sz", "bj")) else code
                                        _lim2 = 19.8 if bare_kl2.startswith(("30", "68")) else 9.8
                                        stock_was_limit = close_pct >= _lim2 or (h / c_prev - 1) * 100 >= _lim2

                                        # 竞价金额 vs 昨日成交额（从 daily_kline.amount 取）
                                        prev_amount = 0
                                        try:
                                            amt_row = db_kl.execute(
                                                f"SELECT amount FROM daily_kline WHERE code=? AND {date_col_kl}=?",
                                                (code, prev_kline_date),
                                            ).fetchone()
                                            if amt_row and amt_row[0]:
                                                prev_amount = amt_row[0]
                                        except Exception:
                                            pass
                                        if not prev_amount:
                                            prev_amount = v * c / 10000 if v and c else 0

                                        # 行业竞价平均涨幅
                                        try:
                                            sw_chg2 = _get_sw_industry_changes()
                                            ind2 = _get_stock_industry_l1(code)
                                            sector_avg_chg2 = sw_chg2.get(ind2, 0.0) if ind2 else 0.0
                                        except Exception:
                                            sector_avg_chg2 = 0.0

                                        score_result = watchlist_stock_score(
                                            auction_price=price,
                                            prev_close=prev_close,
                                            auction_amount=vol_amount,
                                            prev_day_amount=prev_amount,
                                            open_pct=open_pct,
                                            close_pct=close_pct,
                                            high_pct=high_pct,
                                            upper_shadow_pct=upper_shadow,
                                            实体_pct=body_pct,
                                            vol_ratio=vol_ratio_kl,
                                            main_net_flow_pct=0,
                                            sector_zt_count=0,
                                            sector_avg_chg=sector_avg_chg2,
                                            stock_chg=chg_pct,
                                            limit_up=breadth.get("limit_up", 0),
                                            limit_down=breadth.get("limit_down", 0),
                                            up_count=breadth.get("up", 0),
                                            down_count=breadth.get("down", 0),
                                            market_chg_pct=0,
                                            stock_was_limit=stock_was_limit,
                                        )
                                        ts = score_result.get("total_score", 0)
                                        verdict = score_result.get("verdict", "")
                                        scenario = score_result.get("scenario", "")
                                        score_str = (
                                            f" 【{verdict}({ts}分)|{scenario}|"
                                            f"基准{score_result.get('expected_price', 0):.2f}→"
                                            f"修正{score_result.get('expected_price_final', 0):.2f}|"
                                            f"价{score_result.get('price_score', 0)}+量{score_result.get('volume_score', 0)}+"
                                            f"势{score_result.get('context_score', 0)}】"
                                        )
                            finally:
                                db_kl.close()
                except Exception as _e:
                    _log.debug("watchlist score failed for %s: %s", code, _e)

                line = f"- {name}({code}): {chg_str}{vol_str}{pos_tag}{sr_str}{score_str}"
                wl_lines.append(line)
                n_watch += 1
            if n_watch:
                sections.append("\n".join(wl_lines))
    except Exception as e:
        _log.warning("auction AI: watchlist analysis failed: %s", e)

    log_line("✓ 竞价数据汇总完成（板块 / 涨停对比 / 量排行 / 自选股）")

    if len(sections) <= 1:
        return {"error": f"日期 {date_str} 无竞价数据可分析"}

    summary = "\n\n".join(sections)

    # 2) 只综合豆包/DeepSeek 的回答：项目 LLM 不做自己的数据分析（不参与对提示词的解读）
    web_answers = data.get("web_answers") or []
    blocks = []
    for w in web_answers or []:
        if not isinstance(w, dict):
            continue
        label = (w.get("label") or w.get("target") or "AI")
        ans = (w.get("answer") or "").strip()
        if ans:
            blocks.append(f"### {label} 的回答\n{ans[:2000]}")
    if not blocks:
        return {"error": "没有可综合的回答：请先一键发送或手动粘贴豆包/DeepSeek 的回答，再做多源综合分析"}

    # 2b) 规则化抽取优先（零 LLM）：命中封闭结论词表就直接出结论，不再调用 LLM 综合。
    # 结论词表由「豆包竞价问询模板.md」规定（绿灯/红灯、可信/不可信、主线确立与否、情绪周期），
    # LLM 不会自创第三个值，故正则 + 否定检测即可抽取。
    stage_arg = data.get("stage")
    if stage_arg not in (None, "", "auto", "null", "None"):
        try:
            from data.auction_answer_extract import build_report, extract_from_web_answers

            cmp_result = extract_from_web_answers(web_answers, int(stage_arg))
            if cmp_result:
                tail = f"一致 → {cmp_result['combined']}" if cmp_result["agree"] else "分歧"
                log_line(
                    f"✓ 规则抽取命中（{cmp_result['n_hit']}/{cmp_result['n_total']}，{tail}），跳过 LLM 综合"
                )
                report = build_report(cmp_result, date_str, int(stage_arg))
                saved = _save_ai_report(date_str, stage_arg, report, log_line)
                return {
                    "report": report,
                    "date": date_str,
                    "summary": summary,
                    "saved": saved,
                    "extracted": True,
                    "compare": cmp_result,
                }
            log_line("规则抽取未命中结论词，回退 LLM 多源综合")
        except Exception as exc:  # noqa: BLE001
            _log.warning("auction AI: rule extraction failed: %s", exc)

    try:
        try:
            from dotenv import load_dotenv
            load_dotenv(_PROJECT_ROOT / ".env")
        except ImportError:
            pass

        from analysis.llm_analyzer import call_llm

        log_line(f"对 {len(blocks)} 个来源（豆包/DeepSeek）的回答做 LLM 多源综合…")
        synth_sys = (
            "你是 A 股短线竞价多源分析师。你的任务：只综合豆包与 DeepSeek 两个 AI 模型对同一份竞价数据的分析回答，"
            "结合下方本地竞价数据摘要做交叉验证，给出唯一最终判断。不要自行从本地数据摘要重新生成独立分析。\n"
            "要求：\n"
            "1. 观点对比：提炼各家核心判断，指出方向一致处与分歧点\n"
            "2. 数据验证：哪些观点与本地数据（板块强度/涨停数/量能/竞价涨幅）吻合，哪些缺乏支持\n"
            "3. 结论明确：给出今日资金主攻方向、重点板块与个股、风险点、建议动作，拒绝和稀泥\n"
            "只基于给定材料，禁止编造数字。"
        )
        synth_prompt = (
            f"### 本地竞价数据摘要（仅用于交叉验证，不要求你分析它）\n{summary[:4000]}\n\n"
            + "\n\n".join(blocks)
            + "\n\n请综合以上各家的回答，输出唯一的多源综合分析结论（含最终操作建议）。"
        )
        synthesis = call_llm(synth_prompt, model="mimo-v2.5-pro", system_prompt=synth_sys)
        log_line(f"✓ 多源 LLM 综合完成（{len(synthesis)} 字）")
        report = f"## 多源 LLM 综合结论（规则抽取未命中，回退 LLM）\n\n{synthesis}"

        # 4) 落盘 md：按 AI 下拉阶段位置对应卡片 ①~④（stage=0→stage1.md, 1→stage2.md, ...）
        saved = _save_ai_report(date_str, stage_arg, report, log_line)
        return {"report": report, "date": date_str, "summary": summary, "saved": saved, "extracted": False}
    except Exception as e:
        detail = str(e)
        resp = getattr(e, "response", None)
        if resp is not None:
            try:
                detail += " | body=" + str(resp.text[:500])
            except Exception:
                pass
        _log.warning("auction AI analysis failed: %s", detail)
        try:
            log_line(f"✗ 分析失败：{detail[:200]}")
        except Exception:
            pass
        return {"error": detail}


_AUCTION_AI_JOBS: dict[str, dict] = {}

@router.post("/auction/ai-analysis")
def auction_ai_analysis(data: dict) -> dict:
    """同步版：直接返回报告（竞价看板 AI tab 等旧调用方使用）。"""
    return _auction_ai_analysis(data)


@router.post("/auction/ai-analysis/run")
def auction_ai_analysis_run(data: dict) -> dict:
    """异步版：后台线程跑分析，实时日志写入内存 job，前端轮询 status 展示进度。"""
    task_id = uuid.uuid4().hex[:8]
    job = {"logs": [], "done": False, "result": None}
    _AUCTION_AI_JOBS[task_id] = job

    def _run():
        try:
            job["result"] = _auction_ai_analysis(data, log=job["logs"].append)
        except Exception as exc:  # noqa: BLE001
            job["logs"].append(f"[{datetime.now().strftime('%H:%M:%S')}] ✗ 后台任务异常：{str(exc)[:200]}")
            job["result"] = {"error": str(exc)[:500]}
        finally:
            job["done"] = True

    threading.Thread(target=_run, daemon=True).start()
    return {"task_id": task_id}


@router.get("/auction/ai-analysis/status/{task_id}")
def auction_ai_analysis_status(task_id: str):
    """读取后台分析任务的实时日志；done=True 时附最终 result。"""
    job = _AUCTION_AI_JOBS.get(task_id)
    if not job:
        return {"done": False, "logs": [], "error": "任务不存在或已过期"}
    return {"done": job["done"], "logs": job["logs"], "result": job["result"]}

_LADDER_CACHE_DIR = _PAPER_DIR

# 单文件最新梯队：始终保存当日最新一次拉取的结果，方便直接打开查看
# （与按日缓存并存；按日缓存仍用于盘前回退）。
_LADDER_LATEST_PATH = _PAPER_DIR / "ladder_latest.json"

def _ladder_cache_path(today_compact: str) -> Path:
    return _LADDER_CACHE_DIR / f"ladder_cache_{today_compact}.json"


# 收盘时间（本地/北京时间 15:00）。A股 15:00 收盘后当日连板梯队已定型，
# 刷新应返回当日最终数据，而非盘中首次写入的不完整缓存。
_LADDER_MARKET_CLOSE_HOUR = 15


def _ladder_now() -> datetime:
    """当前本地时间（后端运行在用户本机，即北京时间）。"""
    return datetime.now()


def _ladder_cache_is_stale(cached: dict) -> bool:
    """缓存是否需在收盘后重新拉取：写入时间在今日 15:00 收盘前 → 视为过期。

    无时间戳（旧缓存）一律视为过期。
    """
    ts = cached.get("cached_at")
    if not ts:
        return True
    try:
        written = datetime.fromisoformat(ts)
    except Exception:
        return True
    close_today = written.replace(hour=_LADDER_MARKET_CLOSE_HOUR, minute=0, second=0, microsecond=0)
    return written < close_today


def _ladder_prev_trading_day_compact(today_compact: str) -> str | None:
    """上一交易日（compact 'YYYYMMDD'），异常返回 None。"""
    try:
        from data.trading_calendar import prev_trading_day

        today = datetime.strptime(today_compact, "%Y%m%d").date()
        prev = prev_trading_day(today)
        return prev.strftime("%Y%m%d") if prev else None
    except Exception:
        return None


def _fallback_ladder_date(today_compact: str) -> str | None:
    """盘前回退：仅当今天「不是交易日」时返回上一交易日（'YYYY-MM-DD'）；交易日返回 None。

    必须用交易日历判定，不能用数据库最新 K 线日期：当日 K 线通常在收盘后才入库，
    若以 latest_trade_date 判定，交易日当天会被误判成"未开市"，从而把问财查询日锚到
    上一交易日；而问财的「最新涨跌幅 / 连续涨停天数 / 最新首次涨停时间 / 隔夜单额」
    永远是当前快照，会把今日实时字段串进上一交易日的涨停名单里（板数、封单、封板时间全错）。
    """
    try:
        from data.trading_calendar import is_trading_day

        today = datetime.strptime(today_compact, "%Y%m%d").date()
        if is_trading_day(today):
            return None
        prev_compact = _ladder_prev_trading_day_compact(today_compact)
        if not prev_compact:
            return None
        return f"{prev_compact[:4]}-{prev_compact[4:6]}-{prev_compact[6:8]}"
    except Exception:
        return None


def _parse_cn_amount(s) -> float:
    """问财金额字段可能是 '1.23亿' / '4567万' / 纯数字(元)，统一转成元(float)。"""
    if s is None:
        return 0.0
    s = str(s).strip()
    if not s:
        return 0.0
    mult = 1.0
    if s.endswith("亿"):
        mult = 1e8
        s = s[:-1]
    elif s.endswith("万"):
        mult = 1e4
        s = s[:-1]
    try:
        return float(s) * mult
    except ValueError:
        return 0.0


def _iwencai_first_match(row: dict, *names):
    """问财返回列名常带变动后缀(如 [20260901] 或 [20260819-20260901])，
    且语义相似的列名会变(封单额→隔夜单额、炸板次数→涨停开板次数、首次封板时间→最新首次涨停时间)。
    先做精确匹配，再按前缀匹配，兼容不同日期后缀与别名。"""
    for n in names:
        if n in row and row[n] not in (None, ""):
            return row[n]
    for n in names:
        for k, v in row.items():
            if k.startswith(n) and v not in (None, ""):
                return v
    for n in names:
        if n in row:
            return row[n]
    for n in names:
        for k, v in row.items():
            if k.startswith(n):
                return v
    return None


def _ladder_query(d_compact: str) -> str:
    """连板梯队问财查询词（d_compact 'YYYYMMDD'）。

    注意：问财 query2data 对「首次封板时间/封单额」与「成交额」同查询会返回空，
    故主查询只取涨停原因/封板时间等，成交额/封单额由东财涨停池按代码合并补齐。
    """
    yy, mm, dd = d_compact[:4], d_compact[4:6], d_compact[6:8]
    return (
        f"{yy}年{mm}月{dd}日 涨停的股票 剔除ST 剔除退市 股票代码 股票简称 收盘价 最新涨跌幅 连续涨停天数 "
        "首次封板时间 炸板次数 涨停原因"
    )


@router.get("/market/ladder")
def get_market_ladder(refetch: bool = False):
    """连板梯队：默认仅读本地缓存（刷新）；refetch=true 时强制问财重查。

    本地数据来源：当日缓存文件 paper/ladder_cache_YYYYMMDD.json → 单文件最新 paper/ladder_latest.json。
    刷新（默认）：只取本地（缓存优先，其次单文件最新），不查问财，避免重复打接口。
    重新获取(refetch)：无视本地缓存，直接问财查询并写回两份本地文件。
    盘前回退：问财今日无数据时，以数据库最近交易日为回退日期展示，仅在 refetch 时触发。
    """
    today_compact = date.today().strftime("%Y%m%d")
    cache_path = _ladder_cache_path(today_compact)
    from_path = "today"

    # 确定有效交易日：如果今天不是交易日，直接用最近交易日（避免问财返回 price=0 的假数据）
    fallback_date = _fallback_ladder_date(today_compact)
    effective_compact = fallback_date.replace("-", "") if fallback_date else today_compact

    # 刷新（默认）：仅读本地数据，不查问财。
    # 本地来源优先级：有效交易日缓存 → 当日缓存 → 单文件最新；皆无则返回提示。
    if not refetch:
        effective_cache = _ladder_cache_path(effective_compact)
        # 优先级：有效交易日缓存（非今日时跳过今日缓存，因为今日数据不完整）
        search_paths = [effective_cache] if effective_compact != today_compact else [cache_path, effective_cache]
        search_paths.append(_LADDER_LATEST_PATH)
        for _p in search_paths:
            try:
                if _p.exists():
                    cached = json.loads(_p.read_text(encoding="utf-8"))
                    if cached.get("ladder"):
                        if _p in (cache_path, effective_cache):
                            try:
                                _LADDER_LATEST_PATH.write_text(
                                    json.dumps(cached, ensure_ascii=False, indent=2), encoding="utf-8"
                                )
                            except Exception:
                                pass
                        return cached
            except Exception:
                pass
        return {
            "ladder": [], "by_board": {}, "by_concept": {}, "stats": None,
            "summary": "本地无缓存数据，请点击「重新获取」",
        }

    # 重新获取：强制问财查询（无视本地缓存），结果写回缓存 + 单文件最新
    try:
        if not os.environ.get("IWENCAI_API_KEY"):
            root_env = _PROJECT_ROOT / ".env"
            if root_env.exists():
                for line in root_env.read_text(encoding="utf-8").splitlines():
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        k, v = line.split("=", 1)
                        if k.strip() == "IWENCAI_API_KEY":
                            os.environ[k.strip()] = v.strip()
                            break

        from analysis.external.iwencai import query_data

        def _fetch_ladder(q, d_compact):
            """问财优先；401/限额/异常时降级东财涨停池（免费、无需 key）。返回 (raw, source, note)。"""
            note = ""
            try:
                r = query_data(q)
                if r:
                    # 问财历史日不返回封单额、且成交额与封板时间同查会空：用东财涨停池按代码补齐这两列
                    try:
                        from data.eastmoney import zt_pool_as_iwencai

                        def _bare(c):
                            return str(c or "").replace(".SZ", "").replace(".SH", "").replace(".BJ", "").strip()

                        em_map = {
                            _bare(x.get("股票代码", "")): x
                            for x in (zt_pool_as_iwencai(d_compact) or [])
                        }
                        for row in r:
                            em = em_map.get(_bare(row.get("股票代码", "")))
                            if not em:
                                continue
                            if _iwencai_first_match(row, "封单额", "隔夜单额") in (None, ""):
                                row["封单额"] = em.get("封单额")
                            if _iwencai_first_match(row, "成交额") in (None, ""):
                                row["成交额"] = em.get("成交额")
                    except Exception:  # noqa: BLE001
                        pass
                    return r, "iwencai", note
            except Exception as exc:  # noqa: BLE001
                body = ""
                resp = getattr(exc, "response", None)
                try:
                    body = (resp.text or "") if resp is not None else ""
                except Exception:  # noqa: BLE001
                    body = ""
                if "次数已用完" in body or "额度" in body:
                    note = "问财今日额度已用完"
                elif "版本过低" in body:
                    note = "问财 Skill 版本过低"
                else:
                    note = "问财不可用"
            try:
                from data.eastmoney import zt_pool_as_iwencai

                r = zt_pool_as_iwencai(d_compact)
                if r:
                    return r, "eastmoney", note
            except Exception:  # noqa: BLE001
                pass
            return [], "", note

        # 用有效交易日查询，而非 today（周末/盘前 today 可能无数据）
        raw, src, ladder_note = _fetch_ladder(_ladder_query(effective_compact), effective_compact)
        if src:
            from_path = f"fallback:{effective_compact}:{src}" if effective_compact != today_compact else src
        else:
            from_path = f"fallback:{effective_compact}" if effective_compact != today_compact else "today"

        today_compact = effective_compact

        # 今天是交易日、但今日尚无涨停数据（多为 09:25 盘前时点）：回退上一交易日展示昨日梯队
        if not raw and fallback_date is None:
            prev_compact = _ladder_prev_trading_day_compact(today_compact)
            if prev_compact:
                raw, src, ladder_note = _fetch_ladder(_ladder_query(prev_compact), prev_compact)
                if raw:
                    effective_compact = prev_compact
                    today_compact = prev_compact
                    from_path = f"fallback:{prev_compact}:{src}"

        if not raw:
            result = {"ladder": [], "by_board": {}, "by_concept": {}, "stats": None, "summary": "暂无数据"}
            return result

        from data.auction_concept_analysis import SKIP_CONCEPTS

        # 过滤业绩/股权/国资等杂标签，仅保留可交易的题材概念
        _ladder_skip = {
            "中报预增", "半年报预增", "中报增长", "半年报增长", "中报扭亏", "中报减亏",
            "半年报预计扭亏", "年报预增", "季报预增", "预盈预增", "业绩预增", "业绩增长",
            "业绩改善", "亏损收窄", "预增",
            "国企改革", "央企改革", "央企国企改革", "国资改革", "混改",
            "股权转让(并购重组)", "并购重组", "股权转让", "重组概念",
            "举牌", "定增", "增持", "减持", "回购", "股权激励", "员工持股",
        }

        def _is_generic_concept(c: str) -> bool:
            return c in _ladder_skip or c in SKIP_CONCEPTS or c.endswith("国资")

        ladder = []
        for row in raw:
            code = (row.get("股票代码", "") or "").replace(".SZ", "").replace(".SH", "").strip()
            name = row.get("股票简称", "") or ""
            if not code or not name:
                continue

            price_str = _iwencai_first_match(row, "收盘价") or "0"
            chg = _iwencai_first_match(row, "最新涨跌幅", "涨跌幅") or 0
            board_raw = _iwencai_first_match(row, "连续涨停天数") or 1
            amount_str = _iwencai_first_match(row, "成交额") or "0"
            reason = _iwencai_first_match(row, "涨停原因") or ""
            # 问财列名存在别名且不带/带变动后缀，用健壮匹配
            first_time = _iwencai_first_match(row, "首次封板时间", "首次涨停时间", "最新首次涨停时间")
            seal_amt_str = _iwencai_first_match(row, "封单额", "隔夜单额")
            open_times_str = _iwencai_first_match(row, "炸板次数", "涨停开板次数")

            concepts = (
                [c.strip() for c in reason.split("+") if c.strip() and not _is_generic_concept(c.strip())]
                if reason
                else []
            )

            try:
                price = float(price_str) if price_str else 0
            except (ValueError, TypeError):
                price = 0
            try:
                board = int(float(board_raw))
            except (ValueError, TypeError):
                board = 1
            try:
                amount = float(amount_str)
            except (ValueError, TypeError):
                amount = 0
            try:
                seal_amount = _parse_cn_amount(seal_amt_str)
            except (ValueError, TypeError):
                seal_amount = 0
            try:
                open_times = int(float(open_times_str))
            except (ValueError, TypeError):
                open_times = 0
            try:
                chg = float(chg)
            except (ValueError, TypeError):
                chg = 0

            ladder.append({
                "code": code,
                "name": name,
                "price": price,
                "chg_pct": chg,
                "board": board,
                "amount": amount,
                "volume": 0,
                "first_seal_time": first_time,
                "seal_amount": seal_amount,
                "open_times": open_times,
                "concepts": concepts,
                "reason": reason,
            })

        ladder.sort(key=lambda s: (-s["board"], -s["chg_pct"]))

        by_board = {}
        for s in ladder:
            by_board.setdefault(str(s["board"]), []).append(s)

        by_concept = {}
        for s in ladder:
            for c in s["concepts"]:
                by_concept.setdefault(c, []).append(s)

        total = len(ladder)
        first = sum(1 for s in ladder if s["board"] == 1)
        cont = total - first
        max_b = max(s["board"] for s in ladder) if ladder else 0
        dist = {}
        for s in ladder:
            b = str(s["board"])
            dist[b] = dist.get(b, 0) + 1

        summary = f"共 {total} 只涨停，首板 {first} 只，连板 {cont} 只，最高 {max_b} 板"
        if from_path.startswith("fallback:"):
            summary += f"（暂无今日数据，展示最近交易日 " + from_path.split(":")[1] + "）"
        if from_path.endswith("eastmoney"):
            summary += f"（{ladder_note or '问财不可用'}，已降级东财涨停池，题材标签退化为行业板块）"

        result = {
            "ladder": ladder,
            "by_board": by_board,
            "by_concept": by_concept,
            "cached_at": datetime.now().isoformat(),
            "source": from_path,
            "stats": {
                "total_limit_up": total,
                "first_board": first,
                "continue_up": cont,
                "max_board": max_b,
                "board_distribution": dist,
            },
            "summary": summary,
        }

        # Write cache：写入有效交易日缓存 + 单文件最新
        try:
            effective_cache = _ladder_cache_path(today_compact)  # today_compact 此时已是 effective_compact
            effective_cache.parent.mkdir(parents=True, exist_ok=True)
            payload = json.dumps(result, ensure_ascii=False, indent=2)
            effective_cache.write_text(payload, encoding="utf-8")
            _LADDER_LATEST_PATH.write_text(payload, encoding="utf-8")
        except Exception:
            pass

        return result
    except Exception as e:
        _log.warning("market ladder failed", exc_info=True)
        return {"ladder": [], "by_board": {}, "by_concept": {}, "stats": None, "summary": str(e)}


# ---------------------------------------------------------------------------
# Volume Ranking (成交额排行)
# ---------------------------------------------------------------------------

@router.get("/market/volume-rank")
def get_volume_rank(limit: int = 50):
    """Get volume ranking from latest kline + real-time Tencent data."""
    db = _get_db()
    if db is None:
        return {"stocks": [], "by_industry": {}, "industry_ranking": [], "stats": None}
    try:
        from data.tencent_quotes import fetch_raw, _parse_basic, add_prefix

        latest_date = _latest_trade_date(db)
        if not latest_date:
            return {"stocks": [], "by_industry": {}, "industry_ranking": [], "stats": None}

        cur = db.cursor()
        cur.execute(f"""
            SELECT a.code, a.close, a.amount, a.volume, a.high, a.low, a.open
            FROM daily_kline a
            WHERE a.date = ?
            ORDER BY a.amount DESC
            LIMIT ?
        """, (latest_date, limit))
        top_stocks = cur.fetchall()

        codes = [add_prefix(r[0]) for r in top_stocks]
        raw = fetch_raw(codes)
        code_map = {add_prefix(r[0]): r for r in top_stocks}

        industry_map = _load_industry_map()

        stocks = []
        for raw_code, fields in raw.items():
            if len(fields) < 48:
                continue
            basic = _parse_basic(fields)
            code = raw_code
            stored = code_map.get(code)
            if not stored:
                continue
            name = fields[1]
            ind = industry_map.get(code, "")
            stocks.append({
                "code": code, "name": name,
                "price": basic["price"], "chg_pct": basic["change_pct"],
                "amount": basic["amount"], "volume": int(basic["volume"]),
                "industry": ind,
                "high": basic["high"], "low": basic["low"], "open": basic["open"],
            })

        stocks.sort(key=lambda s: -s["amount"])
        by_industry = {}
        for s in stocks:
            ind = s["industry"] or "其他"
            by_industry.setdefault(ind, []).append(s)

        industry_ranking = [
            {"industry": ind, "total_amount": sum(s["amount"] for s in ss), "pct": 0}
            for ind, ss in by_industry.items()
        ]
        total_amt = sum(r["total_amount"] for r in industry_ranking)
        for r in industry_ranking:
            r["pct"] = round(r["total_amount"] / total_amt * 100, 1) if total_amt else 0
        industry_ranking.sort(key=lambda r: -r["total_amount"])

        top = stocks[:5]
        stats = {
            "total_stocks": len(stocks),
            "total_amount": total_amt,
            "top_name": top[0]["name"] if top else "",
            "top_amount": top[0]["amount"] if top else 0,
        }

        return {"stocks": stocks, "by_industry": by_industry, "industry_ranking": industry_ranking, "stats": stats}
    except Exception as e:
        _log.warning("volume rank failed", exc_info=True)
        return {"stocks": [], "by_industry": {}, "industry_ranking": [], "stats": None}
    finally:
        if db:
            db.close()


# ---------------------------------------------------------------------------
# Stock Analysis (个股深度分析)
# ---------------------------------------------------------------------------

@router.get("/stock-analysis/{code}")
def get_stock_analysis(code: str):
    """Return Fibonacci cycle analysis + indicators for a stock."""
    db = _get_db()
    if db is None:
        return {"data": {"error": "no database"}}
    try:
        from data.tencent_quotes import add_prefix
        from indicators.fibonacci_formula import find_latest_cycle, fibonacci_price, fibonacci_exit
        from indicators.indicators import calc_rsi
        from analysis.runaway_price import calc_runaway_price

        # Ensure code has prefix for DB queries (DB stores sz000001 / sh600519)
        prefixed = add_prefix(code)
        db_code = prefixed

        # Get kline data
        cur = db.cursor()
        cols = {r[1] for r in cur.execute("PRAGMA table_info(daily_kline)").fetchall()}
        date_col = "trade_date" if "trade_date" in cols else "date"
        cur.execute(f"SELECT {date_col}, open, high, low, close, volume FROM daily_kline WHERE code=? ORDER BY {date_col} DESC LIMIT 120", (db_code,))
        rows = cur.fetchall()
        if not rows:
            return {"data": {"error": "no kline data for " + code}}

        # Reverse to get chronological order
        rows = rows[::-1]

        dates = [r[0] for r in rows]
        opens = [r[1] for r in rows]
        highs = [r[2] for r in rows]
        lows = [r[3] for r in rows]
        closes = [r[4] for r in rows]
        volumes = [r[5] for r in rows]
        n = len(closes)

        # Current price from Tencent
        try:
            from data.tencent_quotes import fetch_detail
            rt = fetch_detail([prefixed])
            q = rt.get(prefixed, {})
            current_price = q.get("price", closes[-1])
        except Exception:
            current_price = closes[-1]

        # Indicators
        indicators = {
            "ma5": _ma(closes, 5), "ma10": _ma(closes, 10),
            "ma20": _ma(closes, 20), "ma60": _ma(closes, 60),
            "rsi14": round(calc_rsi(closes, 14), 2) if len(closes) >= 14 else 0,
            "avg_vol_5": _ma(volumes, 5), "avg_vol_20": _ma(volumes, 20),
        }

        # Find local highs/lows for cycle detection
        high_arr = highs[:n]
        low_arr = lows[:n]
        date_arr = dates[:n]
        precomputed_highs = []
        precomputed_lows = []

        lookback = 5
        for i in range(1, n - 1):
            start = max(0, i - lookback)
            end = min(n, i + lookback + 1)
            if all(high_arr[i] >= h for h in high_arr[start:end]):
                precomputed_highs.append((i, high_arr[i], str(date_arr[i])))
            if all(low_arr[i] <= l for l in low_arr[start:end]):
                precomputed_lows.append((i, low_arr[i], str(date_arr[i])))

        # Find cycles — only scan at local high points (reduces calls from n to ~hundreds)
        all_cycles = []
        valid_cycles = []
        seen = set()
        for h_idx, H, H_date in precomputed_highs:
            if h_idx < 60 or h_idx in seen:
                continue
            seen.add(h_idx)
            cycle = find_latest_cycle(
                high_arr, low_arr, date_arr, h_idx,
                swing_lookback=90, min_swing=0.08, min_days=3,
                precomputed_highs=precomputed_highs, precomputed_lows=precomputed_lows,
            )
            if cycle:
                swing = round((cycle["H"] - cycle["L"]) / cycle["L"] * 100, 2)
                deviation = round((current_price - cycle["E"]) / cycle["E"] * 100, 2) if cycle["E"] else 0
                normalized = {
                    "h_date": cycle["H_date"], "h_price": cycle["H"],
                    "l_date": cycle["L_date"], "l_price": cycle["L"],
                    "E": cycle["E"], "swing_pct": swing,
                    "days": cycle["cycle_days"],
                    "deviation": deviation,
                    "qualifies": abs(deviation) <= 3,
                }
                all_cycles.append(normalized)
                if normalized["qualifies"]:
                    valid_cycles.append(normalized)

        # Best cycle (latest window)
        best = find_latest_cycle(
            high_arr, low_arr, date_arr, n - 1,
            swing_lookback=90, min_swing=0.08, min_days=3,
            precomputed_highs=precomputed_highs, precomputed_lows=precomputed_lows,
        )

        # Runaway price
        runaway_info = calc_runaway_price(db_code, str(dates[-1])) or {}

        # name
        name = ""
        cur.execute("SELECT name FROM {} WHERE code=?".format(_stock_table()), (db_code,))
        r = cur.fetchone()
        name = r[0] if r else ""

        # Vol ratio
        vol_ratio = 0
        if len(volumes) >= 2:
            vol_ratio = round(volumes[-1] / max(sum(volumes[-21:-1]) / 20, 1), 2) if len(volumes) >= 21 else 0

        # Kline bars for chart
        kline_bars = []
        for i in range(max(0, n - 120), n):
            kline_bars.append({
                "date": str(dates[i]),
                "open": opens[i], "high": highs[i],
                "low": lows[i], "close": closes[i],
                "volume": volumes[i],
            })

        return {
            "data": {
                "code": prefixed, "name": name,
                "current_price": current_price,
                "E": best["E"] if best else 0,
                "X": fibonacci_exit(best["H"], best["L"]) if best else 0,
                "runaway": runaway_info.get("runaway_price", 0),
                "exit_price": 0,
                "window_high": best["H"] if best else 0,
                "window_low": best["L"] if best else 0,
                "window_high_date": best.get("H_date", ""),
                "window_low_date": best.get("L_date", ""),
                "indicators": indicators,
                "cycles": all_cycles[-10:] if all_cycles else [],
                "valid_cycles": valid_cycles[-5:] if valid_cycles else [],
                "vol_ratio": vol_ratio,
                "kline": kline_bars,
            }
        }
    except Exception as e:
        _log.warning("stock analysis failed for %s", code, exc_info=True)
        return {"data": {"error": str(e)}}
    finally:
        if db:
            db.close()


# ---------------------------------------------------------------------------
# Shadow Account (影子账户)
# ---------------------------------------------------------------------------

@router.post("/shadow/analyze")
def shadow_analyze():
    """Run full shadow account analysis: convert paper history → extract rules → render report."""
    import subprocess
    import sys as _sys

    # Step 1: Convert paper trading history to CSV
    csv_path = str(_PAPER_DIR / "shadow_account_input.csv")
    try:
        result = subprocess.run(
            [_sys.executable, "-m", "utils.paper_to_shadow"],
            capture_output=True, text=True, timeout=30,
            cwd=str(_PROJECT_ROOT),
        )
        if result.returncode != 0:
            return _err(f"转换失败: {result.stderr[:500]}")
    except Exception as e:
        return _err(f"转换异常: {e}")

    # Step 2: Extract shadow profile + render report via Vibe-Trading agent
    agent_dir = Path(__file__).resolve().parent.parent.parent
    script = agent_dir / "src" / "shadow_account" / "_analyze_script.py"
    try:
        result = subprocess.run(
            [_sys.executable, str(script), "--csv", csv_path],
            capture_output=True, text=True, timeout=120,
            cwd=str(agent_dir),
            env={**os.environ, "PYTHONPATH": str(agent_dir)},
        )
        if result.returncode != 0:
            return _err(f"分析失败: {result.stderr[:500]}")
        summary = json.loads(result.stdout.strip().split("\n")[-1])
        return _ok(**summary)
    except subprocess.TimeoutExpired as e:
        e.process.kill()
        e.process.wait()
        return _err("分析超时（>120s）")
    except Exception as e:
        return _err(f"分析异常: {e}")


@router.get("/shadow/report/{shadow_id}")
def shadow_report(shadow_id: str):
    """Return the shadow account HTML report content."""
    import re
    if not re.match(r"^shadow_[0-9a-f]{8}$", shadow_id):
        return _err("invalid shadow_id")
    report_path = Path.home() / ".vibe-trading" / "shadow_reports" / f"{shadow_id}.html"
    if not report_path.exists():
        return _err("报告不存在，请先运行分析")
    html = report_path.read_text(encoding="utf-8")
    return _ok(html=html)


@router.get("/smc/{code}")
def get_smc_analysis(code: str):
    """返回个股SMC分析数据（K线 + BOS/ChoCH/FVG/OB/Sweep标注）"""
    import sys as _sys
    _trading_root = str(_PROJECT_ROOT)
    if _trading_root not in _sys.path:
        _sys.path.insert(0, _trading_root)

    try:
        from strategies.ict.ict_indicators import (
            smc_pipeline, swing_points, calc_bos_choch,
            calc_order_blocks, calc_fvg, calc_liquidity_sweep,
            detect_3_1_structure, calc_ote, calc_trend_continuous
        )
    except ImportError as e:
        return _err(f"ict_indicators不可用: {e}")

    db = _get_db()
    if db is None:
        return _err("无法连接数据库")

    try:
        date_col = "trade_date"
        cols = {r[1] for r in db.execute("PRAGMA table_info(daily_kline)").fetchall()}
        if "date" in cols and "trade_date" not in cols:
            date_col = "date"

        limit = 120
        sql = f"""SELECT {date_col} as date, open, high, low, close, volume
                  FROM daily_kline WHERE code = ? ORDER BY {date_col} DESC LIMIT ?"""
        import pandas as pd
        df = pd.read_sql(sql, db, params=[code, limit])
        db.close()

        if df.empty:
            return _err(f"无数据: {code}")

        is_int = date_col == "trade_date"
        if is_int:
            df["date"] = pd.to_datetime(df["date"].astype(str), format="%Y%m%d")
        else:
            df["date"] = pd.to_datetime(df["date"])
        df = df.sort_values("date").reset_index(drop=True)
        for col in ["open", "high", "low", "close", "volume"]:
            df[col] = df[col].astype(float)

        # 运行完整SMC管线
        result, major_ob, minor_ob, fvg_df = smc_pipeline(df)

        # 提取K线数据
        klines = []
        for i in range(len(result)):
            row = result.iloc[i]
            klines.append({
                "time": row["date"].strftime("%Y-%m-%d"),
                "open": round(float(row["open"]), 2),
                "high": round(float(row["high"]), 2),
                "low": round(float(row["low"]), 2),
                "close": round(float(row["close"]), 2),
                "volume": int(row["volume"]),
            })

        # 提取BOS/ChoCH信号
        signals = []
        for i in range(len(result)):
            row = result.iloc[i]
            bos = row.get("bos", 0)
            choch = row.get("choch", 0)
            if bos != 0:
                signals.append({
                    "time": row["date"].strftime("%Y-%m-%d"),
                    "type": "BOS",
                    "direction": "bullish" if bos > 0 else "bearish",
                    "price": round(float(row["high"] if bos > 0 else row["low"]), 2),
                })
            if choch != 0:
                signals.append({
                    "time": row["date"].strftime("%Y-%m-%d"),
                    "type": "ChoCH",
                    "direction": "bullish" if choch > 0 else "bearish",
                    "price": round(float(row["high"] if choch > 0 else row["low"]), 2),
                })

        # 提取Sweep信号
        sweeps = []
        if "sweep" in result.columns:
            for i in range(len(result)):
                row = result.iloc[i]
                sw = row.get("sweep", 0)
                if sw != 0:
                    sweeps.append({
                        "time": row["date"].strftime("%Y-%m-%d"),
                        "direction": "bullish" if sw > 0 else "bearish",
                        "price": round(float(row["low"] if sw > 0 else row["high"]), 2),
                    })

        # 提取FVG区间
        fvg_zones = []
        if "fvg_type" in result.columns:
            for i in range(len(result)):
                row = result.iloc[i]
                ft = row.get("fvg_type", 0)
                if ft != 0:
                    fvg_zones.append({
                        "time": row["date"].strftime("%Y-%m-%d"),
                        "type": "bullish" if ft > 0 else "bearish",
                        "top": round(float(row.get("fvg_top", 0)), 2),
                        "bottom": round(float(row.get("fvg_bottom", 0)), 2),
                    })

        # 提取OB区间
        ob_zones = []
        if major_ob is not None and not major_ob.empty:
            for _, ob in major_ob.iterrows():
                try:
                    ob_date = result.loc[ob["ob_idx"], "date"].strftime("%Y-%m-%d")
                    expiry_date = result.loc[min(ob["expiry_idx"], len(result)-1), "date"].strftime("%Y-%m-%d")
                    ob_zones.append({
                        "start": ob_date,
                        "end": expiry_date,
                        "top": round(float(ob["ob_top"]), 2),
                        "bottom": round(float(ob["ob_bottom"]), 2),
                        "type": "major",
                    })
                except Exception:
                    pass

        # 提取OTE区间
        ote_zones = []
        if "ote_high" in result.columns:
            last_ote_high = None
            last_ote_low = None
            last_ote_start = None
            for i in range(len(result)):
                row = result.iloc[i]
                oh = row.get("ote_high", None)
                ol = row.get("ote_low", None)
                if pd.notna(oh) and pd.notna(ol):
                    if last_ote_high is None or oh != last_ote_high:
                        if last_ote_high is not None:
                            ote_zones.append({
                                "start": last_ote_start,
                                "end": result.iloc[i-1]["date"].strftime("%Y-%m-%d"),
                                "top": round(float(last_ote_high), 2),
                                "bottom": round(float(last_ote_low), 2),
                            })
                        last_ote_high = oh
                        last_ote_low = ol
                        last_ote_start = row["date"].strftime("%Y-%m-%d")
            if last_ote_high is not None:
                ote_zones.append({
                    "start": last_ote_start,
                    "end": result.iloc[-1]["date"].strftime("%Y-%m-%d"),
                    "top": round(float(last_ote_high), 2),
                    "bottom": round(float(last_ote_low), 2),
                })

        # 生成当前分析建议
        last_row = result.iloc[-1]
        last_close = float(last_row["close"])
        last_date = last_row["date"].strftime("%Y-%m-%d")
        trend = int(last_row.get("trend", 0))
        ma20 = float(last_row.get("ma20", 0)) if pd.notna(last_row.get("ma20")) else 0
        ma60 = float(last_row.get("ma60", 0)) if pd.notna(last_row.get("ma60")) else 0
        rsi = float(last_row.get("rsi", 0)) if pd.notna(last_row.get("rsi")) else 0
        bos_last = int(last_row.get("bos", 0))
        choch_last = int(last_row.get("choch", 0))

        # 多周期趋势分离（展示层，不影响回测核心）
        # 主结构（HTF）：保留原始 swing_major 判定
        trend_major = trend
        # 短线状态（LTF）：MA5/MA20 排列 + 价格位置
        ma5 = float(last_row.get("ma5", 0)) if pd.notna(last_row.get("ma5")) else 0
        if ma5 > ma20 and last_close > ma20:
            trend_recent = 1
        elif ma5 < ma20 and last_close < ma20:
            trend_recent = -1
        else:
            trend_recent = 0
        # 日线前高（分水岭），用于解释
        major_sh = result[result["swing_major"] == 1]
        prev_high = round(float(major_sh["high"].max()), 2) if not major_sh.empty else None

        # 近期信号统计
        recent_signals = signals[-5:] if len(signals) >= 5 else signals
        recent_bull_bos = sum(1 for s in signals[-10:] if s["type"] == "BOS" and s["direction"] == "bullish")
        recent_bear_bos = sum(1 for s in signals[-10:] if s["type"] == "BOS" and s["direction"] == "bearish")
        recent_bull_choch = sum(1 for s in signals[-10:] if s["type"] == "ChoCH" and s["direction"] == "bullish")
        recent_bear_choch = sum(1 for s in signals[-10:] if s["type"] == "ChoCH" and s["direction"] == "bearish")

        # 分析建议
        analysis_parts = []
        if trend_major > 0:
            analysis_parts.append("日线主结构偏多（HH/HL结构）")
        elif trend_major < 0:
            htf_text = "，前高 {} 未突破".format(prev_high) if prev_high else ""
            analysis_parts.append("日线主结构偏空（LH/LL结构）{}".format(htf_text))
        else:
            analysis_parts.append("日线主结构不明朗，处于震荡区间")

        if trend_recent > 0:
            analysis_parts.append("短线 MA5 站上 MA20 且价格站上 MA20，处于反弹/偏多状态")
        elif trend_recent < 0:
            analysis_parts.append("短线 MA5 跌破 MA20 且价格跌破 MA20，处于走弱状态")
        else:
            analysis_parts.append("短线围绕 MA20 震荡，方向不明")

        if ma20 > 0 and ma60 > 0:
            if ma20 > ma60:
                analysis_parts.append(f"MA20({ma20:.2f}) > MA60({ma60:.2f})，均线多头排列")
            else:
                analysis_parts.append(f"MA20({ma20:.2f}) < MA60({ma60:.2f})，均线空头排列")

        if rsi > 0:
            if rsi > 70:
                analysis_parts.append(f"RSI={rsi:.1f}，超买区域，注意回调风险")
            elif rsi < 30:
                analysis_parts.append(f"RSI={rsi:.1f}，超卖区域，可能存在反弹机会")
            else:
                analysis_parts.append(f"RSI={rsi:.1f}，处于正常区间")

        if recent_bull_bos > recent_bear_bos:
            analysis_parts.append(f"近期多头BOS({recent_bull_bos}次)多于空头BOS({recent_bear_bos}次)，短线多头信号活跃")
        elif recent_bear_bos > recent_bull_bos:
            analysis_parts.append(f"近期空头BOS({recent_bear_bos}次)多于多头BOS({recent_bull_bos}次)，短线空头信号活跃")

        if fvg_zones:
            last_fvg = fvg_zones[-1]
            fvg_bottom = last_fvg["bottom"]
            fvg_top = last_fvg["top"]
            if last_fvg["type"] == "bullish":
                if fvg_bottom <= last_close <= fvg_top:
                    analysis_parts.append(f"价格在看涨FVG区间内({fvg_bottom:.2f}-{fvg_top:.2f})，存在支撑")
                elif last_close > fvg_top:
                    analysis_parts.append(f"价格已突破看涨FVG上沿({fvg_top:.2f})，脱离支撑区，注意回踩")
                else:
                    analysis_parts.append(f"价格跌破看涨FVG({fvg_bottom:.2f}-{fvg_top:.2f})，支撑失效")
            elif last_fvg["type"] == "bearish":
                if fvg_bottom <= last_close <= fvg_top:
                    analysis_parts.append(f"价格在看跌FVG区间内({fvg_bottom:.2f}-{fvg_top:.2f})，存在压力")
                elif last_close > fvg_top:
                    analysis_parts.append(f"价格突破看跌FVG上沿({fvg_top:.2f})，压力失效")
                else:
                    analysis_parts.append(f"价格位于看跌FVG下方({fvg_bottom:.2f}-{fvg_top:.2f})，远离压力区")

        if ob_zones:
            last_ob = ob_zones[-1]
            if last_close >= last_ob["bottom"] and last_close <= last_ob["top"]:
                analysis_parts.append(f"价格在订单块(OB)区间内({last_ob['bottom']:.2f}-{last_ob['top']:.2f})，机构关注区域")
            elif last_close < last_ob["bottom"]:
                analysis_parts.append(f"价格跌破订单块下沿({last_ob['bottom']:.2f})，OB支撑失效")
            else:
                analysis_parts.append(f"价格位于订单块上方，原压力区({last_ob['bottom']:.2f}-{last_ob['top']:.2f})已转为潜在支撑")

        # 综合建议：主结构 + 短线状态 + 共振
        if trend_recent > 0 and trend_major > 0:
            suggestion = "主结构与短线共振偏多，关注回踩 MA20 或 OB/FVG 支撑的做多机会"
        elif trend_recent > 0 and trend_major < 0:
            prev_hint = "，突破前高 {} 再看趋势反转".format(prev_high) if prev_high else ""
            suggestion = "日线主结构偏空，但短线已站上 MA20 反弹；可依托 MA20 低吸/做 T{}".format(prev_hint)
        elif trend_recent > 0 and trend_major == 0:
            suggestion = "短线偏多反弹，但日线主结构尚未明朗，轻仓参与或观望"
        elif trend_recent < 0 and trend_major > 0:
            suggestion = "主结构偏多但短线走弱，等待回调至 MA20 或 OB/FVG 支撑企稳"
        elif trend_recent < 0 and trend_major < 0:
            if recent_bull_bos > recent_bear_bos:
                suggestion = "主结构与短线共振偏空，但近期有短线 BOS 异动，暂观望"
            else:
                suggestion = "主结构与短线共振偏空，观望为主，等待止跌信号"
        elif trend_recent < 0 and trend_major == 0:
            suggestion = "短线走弱，主结构不明朗，观望等待方向选择"
        elif rsi > 70:
            suggestion = "RSI 超买，短线注意回调风险"
        elif rsi < 30:
            suggestion = "RSI 超卖，可能存在反弹机会，但需等待结构确认"
        else:
            suggestion = "短线方向不明，建议观望等待方向选择"

        return _ok(
            klines=klines,
            signals=signals,
            sweeps=sweeps,
            fvg_zones=fvg_zones,
            ob_zones=ob_zones,
            ote_zones=ote_zones,
            analysis={
                "date": last_date,
                "price": last_close,
                "trend": trend_recent,
                "trend_major": trend_major,
                "prev_high": prev_high,
                "ma20": round(ma20, 2),
                "ma60": round(ma60, 2),
                "rsi": round(rsi, 1),
                "recent_bull_bos": recent_bull_bos,
                "recent_bear_bos": recent_bear_bos,
                "points": analysis_parts,
                "suggestion": suggestion,
            },
        )
    except Exception as exc:
        _log.error("get_smc_analysis failed: %s", exc, exc_info=True)
        return _err(str(exc))


@router.get("/shadow/list")
def shadow_list():
    """List all existing shadow account reports."""
    reports_dir = Path.home() / ".vibe-trading" / "shadow_reports"
    if not reports_dir.exists():
        return _ok(reports=[])
    reports = []
    for f in sorted(reports_dir.glob("shadow_*.html"), key=lambda p: p.stat().st_mtime, reverse=True):
        shadow_id = f.stem
        reports.append({
            "shadow_id": shadow_id,
            "updated_at": datetime.fromtimestamp(f.stat().st_mtime).isoformat(),
        })
    return _ok(reports=reports)


@router.get("/main-cost")
def api_main_cost(code: str = "", date: str = "", window: int = 20) -> dict:
    """Calculate main force cost for a stock using 4 methods."""
    if not code:
        raise HTTPException(status_code=400, detail="code required")
    code = code.strip().lower()

    # Auto-add market prefix if missing
    if not code.startswith(("sh", "sz")):
        if code.startswith(("6", "9")):
            code = "sh" + code
        elif code.startswith(("0", "3")):
            code = "sz" + code

    db = _get_db()
    if db is None:
        raise HTTPException(status_code=503, detail="Database not available")

    try:
        from indicators.indicators import get_main_cost
        costs = get_main_cost(db, code, date or None, window)
        if costs is None:
            return _err(detail=f"{code} data insufficient (need {window} bars)")

        # Get current price
        from utils.config import get_date_col
        dc, is_int = get_date_col()
        if date:
            q_date = date.replace("-", "") if is_int and "-" in date else date
        else:
            row = db.execute(f"SELECT MAX({dc}) FROM daily_kline WHERE code=?", (code,)).fetchone()
            q_date = str(row[0]) if row else None

        price = 0
        if q_date:
            row = db.execute(f"SELECT close FROM daily_kline WHERE code=? AND {dc}=?", (code, q_date)).fetchone()
            price = row[0] if row else 0

        return _ok(
            code=code,
            date=q_date or date,
            price=price,
            window=window,
            costs=costs,
        )
    except Exception as exc:
        _log.error("api_main_cost failed: %s", exc, exc_info=True)
        return _err(str(exc))


# ---------------------------------------------------------------------------
# 集合竞价看板 · 四大策略选股（首板公式 / 竞价三板斧 / 一进二 / 二进三）
# ---------------------------------------------------------------------------

# 各策略脚本的相对路径、日期参数格式、JSON 产出路径模板
_AUCTION_STRATEGIES = {
    "firstboard": {
        "title": "首板公式 v1",
        "conditions": "纯竞价口径 · 暂行最优配方：竞涨>5% ∧ 竞价价<涨停价(非一字) ∧ 竞昨比≥3% "
                      "∧ 竞>昨高 ∧ 竞价量比≥5 ∧ 昨日涨跌±8% ∧ 近3月涨停基因≥1 ∧ 流通市值20~150亿",
        "script": "analysis/screen_firstboard_auction.py",
        "date_fmt": "%Y%m%d",
        "json_tpl": "paper/firstboard_screen_{d_int}_extra_mcap20-150.json",
        "date_key": "d_int",
        "date_arg": "--date",                 # 命名参数
        "extra_args": ["--extra", "--mcap"],  # 完整 8 条件配方，产出带后缀的 JSON
    },
    "sanbanfu": {
        "title": "竞价三板斧",
        "conditions": "千帆一渡四参数海选：竞涨>2% ∧ 竞价额>1500万 ∧ 流通市值30~1000亿 ∧ "
                      "量比>5（9:25按1分钟口径）；剔ST/次新/北交。仅为9:25静态海选池，非买入名单。",
        "script": "analysis/auction_sanbanfu.py",
        "date_fmt": "%Y-%m-%d",
        "json_tpl": "reports/output/竞价三板斧_{d_int}.json",
        "date_key": "d_int",
        "date_arg": "--date",   # 命名参数
        "extra_args": [],
    },
    "yijin2": {
        "title": "一进二（首板晋级）",
        "conditions": "盘前静态闸：主板10cm ∧ 非ST ∧ 首板额≤5亿 ∧ 命中主线概念（同概念首板≥5只）。"
                      "仅为筛池，竞价确认(gap/量能/图形)需人工判断。",
        "script": "strategies/yijin2/scan.py",
        "date_fmt": "%Y%m%d",
        "json_tpl": "reports/output/yijin2_{d_int}.json",
        "date_key": "d_int",
        "date_arg": None,       # 位置参数
        "extra_args": [],
    },
    "erjin3": {
        "title": "二进三（梯队晋级）",
        "conditions": "海氏战法：T与T-1收盘涨停、连板恰=2、主板10cm、非ST；梯队<5回避、"
                      "二板额>10亿剔除；含首封时间/形态/股东/两融/龙虎榜多维度。",
        "script": "strategies/to3/scan.py",
        "date_fmt": "%Y-%m-%d",
        "json_tpl": "reports/output/to3_{d_dash}.json",
        "date_key": "d_dash",
        "date_arg": None,       # 位置参数
        "extra_args": [],
    },
}


def _strategy_date(date: str, fmt: str) -> str:
    """把 'YYYY-MM-DD' 归一为脚本需要的日期格式。"""
    d = (date or "").strip()
    digits = d.replace("-", "")
    if len(digits) != 8 or not digits.isdigit():
        return ""
    if fmt == "%Y%m%d":
        return digits
    return f"{digits[:4]}-{digits[4:6]}-{digits[6:]}"


# 策略结果内存缓存: "key:digits" -> {"mtime": float, "ts": float, "data": dict}
_STRATEGY_CACHE: dict[str, dict[str, Any]] = {}
_STRATEGY_CACHE_LOCK = threading.Lock()


def _subprocess_kwargs() -> dict:
    """无窗口后端下 spawn 子进程的参数：显式 DEVNULL + CREATE_NO_WINDOW。

    否则子进程会继承无窗口服务的无效 stdin 句柄，Windows 直接以
    0xC0000142 (STATUS_DLL_INIT_FAILED) 退出。
    """
    kw = {"stdin": subprocess.DEVNULL}
    if os.name == "nt":
        kw["creationflags"] = 0x08000000  # CREATE_NO_WINDOW
    return kw


def _read_strategy_result(key: str, cfg: dict, d_dash: str, json_path: Path) -> dict:
    """读 JSON 并映射，带内存缓存（按文件 mtime）。"""
    cache_key = f"{key}:{d_dash}"
    try:
        mtime = json_path.stat().st_mtime
    except OSError:
        mtime = 0.0
    with _STRATEGY_CACHE_LOCK:
        cached = _STRATEGY_CACHE.get(cache_key)
        if cached and cached.get("mtime") == mtime and mtime:
            return cached["data"]
    raw = json.loads(json_path.read_text(encoding="utf-8"))
    data = _map_strategy_result(key, cfg, d_dash, raw)
    with _STRATEGY_CACHE_LOCK:
        _STRATEGY_CACHE[cache_key] = {"mtime": mtime, "ts": time.time(), "data": data}
    return data


def _run_auction_strategy(key: str, date: str, force: bool = False) -> dict:
    """跑单个策略脚本并读 JSON，映射为看板统一结构。force=True 时强制重算。"""
    cfg = _AUCTION_STRATEGIES.get(key)
    if not cfg:
        return {"ok": False, "error": f"未知策略 {key}"}

    # 缺省日期：以 auction 表最新交易日为准
    d_arg = _strategy_date(date, cfg["date_fmt"])
    if not d_arg:
        db = _get_db()
        latest = None
        if db:
            try:
                latest = db.execute(
                    "SELECT date FROM auction ORDER BY date DESC LIMIT 1").fetchone()[0]
            except Exception:
                pass
            finally:
                db.close()
        if not latest:
            return {"ok": False, "error": "无法确定日期（auction 表无数据），请先运行一键全链路或等待 09:25 竞价快照采集"}
        d_arg = _strategy_date(str(latest), cfg["date_fmt"])

    digits = d_arg.replace("-", "")
    d_dash = f"{digits[:4]}-{digits[4:6]}-{digits[6:]}"
    script = _PROJECT_ROOT / cfg["script"]
    if not script.exists():
        return {"ok": False, "error": f"策略脚本不存在: {cfg['script']}"}

    json_rel = cfg["json_tpl"].format(d_int=digits, d_dash=d_dash)
    json_path = _PROJECT_ROOT / json_rel

    # 非强制刷新：优先读已有结果（磁盘+内存缓存），避免重复跑 20s+ 的脚本
    if not force and json_path.exists():
        try:
            data = _read_strategy_result(key, cfg, d_dash, json_path)
            data["cached"] = True
            return data
        except Exception:
            pass  # 读缓存失败则回退重算

    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONPATH"] = str(_PROJECT_ROOT) + (
        os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")

    # 按脚本实际参数形式组装命令：日期用命名参数(--date)或位置参数，另加策略专属参数
    cmd = [sys.executable, "-X", "utf8", str(script)]
    if cfg.get("date_arg"):
        cmd += [cfg["date_arg"], d_arg]
    else:
        cmd.append(d_arg)
    cmd += list(cfg.get("extra_args", []))

    try:
        proc = subprocess.run(
            cmd, cwd=str(_PROJECT_ROOT), env=env, capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=180, **_subprocess_kwargs(),
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "策略脚本执行超时(180s)", "date": d_dash}
    except Exception as exc:
        return {"ok": False, "error": f"策略脚本执行失败: {exc}", "date": d_dash}

    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip()[-600:]
        return {"ok": False, "error": f"策略脚本执行失败(exit={proc.returncode}): {tail}", "date": d_dash}

    if not json_path.exists():
        tail = (proc.stderr or proc.stdout or "")[-500:]
        return {"ok": False, "error": f"策略未产出结果文件: {json_rel}。{tail}", "date": d_dash}

    try:
        data = _read_strategy_result(key, cfg, d_dash, json_path)
        data["cached"] = False
        return data
    except Exception as exc:
        return {"ok": False, "error": f"结果文件解析失败: {exc}", "date": d_dash}


def _map_strategy_result(key: str, cfg: dict, d_dash: str, raw: dict) -> dict:
    """把策略脚本原始 JSON 映射成看板统一结构。"""
    base = {
        "ok": True, "date": d_dash, "strategy": key,
        "title": cfg["title"], "conditions": cfg["conditions"],
        "stats": [], "columns": [], "rows": [], "error": "", "note": "",
    }

    if key == "firstboard":
        rows = raw.get("rows", [])
        base["rows"] = [{
            "code": r.get("code", ""), "name": r.get("name", ""),
            "g": r.get("g"), "vr": r.get("vr"), "vr_now": r.get("vr_now"),
            "aamt": r.get("aamt"), "ychg": r.get("ychg"),
            "limit_gene": r.get("limit_gene"), "mcap_yi": r.get("mcap_yi"),
            "aprice": r.get("aprice"), "pclose": r.get("pclose"),
        } for r in rows]
        base["columns"] = [
            {"key": "code", "label": "代码"}, {"key": "name", "label": "名称"},
            {"key": "g", "label": "竞价%", "num": True},
            {"key": "vr", "label": "竞昨比%", "num": True},
            {"key": "vr_now", "label": "量比", "num": True},
            {"key": "aamt", "label": "竞价额(万)", "num": True},
            {"key": "ychg", "label": "昨日%", "num": True},
            {"key": "limit_gene", "label": "涨停基因", "num": True},
            {"key": "mcap_yi", "label": "市值(亿)", "num": True},
        ]
        base["stats"] = [
            {"label": "最终候选", "value": len(rows), "tone": "red"},
            {"label": "竞价量比闸", "value": "≥5"},
            {"label": "市值区间", "value": "20~150亿"},
        ]

    elif key == "sanbanfu":
        result = raw.get("result", [])
        funnel = raw.get("funnel", {})
        now = datetime.now()
        close_label = "现价%" if d_dash == now.strftime("%Y-%m-%d") and now.hour < 15 else "收盘%"
        base["rows"] = [{
            "code": r.get("code", ""), "name": r.get("name", ""),
            "gain": r.get("gain"), "amt": r.get("amt"),
            "float_yi": r.get("float_yi"), "lb1": r.get("lb1"),
            "lb5": r.get("lb5"), "lb_soft": r.get("lb_soft"), "lb_dev": r.get("lb_dev"),
            "lby": r.get("lby"), "price": r.get("price"),
            "close_gain": r.get("close_gain"), "near_limit": bool(r.get("near_limit")),
        } for r in result]
        base["columns"] = [
            {"key": "code", "label": "代码"}, {"key": "name", "label": "名称"},
            {"key": "gain", "label": "竞涨%", "num": True},
            {"key": "amt", "label": "竞价额(万)", "num": True},
            {"key": "lb_soft", "label": "软件量比", "num": True},
            {"key": "lby", "label": "竞昨比%", "num": True},
            {"key": "price", "label": "竞价价", "num": True},
            {"key": "close_gain", "label": close_label, "num": True},
            {"key": "near_limit", "label": "近一字"},
        ]
        base["stats"] = [
            {"label": "最终候选", "value": len(result), "tone": "red"},
            {"label": "漏斗 全市场→S1→S2→S3→S4",
             "value": f"{funnel.get('universe', '-')}→{funnel.get('s1', '-')}→"
                      f"{funnel.get('s2', '-')}→{funnel.get('s3', '-')}→{funnel.get('s4', '-')}"},
            {"label": "竞价快照", "value": str(raw.get("snapshot", "-"))[:19]},
        ]

    elif key == "yijin2":
        if raw.get("error"):
            base["ok"] = False
            base["error"] = raw["error"]
        rows = raw.get("rows", [])
        base["note"] = raw.get("note", "")  # 含梯队回退提示（如有）
        base["rows"] = [{
            "code": r.get("code", ""), "name": r.get("name", ""),
            "amt_yi": r.get("amt_yi"), "first_seal": r.get("first_seal", ""),
            "open_times": r.get("open_times"), "main_hit": r.get("main_hit", []),
            "price": r.get("price"),
        } for r in rows]
        base["columns"] = [
            {"key": "code", "label": "代码"}, {"key": "name", "label": "名称"},
            {"key": "amt_yi", "label": "首板额(亿)", "num": True},
            {"key": "first_seal", "label": "首封时间"},
            {"key": "open_times", "label": "开板", "num": True},
            {"key": "main_hit", "label": "主线概念"},
        ]
        mc = raw.get("main_concepts", {})
        ld = raw.get("ladder_date", "")
        ladder_fmt = f"{ld[:4]}-{ld[4:6]}-{ld[6:]}" if len(ld) == 8 else "-"
        base["stats"] = [
            {"label": "通过静态闸", "value": len(rows), "tone": "red"},
            {"label": "首板梯队日", "value": ladder_fmt},
            {"label": "主线概念", "value": f"{len(mc)} 个"},
        ]
        base["extra"] = {"main_concepts": mc}

    elif key == "erjin3":
        stocks = raw.get("stocks", [])
        base["rows"] = [{
            "code": s.get("code", ""), "name": s.get("name", ""),
            "close": s.get("close"), "mcap_yi": s.get("mcap_yi"),
            "reason": s.get("reason", ""), "first_shape": s.get("first_shape", ""),
            "seal_p": s.get("seal_p", "") or s.get("seal_t", ""),
            "amt_yi": s.get("amt_yi"), "vol_ratio": s.get("vol_ratio"),
            "flags": s.get("flags", []),
        } for s in stocks]
        base["columns"] = [
            {"key": "code", "label": "代码"}, {"key": "name", "label": "名称"},
            {"key": "close", "label": "收盘价", "num": True},
            {"key": "mcap_yi", "label": "市值(亿)", "num": True},
            {"key": "reason", "label": "题材"},
            {"key": "seal_p", "label": "首封时间"},
            {"key": "first_shape", "label": "形态"},
            {"key": "amt_yi", "label": "二板额(亿)", "num": True},
            {"key": "vol_ratio", "label": "量比", "num": True},
        ]
        base["stats"] = [
            {"label": "硬闸后候选", "value": len(stocks), "tone": "red"},
            {"label": "名额推算", "value": str(raw.get("quota", "-"))},
            {"label": "二板梯队", "value": f"{raw.get('universe_n', '-')} 只池"},
        ]
        base["extra"] = {"themes": raw.get("themes", []), "tier_gate": raw.get("tier_gate")}

    return base


@router.get("/auction/strategy/{key}")
def get_auction_strategy(key: str, date: str = "", force: int = 0) -> dict:
    """集合竞价看板 · 四大策略选股结果。

    key ∈ {firstboard, sanbanfu, yijin2, erjin3}。
    date 为 'YYYY-MM-DD'；缺省取 auction 表最新交易日。force=1 强制重算。
    """
    if key not in _AUCTION_STRATEGIES:
        raise HTTPException(status_code=404, detail=f"未知策略: {key}")
    try:
        result = _run_auction_strategy(key, date, force=bool(force))
        # 三板斧：若当日已有竞价逐笔判定，合并 verdict 到每行，页面直接显示"哪个不行"
        if key == "sanbanfu" and result.get("ok") and result.get("rows"):
            jd = _load_tick_judge(result.get("date", ""))
            if jd:
                vmap = {r["code"]: r for r in jd.get("rows", [])}
                for row in result["rows"]:
                    j = vmap.get(row.get("code"))
                    if j:
                        ev = j.get("evidence") or {}
                        row["verdict"] = j.get("verdict", "")
                        row["judge_signals"] = "、".join(j.get("signals", []))
                        row["narration"] = j.get("narration", "")  # 按博主逻辑的分阶段详细解读
                        row["real_open_pct"] = ev.get("real_open_pct")
                        row["weak_to_strong"] = j.get("weak_to_strong", False)  # 弱转强维度(前日烂板+今高开>3%)
                        row["w2s_reason"] = j.get("w2s_reason", "")
                        # 红绿柱三段（手）供前端画迷你柱：正=红买盘排队，负=绿卖压
                        row["um_pre"] = ev.get("u_pre_avg")
                        row["um_post"] = ev.get("u_post_avg")
                        row["um_tail"] = ev.get("u_tail_avg")
                        row["um_last"] = ev.get("u_last")
                # 判定/理由列插到"名称"之后（红绿柱迷你条已取消，完整图在展开面板里）
                cols = result.get("columns", [])
                if cols and not any(c.get("key") == "verdict" for c in cols):
                    idx = next((i for i, c in enumerate(cols) if c.get("key") == "name"), -1)
                    cols[idx + 1:idx + 1] = [
                        {"key": "verdict", "label": "竞价判定"},
                        {"key": "judge_signals", "label": "判断理由"},
                    ]
                    result["judge_counts"] = jd.get("counts", {})
            # 第二板斧：日K空间/压力位/套牢盘（红=面临压力,绿=上方有空间）
            ks = _load_kline_space(result.get("date", ""))
            if ks:
                kmap = {r["code"]: r for r in ks}
                for row in result["rows"]:
                    k = kmap.get(row.get("code"))
                    if k:
                        row["space_verdict"] = k.get("verdict", "")
                        row["space_flags"] = "、".join(k.get("flags") or [])
                        row["space_binding"] = k.get("binding")
                        row["space_profit"] = k.get("profit_ratio")
                        row["space_zs"] = k.get("zs_status")
                cols2 = result.get("columns", [])
                if cols2 and not any(c.get("key") == "space_verdict" for c in cols2):
                    idx2 = next((i for i, c in enumerate(cols2) if c.get("key") == "judge_signals"), -1)
                    cols2.insert(idx2 + 1, {"key": "space_verdict", "label": "日K空间"})
            # 综合排序：一字(near_limit,买不进)最后 → 日K空间(压力/套牢盘) → 竞价判定 → 竞涨降序
            # 一字=实际不可操作，最高优先级往后压；空间绿(有空间)→黄→红(面临压力)；判定干净→瑕疵→排除
            v_order = {"干净": 0, "瑕疵": 1, "排除": 2, "数据缺失": 3}
            s_order = {"绿": 0, "黄": 1, "红": 2}
            def _sort_key(r):
                one_word = 1 if r.get("near_limit") else 0   # 一字往后
                s = s_order.get(r.get("space_verdict"), 3)
                v = v_order.get(r.get("verdict"), 3)
                gain = r.get("gain")
                gain = -(float(gain) if isinstance(gain, (int, float)) else 0)
                return (one_word, s, v, gain)
            result["rows"].sort(key=_sort_key)
        return result
    except Exception as exc:
        _log.error("auction strategy %s failed: %s", key, exc, exc_info=True)
        return _err(str(exc))


def _load_tick_judge(date_dash: str) -> dict | None:
    """读取竞价逐笔判定结果 JSON（analysis/auction_tick_judge.py 产出）。"""
    if not date_dash:
        return None
    p = _PROJECT_ROOT / "reports" / "output" / f"竞价判定_{date_dash.replace('-', '')}.json"
    try:
        if p.exists():
            return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        pass
    return None


def _load_kline_space(date_dash: str) -> list | None:
    """读取第二板斧日K空间判定（analysis/auction_kline_space.py 产出）。"""
    if not date_dash:
        return None
    p = _PROJECT_ROOT / "reports" / "output" / f"竞价三板斧_日K空间_{date_dash.replace('-', '')}.json"
    try:
        if p.exists():
            d = json.loads(p.read_text(encoding="utf-8"))
            return d.get("rows") if isinstance(d, dict) else d
    except Exception:
        pass
    return None


@router.get("/auction/tick-judge")
def get_tick_judge(date: str = "") -> dict:
    """竞价 9:15-9:25 逐笔判定：从候选里甄别哪个不行（含红绿柱证据）。"""
    try:
        jd = _load_tick_judge(date)
        if not jd:
            return _err("当日无竞价判定结果，请先运行 analysis/auction_tick_judge.py",
                        date=date, rows=[], counts={})
        return _ok(**jd)
    except Exception as exc:
        _log.error("tick-judge failed: %s", exc, exc_info=True)
        return _err(str(exc))


@router.get("/auction/tick-judge/detail")
def get_tick_judge_detail(date: str = "", code: str = "") -> dict:
    """单票竞价红绿柱完整曲线：返回 9:15-9:25 每条快照的价/匹配量/未匹配量。"""
    import sqlite3 as _sq
    if not date or not code:
        return _err("缺少 date 或 code", points=[])
    try:
        from utils.config import DB_PATH as _DB
        conn = _sq.connect(_DB)
        rows = conn.execute(
            'SELECT ts, price, matched, unmatched FROM auction_unmatched '
            'WHERE date=? AND code=? ORDER BY ts', (date, code)).fetchall()
        conn.close()
        points = [{"ts": r[0], "price": r[1], "matched": r[2], "unmatched": r[3]}
                  for r in rows]
        return _ok(date=date, code=code, points=points)
    except Exception as exc:
        _log.error("tick-judge detail failed: %s", exc, exc_info=True)
        return _err(str(exc), points=[])


@router.post("/auction/pipeline")
def run_auction_pipeline(date: str = "") -> dict:
    """集合竞价看板 · 手动触发竞价全链路（替代原定时自动化 9:26）。

    依次：① 当日竞价快照采集（已有则跳过）② 三板斧海选候选池
    ③ 候选池个股 9:15–9:25 逐笔落库。返回 auction_rows/sanbanfu_n/tick_n/skipped。
    三步由 data.auction_collector.run_pipeline 同步执行；幂等，可重复点击。
    """
    try:
        from data.auction_collector import run_pipeline
        d = _strategy_date(date, "%Y-%m-%d") or None  # 空串→None→脚本取当天
        result = run_pipeline(d)

        # 采集完逐笔/红绿柱后，生成「竞价判定」JSON（每只票 9:15-25 逐阶段判断描述）。
        # 该判定文件是三板斧表格 verdict / 判断理由 / narration 的来源，
        # 不在 run_pipeline 内，需单独跑 analysis/auction_tick_judge.py。
        judge_date = d or datetime.now().strftime("%Y-%m-%d")
        judge_path = _PROJECT_ROOT / "reports" / "output" / f"竞价判定_{judge_date.replace('-', '')}.json"
        # 09:27 抢跑时逐笔尚未落库，判定文件会整批写成「数据缺失」并被缓存；
        # 逐笔落地后必须重跑，否则看板一直显示数据缺失。
        need_judge = True
        if judge_path.exists():
            try:
                old = json.loads(judge_path.read_text(encoding="utf-8"))
                need_judge = any(r.get("verdict") == "数据缺失" for r in old.get("rows", []))
            except Exception:
                need_judge = True
        if need_judge:
            try:
                script = _PROJECT_ROOT / "analysis" / "auction_tick_judge.py"
                env = os.environ.copy()
                env["PYTHONIOENCODING"] = "utf-8"
                env["PYTHONPATH"] = str(_PROJECT_ROOT) + (
                    os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
                cmd = [sys.executable, "-X", "utf8", str(script), "--date", judge_date]
                cp = subprocess.run(cmd, cwd=str(_PROJECT_ROOT), env=env,
                                    capture_output=True, text=True, encoding="utf-8",
                                    errors="replace", timeout=120, **_subprocess_kwargs())
                result["judge_n"] = 1 if judge_path.exists() else 0
                if cp.returncode != 0:
                    _log.warning("tick judge script failed: %s", (cp.stderr or "")[-400:])
                    result.setdefault("skipped", []).append("judge_failed")
            except Exception as je:
                _log.warning("tick judge gen failed: %s", je)
                result.setdefault("skipped", []).append("judge_exception")
        else:
            result["judge_n"] = 1 if judge_path.exists() else 0
        return _ok(**result)
    except Exception as exc:
        _log.error("auction pipeline failed: %s", exc, exc_info=True)
        return _err(str(exc))


@router.get("/auction/tick-judge/llm")
def get_tick_judge_llm(date: str = "") -> dict:
    """读三板斧候选逐只 LLM 竞价分析缓存（analysis/tgb_llm_auction_analysis.py 产出）。"""
    try:
        d = _strategy_date(date, "%Y-%m-%d")
        if not d:
            return _err("缺少日期")
        p = _PROJECT_ROOT / "reports" / "output" / f"竞价判定LLM_{d.replace('-', '')}.json"
        if not p.exists():
            return _err("当日尚无 LLM 分析缓存，请点「LLM分析」生成", rows=[])
        data = json.loads(p.read_text(encoding="utf-8"))
        return _ok(**data)
    except Exception as exc:
        _log.error("tick-judge llm read failed: %s", exc, exc_info=True)
        return _err(str(exc))


@router.get("/tech-watch/pool")
def get_tech_watch_pool() -> dict:
    """读取技术指标监控池（服务端权威源）。

    来源 file = paper/tech_monitor_pool.json（页面加/删股票写入）；
    来源 holdings = 该文件不存在，回退前端持仓表 category=holding。
    """
    try:
        from analysis.tech_pool import holding_codes, load_pool, resolve_pool
        codes, source = resolve_pool()
        return _ok(codes=codes, source=source, holdings=holding_codes(),
                   file_exists=(_PAPER_DIR / "tech_monitor_pool.json").exists())
    except Exception as exc:
        _log.error("tech-watch pool read failed: %s", exc, exc_info=True)
        return _err(str(exc), codes=[])


@router.post("/tech-watch/pool")
def set_tech_watch_pool(data: dict) -> dict:
    """写入技术指标监控池（页面加/删股票时调用），写后即成为权威源。"""
    try:
        from analysis.tech_pool import save_pool
        raw = data.get("codes")
        if not isinstance(raw, list):
            return _err("codes 必须是数组", codes=[])
        codes = save_pool(raw)
        return _ok(codes=codes, source="file")
    except Exception as exc:
        _log.error("tech-watch pool write failed: %s", exc, exc_info=True)
        return _err(str(exc), codes=[])


def _alert_code(a: dict) -> str:
    """取告警所属代码：优先 code 字段，缺失时从 key 前缀还原。"""
    c = str(a.get("code") or "").strip()
    if c:
        return c
    key = str(a.get("key") or "")
    return key.split("|")[0] if key else ""


_SELL_MSG_RE = re.compile(r"【卖出(?:·([^】]+))?】(.*)")


def _normalize_sell_alert(a: dict) -> None:
    """tech_monitor 写入的卖出告警只有 msg，反解 label/action/detail 供前端展示。"""
    m = _SELL_MSG_RE.search(str(a.get("msg", "")))
    if not m:
        return
    sig = m.group(1) or ""
    if not a.get("label"):
        a["label"] = sig or "分时卖点"
    if not a.get("signal"):
        a["signal"] = sig
    rest = (m.group(2) or "").strip()
    action, detail = rest, ""
    if "：" in rest:
        action, detail = rest.split("：", 1)
    if not a.get("action"):
        a["action"] = action.strip()
    if not a.get("detail"):
        a["detail"] = detail.strip()
    if a.get("side") is None:
        a["side"] = -1


@router.get("/tech-watch/alerts")
def get_tech_watch_alerts(since_id: str = "", limit: int = 50) -> dict:
    """读取技术指标监控告警 + 做T事件信号，供前端轮询 toast。

    只下发监控池内的个股：池外个股（历史遗留的模拟盘脏数据等）不再提示。
    """
    try:
        from analysis.tech_pool import resolve_pool
        pool, src = resolve_pool()
        allowed = set(pool)
        p = _PAPER_DIR / "tech_watch_alerts.json"
        data = _read_json(p)
        alerts = data.get("alerts", []) if isinstance(data, dict) else []
        if not isinstance(alerts, list):
            alerts = []
        # 做T事件信号写独立文件，避免与告警进程互相覆盖；在此合并供前端统一消费
        tp = _PAPER_DIR / "t0_signal_alerts.json"
        td = _read_json(tp)
        t_alerts = td.get("alerts", []) if isinstance(td, dict) else []
        if isinstance(t_alerts, list):
            alerts = sorted(alerts + t_alerts, key=lambda a: str(a.get("ts", "")))
        # 池非�?-> 只留池内；池文件存在但被清空(source=file) -> 一条都不下�?
        if allowed or src == "file":
            alerts = [a for a in alerts if _alert_code(a) in allowed]
        # 盘中止盈止损信号（intraday_watch.py）合并进告警流，保证前端可见
        iw_p = _PAPER_DIR / "intraday_watch_alerts.json"
        iw = _read_json(iw_p)
        iw_alerts = iw.get("alerts", []) if isinstance(iw, dict) else []
        if isinstance(iw_alerts, list):
            norm_iw = []
            for a in iw_alerts:
                if not isinstance(a, dict):
                    continue
                lvl = str(a.get("level", ""))
                level = "high" if lvl in ("止损", "止盈") else "mid"
                ts = str(a.get("time") or a.get("ts") or "")
                name = str(a.get("name") or "")
                code = str(a.get("code") or "")
                raw_msg = str(a.get("msg") or f"{lvl} {a.get('grade','')}")
                prefix = f"{name}({code}) " if (name or code) else ""
                msg = raw_msg if (name and name in raw_msg) or (code and code in raw_msg) else (prefix + raw_msg)
                norm_iw.append({
                    "id": str(a.get("id") or f"iw|{a.get('code','')}|{a.get('tier','')}|{ts}"),
                    "ts": ts,
                    "key": f"{a.get('code','')}|{a.get('tier','')}|{ts[:10]}",
                    "level": level,
                    "msg": msg,
                    "code": str(a.get("code") or ""),
                    "side": -1 if lvl == "止损" else (1 if lvl == "止盈" else 0),
                    "price": a.get("price"),
                    "name": a.get("name"),
                    "grade": a.get("grade"),
                    "tier": a.get("tier"),
                })
            if allowed or src == "file":
                norm_iw = [a for a in norm_iw if _alert_code(a) in allowed]
            alerts = sorted(alerts + norm_iw, key=lambda x: str(x.get("ts", "")))
        # 分时卖点告警（analysis/sell_watch.py）独立文件，合并进告警流供前端统一消费
        sw_p = _PAPER_DIR / "sell_watch_alerts.json"
        sw = _read_json(sw_p)
        sw_alerts = sw.get("alerts", []) if isinstance(sw, dict) else []
        if isinstance(sw_alerts, list):
            norm_sw = []
            for a in sw_alerts:
                if not isinstance(a, dict):
                    continue
                lvl = str(a.get("level", ""))
                level = "high" if lvl == "confirm" else "mid"
                ts = str(a.get("ts", ""))
                code = str(a.get("code", ""))
                name = str(a.get("name", ""))
                signal = str(a.get("signal", ""))
                label = str(a.get("label") or signal)
                detail = str(a.get("detail", ""))
                action = str(a.get("action", ""))
                msg = f"{name}({code}) 【卖出·{label}】{action}：{detail}"
                # 与技术告警同口径：池外个股不下发（sell_watch 本身以池为源，这里做兜底）
                if allowed and code not in allowed:
                    continue
                norm_sw.append({
                    "id": str(a.get("id") or f"sw|{code}|{signal}|{ts}"),
                    "ts": ts,
                    "key": f"{code}|sell|{signal}|{ts[:10]}",
                    "level": level,
                    "msg": msg,
                    "code": code,
                    "side": -1,          # 卖出向，偏空
                    "price": a.get("price"),
                    "name": name,
                    "signal": signal,
                    "label": label,
                    "action": action,
                    "detail": detail,
                })
            alerts = sorted(alerts + norm_sw, key=lambda x: str(x.get("ts", "")))
        # 统一补全卖出告警展示字段（tech_monitor 写入的只有 msg）
        for a in alerts:
            if isinstance(a, dict) and "【卖出" in str(a.get("msg", "")):
                _normalize_sell_alert(a)
        # 同一 key 只保留最新一条，避免盘中重复告警挤掉其它信号
        latest_by_key: dict[str, dict] = {}
        no_key: list[dict] = []
        for a in sorted((x for x in alerts if isinstance(x, dict)),
                        key=lambda x: str(x.get("ts", ""))):
            k = str(a.get("key") or "")
            if k:
                latest_by_key[k] = a
            else:
                no_key.append(a)
        alerts = sorted(no_key + list(latest_by_key.values()),
                        key=lambda x: str(x.get("ts", "")))
        if since_id:
            matched = False
            for i, a in enumerate(alerts):
                if str(a.get("id", "")) == since_id:
                    alerts = alerts[i + 1:]
                    matched = True
                    break
            if not matched and alerts:
                # since_id 已失效：同 key 被新告警替换（latest_by_key 只留最新一条），
                # 或被 append_alert_file 的 200 条滚动上限挤出文件。
                # 此处绝不能回退成全量，否则前端会一次性重播全部历史告警；
                # 只回最新一条，让前端把 lastId 校准到最新位置。
                alerts = alerts[-1:]
        limit = max(1, min(int(limit or 50), 200))
        # 保留今日盘中止盈止损/分时卖点信号可见：若被窗口挤出则补入，再整体按时间排序
        today = datetime.now().strftime("%Y-%m-%d")
        keep_ids = {
            str(a.get("id")) for a in alerts
            if str(a.get("ts", "")).startswith(today) and (
                str(a.get("id", "")).startswith(("iw|", "sw|"))
                or a.get("tier")
                or "|sell|" in str(a.get("key", ""))
            )
        }
        tail = alerts[-limit:]
        tail_ids = {str(a.get("id")) for a in tail}
        missing = [a for a in alerts if str(a.get("id")) in keep_ids and str(a.get("id")) not in tail_ids]
        merged = sorted(tail + missing, key=lambda x: str(x.get("ts", "")))
        return _ok(alerts=merged[-max(limit, len(missing) + 8):], updated_at=(data.get("updated_at") if isinstance(data, dict) else ""),
                   pool=pool, is_live=bool(_wb_session().get("is_live")))
    except Exception as exc:
        _log.error("tech-watch alerts failed: %s", exc, exc_info=True)
        return _err(str(exc), alerts=[])


@router.get("/tech-watch/scheduler/status")
def get_tech_watch_scheduler_status() -> dict:
    """后端内置技术告警调度器运行状态（是否启用/运行/最近一轮）。"""
    try:
        from src.api.tech_alert_scheduler import get_tech_alert_scheduler_status

        return _ok(**get_tech_alert_scheduler_status())
    except Exception as exc:
        _log.error("tech-watch scheduler status failed: %s", exc, exc_info=True)
        return _err(str(exc))


@router.post("/auction/tick-judge/llm/run")
def run_tick_judge_llm(date: str = "") -> dict:
    """触发三板斧候选逐只 LLM 竞价分析（点按钮才跑，缓存已有则跳过）。"""
    try:
        d = _strategy_date(date, "%Y-%m-%d") or datetime.now().strftime("%Y-%m-%d")
        judge_p = _PROJECT_ROOT / "reports" / "output" / f"竞价判定_{d.replace('-', '')}.json"
        if not judge_p.exists():
            return _err("当日无竞价判定数据，请先点「重新计算」采集选池快照")
        script = _PROJECT_ROOT / "analysis" / "tgb_llm_auction_analysis.py"
        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUNBUFFERED"] = "1"
        env["PYTHONPATH"] = str(_PROJECT_ROOT) + (
            os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
        cmd = [sys.executable, "-X", "utf8", str(script), "--date", d]
        cp = subprocess.run(cmd, cwd=str(_PROJECT_ROOT), env=env, capture_output=True, text=True,
                            encoding="utf-8", errors="replace", timeout=300, **_subprocess_kwargs())
        out_p = _PROJECT_ROOT / "reports" / "output" / f"竞价判定LLM_{d.replace('-', '')}.json"
        if cp.returncode != 0 or not out_p.exists():
            tail = (cp.stderr or cp.stdout or "").strip()[-600:]
            return _err(f"LLM 分析失败: {tail}")
        data = json.loads(out_p.read_text(encoding="utf-8"))
        return _ok(**data)
    except subprocess.TimeoutExpired:
        return _err("LLM 分析超时(300s)")
    except Exception as exc:
        _log.error("tick-judge llm run failed: %s", exc, exc_info=True)
        return _err(str(exc))


# ---------------------------------------------------------------------------
# 盘中实时层
#
# 工作台要在盘中看的是「此刻」的盘面，而不是昨天收盘后的静态快照。这一层做三件事：
#   1. session   —— 判定当前处于哪个交易时段，数据是盘中实时还是收盘快照；
#   2. live      —— 腾讯实时快照（现价 / 分时均价 VWAP / 量比 / 振幅 / 换手 / 行情时间戳）；
#   3. intraday  —— 用实时价替换（或追加）收盘价序列末端后重算 MA/RSI，
#                   这就是「盘中均线」：盘中价格一动，均线/RSI 跟着动，
#                   而不是像收盘口径那样一直卡在昨天的收盘价上。
# ---------------------------------------------------------------------------

# (起始分钟, 结束分钟, 中文名, phase_key, 是否盘中实时)
_WB_SESSION_PHASES: tuple[tuple[int, int, str, str, bool], ...] = (
    (0, 9 * 60 + 15, "盘前", "pre", False),
    (9 * 60 + 15, 9 * 60 + 25, "集合竞价", "auction", True),
    (9 * 60 + 25, 9 * 60 + 30, "集合竞价撮合", "auction", True),
    (9 * 60 + 30, 11 * 60 + 30, "早盘", "morning", True),
    (11 * 60 + 30, 13 * 60, "午间休市", "lunch", False),
    (13 * 60, 15 * 60, "午盘", "afternoon", True),
    (15 * 60, 24 * 60, "盘后", "post", False),
)


def _wb_session(now: datetime | None = None) -> dict:
    """判定当前处于 A 股哪个时段 —— 工作台据此标注数据是盘中实时还是收盘快照。"""
    now = now or datetime.now()
    minutes = now.hour * 60 + now.minute
    try:
        from data.trading_calendar import is_trading_day
        trading_day = bool(is_trading_day(now))
    except Exception:  # noqa: BLE001
        trading_day = now.weekday() < 5

    if not trading_day:
        phase, key, live = "非交易日", "closed", False
    else:
        phase, key, live = "盘后", "post", False
        for lo, hi, name, phase_key, is_live in _WB_SESSION_PHASES:
            if lo <= minutes < hi:
                phase, key, live = name, phase_key, is_live
                break

    return {
        "phase": phase,
        "phase_key": key,
        "is_live": live,
        # is_intraday：现在是**盘中**吗（集合竞价/早盘/午间休市/午盘）
        # —— 决定页面能不能用盘中口径。盘前("pre")不算：那时报价还是上一交易日收盘。
        "is_intraday": key in ("auction", "morning", "lunch", "afternoon"),
        "is_trading_day": trading_day,
        "clock": now.strftime("%H:%M:%S"),
        "date": now.strftime("%Y-%m-%d"),
        # 前端轮询频率：盘中 10s，盘后/休市 60s（收盘后没必要每秒拉一次）
        "poll_ms": 10000 if live else 60000,
        "hint": {
            "pre": "开盘前：报价为上一交易日收盘价，均线为收盘口径（已隐藏）",
            "auction": "竞价中：9:25 撮合价即为实时价，均线按盘中口径计算",
            "morning": "早盘：报价 / 均线 / 成交额榜均为盘中实时",
            "lunch": "午间休市：盘中最后快照",
            "afternoon": "午盘：报价 / 均线 / 成交额榜均为盘中实时",
            "post": "盘后：当日收盘快照，非交易时段不会变动",
            "closed": "非交易日：显示最近一个交易日的数据",
        }.get(key, ""),
    }


_wb_live_cache: dict | None = None
_wb_live_cache_time: float = 0.0
_WB_LIVE_TTL = 8  # 秒 —— 盘中自选池快照


def _wb_live_quotes(codes: list[str]) -> dict[str, dict]:
    """腾讯实时快照（一次批量请求），返回 {code: 盘中字段}。"""
    if not codes:
        return {}
    global _wb_live_cache, _wb_live_cache_time
    key = tuple(sorted(codes))
    now = time.time()
    if (
        _wb_live_cache is not None
        and _wb_live_cache.get("key") == key
        and now - _wb_live_cache_time < _WB_LIVE_TTL
    ):
        return _wb_live_cache["data"]
    from data.tencent_quotes import fetch_detail

    data = fetch_detail(list(codes))
    _wb_live_cache = {"key": key, "data": data}
    _wb_live_cache_time = now
    return data


_wb_intraday_cache: dict | None = None
_wb_intraday_cache_time: float = 0.0
_WB_INTRADAY_TTL = 60  # 秒 —— 分时每分钟才走一根，60s 缓存足够


def _wb_fetch_minute_series(code: str) -> dict | None:
    """拉一只票的当日 1 分钟分时（腾讯 minute/query）。

    返回 ``{"date", "prev_close", "rev", "bars"}``，bars 每项：
      - ``t`` HH:MM
      - ``p`` 该分钟价格
      - ``v`` 该分钟成交量（手）—— 腾讯给的是累计量，这里做差分
      - ``a`` 分时均价 —— 累计额 /(累计量×100)

    ``rev`` 是数据指纹（日期+根数+末根时间/价/量），前端据此判断分时是否真的变了，
    避免每轮轮询都重建图表。
    """
    import requests

    try:
        r = requests.get(
            "https://web.ifzq.gtimg.cn/appstock/app/minute/query",
            params={"code": code},
            headers={"User-Agent": "Mozilla/5.0"},
            timeout=12,
        )
        j = r.json()
        node = (j.get("data") or {}).get(code) or {}
        md = node.get("data") or {}
        rows = md.get("data") or []
        if not rows:
            return None

        # 前收盘：qt 数组与 qt.gtimg.cn 同构，v[4] = 昨收
        prev_close = None
        qt = node.get("qt") or {}
        arr = qt.get(code) if isinstance(qt, dict) else None
        if isinstance(arr, list) and len(arr) > 5:
            try:
                prev_close = float(arr[4])
            except (TypeError, ValueError):
                prev_close = None

        bars: list[dict] = []
        prev_cum_vol = 0.0
        for line in rows:
            parts = line.split()
            if len(parts) < 4:
                continue
            hhmm = parts[0]
            # 只取连续竞价时段：腾讯接口还会返回 15:06~15:30 的盘后固定价格交易段，
            # 那段不在分时图坐标轴（09:30~15:00）内，保留会把右侧挤成一列。
            if hhmm > "1500":
                continue
            try:
                px = float(parts[1])
                cum_vol = float(parts[2])
                cum_amt = float(parts[3])
            except ValueError:
                continue
            if px <= 0:
                continue
            vol = max(0.0, cum_vol - prev_cum_vol)
            prev_cum_vol = cum_vol
            avg = cum_amt / (cum_vol * 100) if cum_vol > 0 else px
            bars.append(
                {
                    "t": f"{hhmm[:2]}:{hhmm[2:4]}",
                    "p": round(px, 3),
                    "v": int(vol),
                    "a": round(avg, 3),
                }
            )
        if not bars:
            return None

        date = md.get("date") or ""
        last = bars[-1]
        return {
            "date": date,
            "prev_close": prev_close,
            "bars": bars,
            "rev": f"{date}|{len(bars)}|{last['t']}|{last['p']}|{last['v']}",
        }
    except Exception:
        return None


def _wb_fetch_intraday_series(codes: list[str]) -> dict:
    """批量拉当日分时（并发），返回 {code: series}。60s 缓存。"""
    if not codes:
        return {}
    global _wb_intraday_cache, _wb_intraday_cache_time
    key = tuple(sorted(codes))
    now = time.time()
    if (
        _wb_intraday_cache is not None
        and _wb_intraday_cache.get("key") == key
        and now - _wb_intraday_cache_time < _WB_INTRADAY_TTL
    ):
        return _wb_intraday_cache["data"]

    from concurrent.futures import ThreadPoolExecutor

    out: dict = {}
    workers = min(6, max(1, len(codes)))
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(_wb_fetch_minute_series, c): c for c in codes}
        for fut, c in futs.items():
            try:
                r = fut.result()
            except Exception:
                r = None
            if r:
                out[c] = r

    _wb_intraday_cache = {"key": key, "data": out}
    _wb_intraday_cache_time = now
    return out


def _compute_intraday_indicators(
    codes: list[str], quotes: dict[str, dict] | None = None
) -> dict:
    """盘中口径技术指标（MA5/10/20/60 + RSI14 + 盘中字段）。

    与 ``_compute_indicators_for_codes``（收盘口径）的区别，也是本函数存在的唯一理由：
      - 收盘口径：MA/RSI 只用 daily_kline 的收盘价 → 盘中价格变化时指标纹丝不动，
        看到的其实全是「昨天收盘」的信号；
      - 盘中口径：用实时价替换序列末端的收盘价（今日未入库则追加）再算 →
        均线与 RSI 随盘中价格实时移动。
    另外补齐只有盘中才有意义的字段：分时均价 VWAP、量比、振幅、换手、成交额、行情时间戳。

    ⚠️ 拿不到当日实时报价时（盘前 / 盘后 / 非交易日），`basis` 会退化成 ``close``，
       此时 MA/RSI 就是**收盘定稿的日线指标** —— 属于盘后才有的数据，
       按盯盘页纪律**不下发**（置 None），前端显示「—」。
    """
    out: dict = {}
    if not codes:
        return out
    if quotes is None:
        quotes = _wb_live_quotes(list(codes))
    db = _get_db()
    if db is None:
        return out
    try:
        cur = db.cursor()
        cols = {r[1] for r in cur.execute("PRAGMA table_info(daily_kline)").fetchall()}
        date_col = "trade_date" if "trade_date" in cols else "date"
        today = datetime.now().strftime("%Y%m%d")

        for code in codes:
            try:
                cur.execute(
                    f"SELECT {date_col}, close FROM daily_kline "
                    f"WHERE code = ? ORDER BY {date_col} DESC LIMIT 80",
                    (code,),
                )
                rows = cur.fetchall()
                if not rows:
                    continue
                q = quotes.get(code) or {}
                price = float(q.get("price") or 0)
                prev_close = float(q.get("prev_close") or 0)
                quote_time = str(q.get("quote_time") or "")      # YYYYMMDDHHMMSS
                quote_date = quote_time[:8]
                live_today = bool(quote_date) and quote_date == today

                series = [float(r[1]) for r in reversed(rows) if r[1]]
                last_date = str(rows[0][0])
                basis = "close"            # 收盘口径（未拿到今日实时价）
                if price > 0 and live_today:
                    if last_date == today:
                        series[-1] = price       # 今日已入库 → 用实时价覆盖收盘价
                    else:
                        series.append(price)      # 今日未入库 → 追加实时价
                    basis = "intraday"

                def _ma(data: list, n: int) -> float | None:
                    if len(data) < n:
                        return None
                    return sum(data[-n:]) / n

                def _rsi(data: list, n: int = 14) -> float | None:
                    if len(data) < n + 1:
                        return None
                    gains, losses = [], []
                    for i in range(-n, 0):
                        diff = data[i] - data[i - 1]
                        gains.append(max(diff, 0))
                        losses.append(max(-diff, 0))
                    avg_gain = sum(gains) / n
                    avg_loss = sum(losses) / n
                    if avg_loss == 0:
                        return 100.0
                    rs = avg_gain / avg_loss
                    return round(100 - 100 / (1 + rs), 2)

                # 盘中字段
                amount_wan = float(q.get("amount") or 0)     # 成交额（万元）
                volume_lot = float(q.get("volume") or 0)     # 成交量（手）
                vwap = None
                if amount_wan > 0 and volume_lot > 0:
                    vwap = round(amount_wan * 1e4 / (volume_lot * 100), 3)
                high = float(q.get("high") or 0)
                low = float(q.get("low") or 0)
                amplitude = (
                    round((high - low) / prev_close * 100, 2)
                    if high > 0 and low > 0 and prev_close > 0 else None
                )
                price_pos = (
                    round((price - low) / (high - low) * 100, 1)
                    if high > low and price > 0 else None
                )
                price_vs_vwap = (
                    round((price / vwap - 1) * 100, 2) if vwap and price else None
                )

                out[code] = {
                    "ma5": _ma(series, 5) if basis == "intraday" else None,
                    "ma10": _ma(series, 10) if basis == "intraday" else None,
                    "ma20": _ma(series, 20) if basis == "intraday" else None,
                    "ma60": _ma(series, 60) if basis == "intraday" else None,
                    "rsi14": _rsi(series) if basis == "intraday" else None,
                    "basis": basis,                 # intraday=盘中口径 / close=收盘口径
                    "live": live_today,
                    "price": price or None,
                    "prev_close": prev_close or None,
                    "open": float(q.get("open") or 0) or None,
                    "high": high or None,
                    "low": low or None,
                    "vwap": vwap,
                    "price_vs_vwap": price_vs_vwap,
                    "volume_ratio": q.get("volume_ratio") or None,
                    "amount": amount_wan or None,          # 万元
                    "turnover": q.get("turnover") or None,  # 换手率 %
                    "amplitude": amplitude,
                    "price_pos": price_pos,                # 现价在当日高低区间的位置 %
                    "quote_time": quote_time,
                }
            except Exception as exc:  # noqa: BLE001
                _log.warning("intraday indicator failed for %s: %s", code, exc)
                continue
    finally:
        db.close()
    return out


# ---------------------------------------------------------------------------
# 工作台聚合接口
#
# 设计要点：
# 1. 一次请求返回工作台所有面板数据，前端无需为每个面板单独轮询（省 7~8 次请求）。
# 2. 每个子源独立 try/except 降级 —— 任一数据源失败只让该面板显示"暂不可用"，
#    不影响其余面板返回。单个子源失败会在其 payload 里带 error 字段说明原因。
# 3. 子源之间做数据复用：自选池代码只取一次，价格/异动/告警共用同一份 codes。
# 4. **后台常驻刷新**：一次完整聚合要串 7 次东财涨停池接口（东财全局限速 1.5s/次）
#    + 一次全市场腾讯快照（~3s），冷启动接近 20s。放在请求路径上会让盯盘页面等半天，
#    所以改成后台守护线程持续刷新，HTTP 接口只读缓存 → 恒定毫秒级返回。
# 5. **口径纪律**：盯盘页只放"盘中口径"数据。凡是收盘才定稿、盘中拿不到的
#    日频指标（MA/RSI 收盘口径、已平仓历史等）一律不下发，见各子源注释。
# ---------------------------------------------------------------------------


def _wb_fetch_ladder() -> dict:
    """昨日涨停梯队 · 今日晋级（盯盘口径）。

    ⚠️ 为什么不能直接用 `analysis.vibe.live_emotion.ladder_live()`：
       它按「今天」取池，而东财涨停池对**非交易日**的请求返回的是**最近交易日的池**
       （实测请求 20261219 拿到 20261218 的 50 家）。于是非交易日就成了
       「昨日池 vs 同一池」自比 → 晋级率恒 100%、炸板恒 0、中位涨幅恒 10.01%，
       全是假信号（曾直接摆在盯盘页上）。
       这里先把**目标交易日 T** 解析出来，再用 T-1 的池比 T 的池。

    返回里带 `target_date` / `prev_date` / `is_today` / `basis`，
    前端据此显示"这是今天的盘中"还是"这是上一场的收盘定稿"。
    """
    import statistics

    target, target_pool = _wb_resolve_session_pool()
    if not target:
        return {"available": False, "reason": "取不到涨停池"}
    prev_day = _wb_prev_trade_day(target)
    if not prev_day:
        return {"available": False, "reason": "取不到上一交易日"}
    prev_pool = _em_zt_pool("getTopicZTPool", prev_day.strftime("%Y%m%d"), "fbt:asc")
    if not prev_pool:
        return {"available": False, "target_date": target.strftime("%Y-%m-%d"),
                "prev_date": prev_day.strftime("%Y-%m-%d"),
                "reason": "上一交易日无涨停池（东财仅保留约一个月）"}
    zb_pool = _em_zt_pool("getTopicZBPool", target.strftime("%Y%m%d"), "fbt:asc")
    zt_codes = {str(p.get("c")) for p in target_pool}
    zb_codes = {str(p.get("c")) for p in zb_pool}

    from analysis.vibe.emotion_metrics import batch_pct

    pcts = batch_pct([str(p.get("c")) for p in prev_pool])

    stocks: list[dict] = []
    for p in prev_pool:
        raw = str(p.get("c") or "")
        try:
            boards = int(p.get("lbc") or 1)
        except (TypeError, ValueError):
            boards = 1
        if raw in zt_codes:
            status = "promoted"
        elif raw in zb_codes:
            status = "broken"
        else:
            status = "pending"
        pct = pcts.get(raw[-6:])
        stocks.append({
            "code": raw[-6:],
            "name": str(p.get("n") or ""),
            "sector": str(p.get("hybk") or ""),
            "boards": boards,
            "pct": round(pct, 2) if pct is not None else None,
            "status": status,
        })

    by_board: dict[int, list[dict]] = {}
    for s in stocks:
        by_board.setdefault(s["boards"], []).append(s)
    ladder = [
        {
            "boards": b,
            "count": len(by_board[b]),
            "stocks": sorted(
                by_board[b],
                key=lambda x: -(x["pct"] if x["pct"] is not None else -999.0),
            ),
        }
        for b in sorted(by_board, reverse=True)
    ]

    pcts_ok = [s["pct"] for s in stocks if s["pct"] is not None]
    promoted = sum(1 for s in stocks if s["status"] == "promoted")
    broken = sum(1 for s in stocks if s["status"] == "broken")
    is_today = target == datetime.now().date()
    return {
        "available": True,
        "date": target.strftime("%Y-%m-%d"),
        "target_date": target.strftime("%Y-%m-%d"),
        "prev_date": prev_day.strftime("%Y-%m-%d"),
        "as_of": datetime.now().strftime("%H:%M"),
        "is_today": is_today,
        "basis": "intraday" if is_today else "close",
        "summary": {
            "n_prev": len(stocks),
            "promoted": promoted,
            "broken": broken,
            "promotion_rate": round(promoted / len(stocks), 4) if stocks else None,
            "median_pct": round(statistics.median(pcts_ok), 2) if pcts_ok else None,
            "coverage": len(pcts_ok),
        },
        "ladder": ladder,
    }


_WORKBENCH_TTL = 10  # 秒（HTTP 层的"新鲜度"标记）
_WB_GAINERS_MIN_PCT = 3.0   # 涨幅猎手下限（前端可再筛 3/5/7/10）
_WB_GAINERS_LIMIT = 200     # 下发条数上限（防止 payload 膨胀）
_workbench_cache: dict | None = None
_workbench_cache_time: float = 0.0
_workbench_refresh_flag = threading.Event()
_workbench_refresher: threading.Thread | None = None
_workbench_refresher_lock = threading.Lock()


def _wb_section(fn, *args, **kwargs) -> dict:
    """跑一个子源，统一封装成 {"ok": True, "data": ...} / {"ok": False, "error": ...}。

    绝不让异常冒泡 —— 任一数据源失败只让该面板显示"暂不可用"，其余面板照常返回。
    """
    try:
        data = fn(*args, **kwargs)
        if isinstance(data, dict) and data.get("ok") is False:
            # 子源自身已表明失败（如 available=False），保留其错误信息
            err = data.get("error") or data.get("reason") or data.get("detail") or "数据源不可用"
            return {"ok": False, "error": str(err)[:200], "data": data}
        return {"ok": True, "data": data}
    except Exception as exc:  # noqa: BLE001
        _log.warning("workbench section failed: %s: %s", getattr(fn, "__name__", fn), exc)
        return {"ok": False, "error": f"{type(exc).__name__}: {str(exc)[:160]}", "data": None}


def _wb_overlay_pool_quotes(pool_payload, watch_codes: list[str], session: dict) -> dict:
    """把自选池条目叠加实时盘口字段（均线/告警/持仓卡共用同一份报价）。"""
    live_quotes = _wb_live_quotes(list(watch_codes))
    if pool_payload and isinstance(pool_payload.get("positions"), list):
        for p in pool_payload["positions"]:
            q = live_quotes.get(str(p.get("code"))) or {}
            if not q:
                continue
            price = float(q.get("price") or 0)
            prev = float(q.get("prev_close") or 0)
            p["price"] = price or p.get("price")
            p["prev_close"] = prev or p.get("prev_close")
            p["pct"] = round((price / prev - 1) * 100, 2) if price and prev else p.get("pct")
            p["quote_time"] = q.get("quote_time") or ""
            p["vwap"] = (
                round(float(q.get("amount") or 0) * 1e4 / (float(q.get("volume") or 0) * 100), 3)
                if q.get("amount") and q.get("volume") else None
            )
            p["volume_ratio"] = q.get("volume_ratio") or None
            p["amount"] = q.get("amount") or None
            p["turnover"] = q.get("turnover") or None
            p["high"] = q.get("high") or None
            p["low"] = q.get("low") or None
            p["open"] = q.get("open") or None
        pool_payload["quotes_as_of"] = session.get("clock", "")
    return live_quotes


def _wb_pool_watch_codes(positions: list) -> list[str]:
    """自选池里进入盯盘工作台的代码（持仓 + 观察，候选池不进）。"""
    return [
        str(p.get("code"))
        for p in positions
        if isinstance(p, dict) and p.get("code")
        and p.get("category") in ("holding", "observation")
    ]


def _wb_sync_pool_live() -> None:
    """每次读工作台缓存前，用最新的自选池（expectation_state）覆盖持仓/观察池。

    「自选股」工具随时可能增删/改分类/改成本，「我的持仓」「自选观察池」必须
    立刻跟它保持一致；池成员或分类变化时触发后台全量重刷（指标/分时/异动
    都按代码集预先算好）。
    """
    cache = _workbench_cache
    if not isinstance(cache, dict):
        return
    try:
        pool_raw = _wb_section(_wb_fetch_pool)
        if not pool_raw.get("ok"):
            return
        pool_payload = pool_raw.get("data")
        positions = (pool_payload or {}).get("positions") or []
        watch_codes = _wb_pool_watch_codes(positions)
        old_pool = cache.get("pool") or {}
        old_positions = (old_pool.get("data") or {}).get("positions") if isinstance(old_pool, dict) else None
        old_sig = sorted(
            (str(p.get("code")), str(p.get("category") or "holding"))
            for p in (old_positions or []) if isinstance(p, dict) and p.get("code")
        )
        new_sig = sorted(
            (str(p.get("code")), str(p.get("category") or "holding"))
            for p in positions if isinstance(p, dict) and p.get("code")
        )
        if isinstance(pool_payload, dict):
            pool_payload.pop("history", None)
        _wb_overlay_pool_quotes(pool_payload if isinstance(pool_payload, dict) else None,
                                watch_codes, cache.get("session") or {})
        cache["pool"] = pool_raw
        cache["watch_codes"] = watch_codes
        if old_sig != new_sig:
            _workbench_refresh_flag.set()
    except Exception as exc:  # noqa: BLE001
        _log.warning("workbench pool sync failed: %s", exc)


def _build_workbench_payload(limit_alerts: int = 40, limit_stocks: int = 12) -> dict:
    """组装工作台 payload（真正干活的函数，由后台刷新线程调用）。"""
    global _workbench_cache, _workbench_cache_time
    session = _wb_session()

    # ---- 1. 自选池：取一次，后续异动/告警共用 codes ----
    pool_raw = _wb_section(_wb_fetch_pool)
    pool_payload = pool_raw.get("data") if pool_raw.get("ok") else None
    positions = (pool_payload or {}).get("positions") or []
    # ⚠️ `history`（已平仓历史：买入日/卖出日/盈亏）是**事后复盘数据**，
    #    盯盘页用不上，按纪律剔除。
    if isinstance(pool_payload, dict):
        pool_payload.pop("history", None)
    watch_codes = _wb_pool_watch_codes(positions)

    # ---- 2. 盘中实时快照（自选池），均线/告警/持仓卡共用同一份报价 ----
    live_quotes = _wb_overlay_pool_quotes(pool_payload, watch_codes, session)

    # ---- 3. 情绪：恐惧贪婪（收盘口径）+ 盘中宽度（实时涨跌家数）----
    def _fetch_sentiment():
        # 只取盘中宽度（实时涨跌家数）；AFGI 属收盘口径，不进盯盘工作台
        snap = _market_snapshot(limit=1)
        return {
            "intraday": {
                "up": snap["up"], "down": snap["down"], "flat": snap["flat"],
                "limit_up": snap["limit_up"], "limit_down": snap["limit_down"],
                "total": snap["total"],
                "as_of": snap.get("as_of"),
                "quote_time": snap.get("quote_time"),
            },
        }

    # ---- 4. 实时成交额榜（按当日累计成交额，盘中即此刻的榜）----
    def _fetch_volume_rank():
        snap = _market_snapshot(limit=max(limit_stocks, 12))
        industry_map = _wb_industry_map()
        stocks = []
        for s in snap.get("top_amount") or []:
            amount_wan = float(s.get("amount") or 0)
            stocks.append({
                "code": s.get("code"), "name": s.get("name"),
                "price": s.get("price"), "pct": s.get("pct"),
                "amount": amount_wan * 1e4,                 # 元
                "amount_yi": round(amount_wan / 1e4, 2),    # 亿元
                "industry": industry_map.get(s.get("code"), ""),
            })
        return {
            "stocks": stocks,
            "as_of": snap.get("as_of"),
            "quote_time": snap.get("quote_time"),
            "source": "tencent-live",
        }

    # ---- 5.5 实时涨幅猎手 ----
    # 复用全市场快照**已经拉好的**行情，不重复打腾讯接口（省 ~3s/轮）；
    # 再叠加本地库的昨日涨停 / 竞价涨幅 / 同花顺行业 / 概念催化。
    def _fetch_gainers():
        from data.gainers import fetch as gainers_fetch, universe as gainers_universe

        snap = _market_snapshot(limit=max(limit_stocks, 12))
        snap_quotes = snap.get("quotes") or {}
        codes, names = gainers_universe()
        if not codes:
            raise RuntimeError("股票列表为空")
        if not snap_quotes:
            raise RuntimeError("全市场行情快照不可用")
        subset = {c: snap_quotes[c] for c in codes if c in snap_quotes}

        res = gainers_fetch(min_pct=_WB_GAINERS_MIN_PCT, top=0, sort_by="chg",
                            quotes=subset, codes=codes, names=names)
        if not res.get("ok"):
            raise RuntimeError(res.get("error") or "涨幅扫描失败")

        stocks = res.get("stocks") or []
        # 真实数据日以行情时间戳为准（非交易日拿到的是上一交易日收盘价）
        qt = max((str((snap_quotes.get(c) or {}).get("quote_time") or "") for c in subset),
                 default="")
        data_date = f"{qt[:4]}-{qt[4:6]}-{qt[6:8]}" if len(qt) >= 8 else ""
        today = datetime.now().strftime("%Y-%m-%d")
        return {
            "stocks": stocks[:_WB_GAINERS_LIMIT],
            "total": len(stocks),
            "n_returned": min(len(stocks), _WB_GAINERS_LIMIT),
            "limit_total": res.get("limit_total"),
            "auction_total": res.get("auction_total"),
            "min_pct": _WB_GAINERS_MIN_PCT,
            "fetched_at": res.get("fetched_at"),
            "prev_date": res.get("prev_date"),
            "data_date": data_date,
            "is_today": bool(data_date) and data_date == today,
            "tag_stats": res.get("tag_stats") or [],
            "concept_strength": res.get("concept_strength") or [],
            "source": "tencent-live+gainers",
        }

    # ---- 5. 技术告警流：只下发监控池内个股 ----
    def _fetch_alerts():
        from analysis.tech_pool import resolve_pool
        pool_codes, _src = resolve_pool()
        allowed = set(pool_codes)
        p = _PAPER_DIR / "tech_watch_alerts.json"
        data = _read_json(p)
        raw = data.get("alerts", []) if isinstance(data, dict) else []
        if not isinstance(raw, list):
            raw = []
        # 做T事件信号写独立文件，一并合并供前端统一消费
        tp = _PAPER_DIR / "t0_signal_alerts.json"
        td = _read_json(tp)
        t_raw = td.get("alerts", []) if isinstance(td, dict) else []
        if not isinstance(t_raw, list):
            t_raw = []
        # 卖点信号（sell_watch）：承接失效 / 冲高回落等，也属于盯盘技术指标
        sp = _PAPER_DIR / "sell_watch_alerts.json"
        sd = _read_json(sp)
        s_raw = sd.get("alerts", []) if isinstance(sd, dict) else []
        if not isinstance(s_raw, list):
            s_raw = []
        merged = list(raw) + list(t_raw) + list(s_raw)
        if allowed:
            merged = [a for a in merged if _alert_code(a) in allowed]
        merged.sort(key=lambda a: str(a.get("ts") or ""), reverse=True)
        # 统计用全量（不截断），返回给前端的按个股均匀采样
        stats = _wb_alert_stats(merged, positions)
        latest_ts = merged[0].get("ts") if merged else None
        return {
            "alerts": _wb_sample_alerts_by_code(merged, limit_alerts),
            "stats": stats,
            "latest_ts": latest_ts,
            "fresh": _wb_alert_freshness(latest_ts),
        }

    # ---- 6. 异动：限定自选池 codes，避免全市场扫描 ----
    def _fetch_movers():
        from analysis.vibe import movers as movers_mod
        if not watch_codes:
            return {"alerts": [], "reason": "自选池为空"}
        return movers_mod.scan(codes=list(watch_codes), threshold=1.5)

    # ---- 6.5 盘中口径技术指标（实时价算 MA/RSI + VWAP/量比/振幅/换手）----
    def _fetch_indicators():
        return _compute_intraday_indicators(list(watch_codes), live_quotes)

    # ---- 6.6 当日分时（持仓 + 观察池），给持仓卡画分时图/分时量 ----
    def _fetch_intraday():
        return _wb_fetch_intraday_series(list(watch_codes))

    # ---- 6.7 东财官方盘口异动（全市场，短线精灵级 22 类标签）----
    # movers 只扫自选池；这里补全「池子外」的票炸了也能看见。
    def _fetch_changes():
        from data.em_changes import fetch_changes
        raw = fetch_changes()
        # 全天约 8000 条，全量下发会让 payload 膨胀到 MB 级。
        # 按类型限额（每类取最新 N 条）+ 保留全局最近 M 条，保证
        # 「每类都有代表性样本」的同时控制体积。
        limit_per_kind = 90
        events = raw.get("events") or []
        per_kind: dict = {}
        for e in events:
            per_kind.setdefault(e.get("kind"), []).append(e)
        trimmed: list = []
        for kind, rows in per_kind.items():
            trimmed.extend(rows[:limit_per_kind])
        # 全局最近的事件（跨类型按时间倒序）
        trimmed.sort(key=lambda e: (e.get("time_raw") or "", e.get("code") or ""), reverse=True)
        trimmed = trimmed[:600]
        raw["events"] = trimmed
        raw["n_returned"] = len(trimmed)
        raw["n_total"] = len(events)
        raw["limit_per_kind"] = limit_per_kind
        return raw

    # ---- 7. 攻击方向 / 梯队 / 情绪 / 指数 ----
    def _fetch_attack():
        from data.attack_direction import fetch_attack_direction
        d = fetch_attack_direction()
        # qdate 是东财涨停池的真实日期（板块进攻顺序按首封时间排序，必须挂对日期）
        qd = str(d.get("qdate") or "")
        if len(qd) == 8:
            d["date"] = f"{qd[:4]}-{qd[4:6]}-{qd[6:]}"
        return d

    def _fetch_ladder():
        return _wb_fetch_ladder()

    def _fetch_emotion():
        # 盘中 20s 缓存：封板率/炸板率必须跟得上盘面，5 分钟的默认缓存太钝
        return get_short_term_emotion(max_age=20 if session.get("is_live") else 300)

    def _fetch_indices():
        return {"indices": get_market_indices()}

    payload = {
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "session": session,
        "watch_codes": watch_codes,
        "pool": pool_raw,
        "indices": _wb_section(_fetch_indices),
        "emotion": _wb_section(_fetch_emotion),
        "ladder": _wb_section(_fetch_ladder),
        "movers": _wb_section(_fetch_movers),
        "changes": _wb_section(_fetch_changes),
        "attack": _wb_section(_fetch_attack),
        "alerts": _wb_section(_fetch_alerts),
        "indicators": _wb_section(_fetch_indicators),
        "intraday": _wb_section(_fetch_intraday),
        "volume_rank": _wb_section(_fetch_volume_rank),
        "gainers": _wb_section(_fetch_gainers),
        "sentiment": _wb_section(_fetch_sentiment),
    }

    # ---- 数据日期 / 口径：告诉前端"这些数字是哪一场的" ----
    ladder_data = payload["ladder"].get("data") or {}
    emotion_data = payload["emotion"].get("data") or {}
    data_date = (
        ladder_data.get("target_date")
        or emotion_data.get("date")
        or session.get("date")
    )
    payload["data_date"] = data_date
    # intraday = 这一场还没收盘（数据随盘变化）；close = 已收盘定稿
    payload["data_basis"] = (
        "intraday"
        if (ladder_data.get("is_today") or emotion_data.get("is_today"))
        else "close"
    )
    # ---- 全市场风险灯：合成进 payload + 注入现有告警流 + 盘中橙/红推企业微信 ----
    try:
        from src.api.market_risk import (
            build_market_alert,
            compute_market_risk,
            maybe_push_market_risk,
        )

        _mr_idx = ((payload.get("indices") or {}).get("data") or {}).get("indices") or []
        _mr_breadth = ((payload.get("sentiment") or {}).get("data") or {}).get("intraday")
        _mr_emotion = (payload.get("emotion") or {}).get("data")
        _mr_changes = (payload.get("changes") or {}).get("data")
        market_risk = compute_market_risk(_mr_idx, _mr_breadth, _mr_emotion, _mr_changes)
        market_risk["live"] = bool(session.get("is_live"))
        payload["market_risk"] = market_risk
        if market_risk["level"] != "green":
            _ad = (payload.get("alerts") or {}).get("data")
            if isinstance(_ad, dict):
                _ad["alerts"] = [build_market_alert(market_risk)] + list(_ad.get("alerts") or [])
        if session.get("is_live"):
            maybe_push_market_risk(market_risk, session)
    except Exception as exc:  # noqa: BLE001
        _log.warning("market_risk failed: %s", exc)
    _workbench_cache = payload
    _workbench_cache_time = time.time()
    return payload


def _workbench_refresher_loop() -> None:
    """后台刷新线程：持续把工作台数据刷成最新，HTTP 接口只读缓存。

    节奏：盘中 30s 一轮（东财限速下，单轮本身就要 ~15s），盘后 180s 一轮。
    """
    while True:
        try:
            session = _wb_session()
            interval = 30 if session.get("is_live") else 180
            _build_workbench_payload()
            _workbench_refresh_flag.wait(timeout=interval)
            _workbench_refresh_flag.clear()
        except Exception as exc:  # noqa: BLE001
            _log.warning("workbench refresher failed: %s", exc)
            time.sleep(30)


def _ensure_workbench_refresher() -> None:
    """确保后台刷新线程已启动（幂等）。"""
    global _workbench_refresher
    with _workbench_refresher_lock:
        if _workbench_refresher is not None and _workbench_refresher.is_alive():
            return
        t = threading.Thread(
            target=_workbench_refresher_loop, name="workbench-refresher", daemon=True
        )
        t.start()
        _workbench_refresher = t
        _log.info("workbench refresher started")


@router.get("/workbench")
def get_workbench(limit_alerts: int = 40, limit_stocks: int = 12, refresh: bool = False) -> dict:
    """盯盘+决策一体工作台：一次返回所有面板数据（盘中实时口径）。

    面板：
      - session     当前交易时段（盘中实时 / 收盘快照）+ 行情时间戳
      - indices     大盘指数实时涨跌
      - emotion     大盘短线情绪（连板梯队/炸板率/涨跌停家数）
      - ladder      昨日涨停梯队 · 今日晋级/炸板状态
      - movers      盘中异动（3 分钟 ±1.5% / 封板开板）
      - attack      板块进攻顺序（东财涨停池按行业聚合）
      - alerts      技术指标告警流（监控池）
      - pool        自选池分组 + 实时报价
      - indicators  盘中口径技术指标（实时价算 MA/RSI + VWAP/量比/振幅/换手）
      - volume_rank 实时成交额榜 TOP N（按当日累计成交额）
      - gainers     实时涨幅猎手（全市场涨幅榜 + 昨日涨停/竞价/行业/催化标注）
      - sentiment   盘中宽度（实时涨跌家数/涨跌停）

    数据由后台刷新线程常驻更新，本接口只读缓存 → 毫秒级返回。
    refresh=1 立刻触发一次后台重刷（不必等下一轮），并返回当前缓存。
    """
    global _workbench_cache, _workbench_cache_time
    _ensure_workbench_refresher()

    if refresh:
        _workbench_refresh_flag.set()

    if _workbench_cache is None:
        # 冷启动：后台线程还没跑出第一轮，这里同步构建一次（前端显示加载中）
        payload = _build_workbench_payload(limit_alerts, limit_stocks)
        return _ok(**payload, cached=False, age_seconds=0)

    # 自选股随时可能被增删/改分类：返回前把持仓 + 观察池同步成最新（缓存其余面板）
    _wb_sync_pool_live()

    age = round(time.time() - _workbench_cache_time, 1)
    return _ok(**_workbench_cache, cached=True, age_seconds=age)


def _wb_fetch_pool() -> dict:
    """自选池（供 workbench 聚合使用）。"""
    from analysis.vibe import watchlist_tools
    return watchlist_tools.pool_summary()


def register_trading_tools_routes(app, require_auth=None):
    """Register trading tools routes on the FastAPI app."""
    dependencies = []
    if require_auth is not None:
        dependencies = [Depends(require_auth)]

    # Override router dependencies if auth is required
    if dependencies:
        for route in router.routes:
            if hasattr(route, "dependencies"):
                route.dependencies = dependencies

    app.include_router(router)

    # 后台常驻刷新工作台：让盯盘页面永远读到接近实时的数据，且不阻塞 HTTP 请求
    try:
        _ensure_workbench_refresher()
    except Exception as exc:  # noqa: BLE001
        _log.warning("failed to start workbench refresher: %s", exc)
 