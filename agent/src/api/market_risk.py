"""全市场风险灯 + 跳水预警（集成在盯盘工作台后台刷新线程里）。

每一轮 ``_build_workbench_payload`` 都会调用：
- ``compute_market_risk`` 把已经在拉取的 指数 / 涨跌家数 / 情绪 / 盘口异动
  合成 绿黄橙红 四级，写进 workbench payload 的 ``market_risk`` 字段；
- ``maybe_push_market_risk`` 在盘中（session.is_live）风险升级到 橙/红、或回落
  解除时，走现有 ``utils.notify.send_wecom`` 推企业微信；状态落盘做边沿触发 +
  冷却去重，避免每轮刷新重复轰炸。
"""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any

_TREE_ROOT = Path(__file__).resolve().parents[4]
_PAPER_DIR = _TREE_ROOT / "paper"
_STATE_FILE = _PAPER_DIR / "market_risk_state.json"

_COOLDOWN_SEC = 300
_DIVE_KINDS = ("高台跳水", "加速下跌")
_LEVEL_RANK = {"green": 0, "yellow": 1, "orange": 2, "red": 3}
_LABEL = {"green": "正常", "yellow": "预警", "orange": "减仓", "red": "清弱势"}
_ACTION = {
    "green": "可正常做，按计划执行",
    "yellow": "暂停开新仓，持仓守防守位",
    "orange": "砍破位弱票、降仓，不抄急跌",
    "red": "清弱势留最强，等企稳",
}


def _num(v: Any) -> float | None:
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    return None


def _fmt_pct(v: float | None) -> str:
    return "—" if v is None else f"{v:+.2f}%"


def compute_market_risk(
    indices: list[dict] | None,
    breadth: dict | None,
    emotion: dict | None,
    changes: dict | None,
) -> dict:
    """把盘面数据合成 绿/黄/橙/红 四级风险（与前端 computeRisk 同口径）。"""
    indices = indices or []
    breadth = breadth or {}
    emotion = emotion or {}
    changes = changes or {}

    def _idx_pct(*keywords: str) -> float | None:
        for kw in keywords:
            for ix in indices:
                if kw in str(ix.get("name") or ""):
                    v = _num(ix.get("change_pct"))
                    if v is not None:
                        return v
        return None

    sh = _idx_pct("上证", "沪")
    if sh is None and indices:
        sh = _num(indices[0].get("change_pct"))
    cyb = _idx_pct("创业")

    up_n = _num(breadth.get("up"))
    dt_n = _num(emotion.get("dt_count"))
    if dt_n is None:
        dt_n = _num(breadth.get("limit_down"))
    zt_n = _num(emotion.get("zt_count"))
    if zt_n is None:
        zt_n = _num(breadth.get("limit_up"))
    zb_n = _num(emotion.get("zb_count"))
    break_rate = _num(emotion.get("break_rate"))
    if break_rate is None and zt_n is not None and zb_n is not None and zt_n + zb_n > 0:
        break_rate = zb_n / (zt_n + zb_n)

    kinds = changes.get("kinds") or {}
    dive_n = None
    if isinstance(kinds, dict) and kinds:
        dive_n = sum(int(_num(kinds.get(k)) or 0) for k in _DIVE_KINDS)

    reasons: list[str] = []
    if sh is not None and cyb is not None and cyb - sh <= -1.5:
        reasons.append(f"权重护盘/成长杀跌（沪{_fmt_pct(sh)} 创{_fmt_pct(cyb)}）")
    if sh is not None and sh <= -1.0:
        reasons.append(f"上证 {_fmt_pct(sh)}")
    if cyb is not None and cyb <= -2.0:
        reasons.append(f"创业板 {_fmt_pct(cyb)}")
    if up_n is not None and up_n < 1500:
        reasons.append(f"上涨仅 {int(up_n)} 家")
    if dt_n is not None and dt_n >= 20:
        reasons.append(f"跌停 {int(dt_n)} 家")
    if break_rate is not None and break_rate >= 0.45:
        reasons.append(f"炸板率 {break_rate * 100:.0f}%")
    if dive_n is not None and dive_n >= 10:
        reasons.append(f"跳水异动 {dive_n} 只")

    if (
        (sh is not None and sh <= -2.0)
        or (dt_n is not None and dt_n >= 50)
        or (up_n is not None and up_n < 1000)
        or (dive_n is not None and dive_n >= 30)
    ):
        level = "red"
    elif (
        (sh is not None and sh <= -1.0 and (cyb is None or cyb <= -1.5))
        or (dt_n is not None and dt_n >= 20)
        or (break_rate is not None and break_rate >= 0.45)
        or (up_n is not None and up_n < 1500)
    ):
        level = "orange"
    elif (
        (sh is not None and sh <= -0.6)
        or (cyb is not None and cyb <= -2.0)
        or (up_n is not None and up_n < 2000)
        or (break_rate is not None and break_rate >= 0.4)
        or (dive_n is not None and dive_n >= 10)
    ):
        level = "yellow"
    else:
        level = "green"

    if level == "green" and not reasons:
        reasons.append("盘面无明显风险信号")

    return {
        "level": level,
        "label": _LABEL[level],
        "action": _ACTION[level],
        "reasons": reasons,
        "as_of": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }


