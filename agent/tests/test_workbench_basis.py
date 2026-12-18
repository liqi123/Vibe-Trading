"""盯盘工作台的「口径纪律」回归测试。

盯盘页只展示盘中可解释的指标，盘后才有的数据（收盘定稿的 MA/RSI、
已平仓历史）必须被剔除；并且所有面板的日期都要指向**真实数据日**，
不能在非交易日把「最近交易日」的数据挂成「今天」。

覆盖：
1. 目标交易日解析 —— 非交易日回溯到最近交易日
2. 梯队晋级率 —— 不能出现「昨日池自比」的假 100%
3. 情绪面板日期 —— date 是真实数据日而非请求日
4. 收盘口径 MA/RSI 不下发
5. 聚合负载 —— 已平仓 history 剔除 + 数据日期/口径下发
"""

from __future__ import annotations

import pytest

from src.api import trading_tools_routes as T


@pytest.fixture(scope="module")
def session_pool():
    return T._wb_resolve_session_pool()


def test_resolves_to_real_trading_day(session_pool) -> None:
    """非交易日必须回溯到最近交易日，而不是把请求日当成数据日。"""
    target, pool = session_pool
    assert target is not None, "没解析出目标交易日"
    assert pool, "目标交易日的涨停池为空"
    # 目标日必须是真实交易日（周一~周五，节假日由 trading_calendar 排除）
    assert target.weekday() < 5


def test_ladder_compares_two_distinct_days() -> None:
    """梯队必须是 T-1 池 vs T 池的两日对比，不是同一池自比。"""
    lad = T._wb_fetch_ladder()
    summary = lad.get("summary") or {}
    assert lad.get("target_date"), "缺少目标交易日"
    assert lad.get("prev_date"), "缺少对比基准日"
    assert lad["target_date"] != lad["prev_date"], "目标日与基准日相同 → 晋级率是自比假信号"
    assert summary.get("promotion_rate") is None or summary["promotion_rate"] < 1.0, \
        "晋级率 100% 是自比假信号"
    assert summary.get("promoted", 0) < summary.get("n_prev", 1), \
        "晋级数不应等于昨日池总数"


def test_emotion_date_is_data_day_not_request_day() -> None:
    """情绪面板的 date 必须是真实数据日，且昨涨停家数取对。"""
    emo = T.get_short_term_emotion(max_age=1)
    assert emo.get("date"), "情绪面板缺少日期"
    assert emo.get("is_today") in (True, False)
    assert emo.get("basis") in ("intraday", "close")
    # 昨涨停家数来自东财返回体的 tc，不能恒为 0
    assert emo.get("yzt_count"), "昨涨停家数为 0（getYesterdayZTPool 的 pool 恒空，应改取 tc）"


def test_close_basis_drops_ma_and_rsi() -> None:
    """收盘口径下 MA/RSI 不下发（它们是盘后定稿数据）。"""
    codes = ["sh600839", "sz000158"]
    quotes = T._wb_live_quotes(codes)
    ind = T._compute_intraday_indicators(codes, quotes)
    for code in codes:
        entry = ind.get(code) or {}
        if entry.get("basis") == "close":
            assert entry.get("ma5") is None, f"{code} 收盘口径仍在下发 MA5"
            assert entry.get("rsi14") is None, f"{code} 收盘口径仍在下发 RSI14"


def test_payload_drops_closed_history_and_reports_basis() -> None:
    """聚合负载：剔除已平仓历史，并下发数据日期与口径。"""
    payload = T._build_workbench_payload(limit_alerts=5, limit_stocks=5)
    pool_data = (payload.get("pool") or {}).get("data") or {}
    assert "history" not in pool_data, "已平仓历史（事后复盘数据）还在下发"
    assert payload.get("data_date"), "负载缺少 data_date"
    assert payload.get("data_basis") in ("intraday", "close")
    assert "is_intraday" in (payload.get("session") or {})


def test_all_sections_degrade_independently() -> None:
    """任一子源失败只让该面板降级，不影响其余面板。"""
    payload = T._build_workbench_payload(limit_alerts=5, limit_stocks=5)
    for key in ("pool", "indices", "emotion", "ladder", "movers",
                "attack", "alerts", "indicators", "intraday",
                "volume_rank", "sentiment"):
        section = payload.get(key)
        assert isinstance(section, dict), f"{key} 段缺失"
        assert "ok" in section, f"{key} 段缺少 ok 字段"
        if section["ok"]:
            assert "data" in section
        else:
            assert "error" in section
