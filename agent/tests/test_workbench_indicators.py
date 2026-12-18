"""盘中口径指标：MA/RSI 必须随实时价移动，而不是卡在收盘价上。

场景：四川长虹 sh600839
  - 收盘口径：MA/RSI 只用 daily_kline 的收盘价
  - 盘中口径：用实时价替换序列末端的收盘价后重算

同时校验「口径纪律」：拿不到当日实时价（盘前/盘后/非交易日）时，
basis 退回收盘口径，且 MA/RSI 不下发 —— 它们属于盘后定稿数据。
"""

from __future__ import annotations

import time

import pytest

from src.api.trading_tools_routes import (
    _compute_indicators_for_codes,
    _compute_intraday_indicators,
)

CODE = "sh600839"
TODAY = time.strftime("%Y%m%d")


def _mock_quote(price: float, quote_time: str | None = None) -> dict:
    return {
        "price": price,
        "prev_close": 6.74,
        "open": 6.65,
        "high": 6.90,
        "low": 6.41,
        "volume": 3_000_000,
        "amount": 200_000.0,
        "turnover": 6.5,
        "volume_ratio": 1.35,
        "quote_time": quote_time or f"{TODAY}103000",
    }


def test_intraday_ma_follows_live_price() -> None:
    """现价变化时，盘中口径的 MA5 必须跟着动（否则盘中口径形同虚设）。"""
    close_based = _compute_indicators_for_codes([CODE])[CODE]

    same = _compute_intraday_indicators([CODE], {CODE: _mock_quote(close_based["ma5"] * 0 + 6.43)})[CODE]
    live = _compute_intraday_indicators([CODE], {CODE: _mock_quote(6.80)})[CODE]

    assert live["basis"] == "intraday"
    assert live["ma5"] != same["ma5"], "盘中均线没有跟着实时价动"
    assert live["rsi14"] != same["rsi14"], "盘中 RSI 没有跟着实时价动"


def test_close_basis_drops_ma_and_rsi() -> None:
    """收盘口径：MA/RSI 是盘后定稿数据，不下发。"""
    prev = _mock_quote(6.43, quote_time="20261217150000")  # 行情时间是上一交易日
    e = _compute_intraday_indicators([CODE], {CODE: prev})[CODE]
    assert e["basis"] == "close"
    assert e.get("ma5") is None
    assert e.get("rsi14") is None


def test_intraday_carries_vwap_fields() -> None:
    """盘中口径必须带上 VWAP / 均价偏离等只有盘中才成立的字段。"""
    e = _compute_intraday_indicators([CODE], {CODE: _mock_quote(6.80)})[CODE]
    for key in ("vwap", "price_vs_vwap", "volume_ratio", "amplitude"):
        assert e.get(key) is not None, f"盘中口径缺少 {key}"


@pytest.mark.parametrize("price", [6.43, 6.80, 5.90])
def test_intraday_never_crashes(price: float) -> None:
    """不同价位下盘中口径都能算出结果（异常行情下不炸）。"""
    e = _compute_intraday_indicators([CODE], {CODE: _mock_quote(price)})[CODE]
    assert e.get("basis") == "intraday"