def build_market_alert(risk: dict) -> dict:
    """把风险灯转成一条工作台告警流事件（与个股告警同结构）。"""
    ts = str(risk.get("as_of") or datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
    level = str(risk.get("level") or "green")
    label = str(risk.get("label") or "")
    action = str(risk.get("action") or "")
    reasons = " · ".join(risk.get("reasons") or [])
    return {
        "id": f"market-risk-{level}-{ts}",
        "ts": ts,
        "key": "MARKET_RISK",
        "level": "high" if level in ("orange", "red") else "warn",
        "code": "MARKET",
        "label": "市场风险灯",
        "signal": label,
        "action": action,
        "msg": f"【风险灯·{label}】{reasons} → {action}",
        "detail": f"全市场风险灯 {label}｜触发：{reasons}｜动作：{action}",
    }


def _read_state() -> dict:
    try:
        data = json.loads(_STATE_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_state(state: dict) -> None:
    try:
        _PAPER_DIR.mkdir(parents=True, exist_ok=True)
        _STATE_FILE.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def maybe_push_market_risk(risk: dict, session: dict | None = None) -> bool:
    """盘中风险升级到橙/红（或回落解除）时推企业微信，带冷却去重。"""
    session = session or {}
    level = str(risk.get("level") or "green")
    now = datetime.now()
    today = now.strftime("%Y-%m-%d")
    ts = now.timestamp()

    state = _read_state()
    if state.get("date") != today:
        state = {"date": today, "last_level": "green", "last_push_ts": 0.0, "last_push_level": "green"}
    prev_level = str(state.get("last_level") or "green")
    last_push_ts = float(state.get("last_push_ts") or 0.0)
    last_push_level = str(state.get("last_push_level") or "green")

    prev_rank = _LEVEL_RANK.get(prev_level, 0)
    cur_rank = _LEVEL_RANK.get(level, 0)
    live = bool(session.get("is_live"))

    should_push = False
    kind = ""
    if live:
        if cur_rank > prev_rank and level in ("orange", "red"):
            should_push, kind = True, "escalate"
        elif level in ("orange", "red") and (ts - last_push_ts) >= _COOLDOWN_SEC:
            should_push, kind = True, "remind"
        elif level == "green" and last_push_level in ("orange", "red") and prev_rank >= 2:
            should_push, kind = True, "recover"

    pushed = False
    if should_push:
        label = str(risk.get("label") or _LABEL.get(level, level))
        if kind == "recover":
            title = "市场风险灯 · 解除"
            content = f"风险等级回落至 **正常**，可按计划执行。\n时间：{now:%H:%M:%S}"
        else:
            title = f"市场风险灯 · {label}"
            reasons = " · ".join(risk.get("reasons") or [])
            content = (
                f"**触发**：{reasons}\n"
                f"**动作**：{risk.get('action') or ''}\n"
                f"时间：{now:%H:%M:%S}"
            )
        try:
            from utils.notify import send_wecom

            pushed = bool(send_wecom(title, content))
        except Exception:
            pushed = False
        if pushed:
            state["last_push_ts"] = ts
        state["last_push_level"] = level

    state["last_level"] = level
    state["date"] = today
    _write_state(state)
    return pushed
