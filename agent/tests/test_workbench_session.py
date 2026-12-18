"""时段判定：盘中 / 竞价 / 午休 / 盘后 / 非交易日。

工作台首页吸顶状态条的时段徽标、轮询频率（盘中 10s / 盘后 60s）
以及「收盘口径数据不上盯盘页」的分档判断，全部依赖这里的判定结果。
"""

from __future__ import annotations

from datetime import datetime

import pytest

from src.api.trading_tools_routes import _wb_session

# (时间戳, 期望时段, 期望 is_live, 期望 is_intraday)
CASES = [
    ("2026-12-18 08:30", "盘前", False, False),
    ("2026-12-18 09:20", "集合竞价", True, True),
    ("2026-12-18 09:27", "集合竞价撮合", True, True),
    ("2026-12-18 10:30", "早盘", True, True),
    ("2026-12-18 11:45", "午间休市", False, True),
    ("2026-12-18 14:20", "午盘", True, True),
    ("2026-12-18 15:05", "盘后", False, False),
    ("2026-12-19 10:00", "非交易日", False, False),  # 周六
    ("2026-10-02 10:00", "非交易日", False, False),  # 国庆
]


@pytest.mark.parametrize("ts,want_phase,want_live,want_intraday", CASES)
def test_session_phase(ts: str, want_phase: str, want_live: bool, want_intraday: bool) -> None:
    s = _wb_session(datetime.strptime(ts, "%Y-%m-%d %H:%M"))
    assert s["phase"] == want_phase
    assert s["is_live"] == want_live
    assert s["is_intraday"] == want_intraday


def test_session_poll_interval() -> None:
    """盘中 10s 轮询，盘后 60s。"""
    intraday = _wb_session(datetime.strptime("2026-12-18 10:30", "%Y-%m-%d %H:%M"))
    post = _wb_session(datetime.strptime("2026-12-18 15:30", "%Y-%m-%d %H:%M"))
    assert intraday["poll_ms"] == 10000
    assert post["poll_ms"] == 60000


def test_session_non_trading_day_is_closed() -> None:
    """非交易日：is_trading_day 为 False，且提示文案指向最近交易日。"""
    s = _wb_session(datetime.strptime("2026-12-19 10:00", "%Y-%m-%d %H:%M"))
    assert s["is_trading_day"] is False
    assert "最近一个交易日" in s["hint"]
