"""东财盘口异动数据源回归测试。

覆盖：
- 22 类异动编码表完整性
- tm 时间戳补零（东财把 HHMMSS 的前导零吃掉了）
- info 字段单位归一化（小数比例 → 百分数；数量单位是「股」不是「手」）
- 涨跌方向着色分组
- 交易日推断（接口不返回日期，只能推）
"""

from __future__ import annotations

import sys
from datetime import datetime
from pathlib import Path

import pytest

_ROOT = str(Path(__file__).resolve().parents[3])
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

from data import em_changes  # noqa: E402


# ---------------------------------------------------------------------------
# 编码表
# ---------------------------------------------------------------------------
def test_change_types_has_22_kinds():
    assert len(em_changes.CHANGE_TYPES) == 22
    assert len(set(em_changes.CHANGE_TYPES.values())) == 22


def test_type_code_reverse_map():
    for name, code in em_changes.CHANGE_TYPES.items():
        assert em_changes.TYPE_BY_CODE[code] == name


def test_known_codes_match_eastmoney():
    """抽样核对几个官方编码，防止东财改版后静默错位。"""
    assert em_changes.CHANGE_TYPES["火箭发射"] == 8201
    assert em_changes.CHANGE_TYPES["大笔买入"] == 8193
    assert em_changes.CHANGE_TYPES["大笔卖出"] == 8194
    assert em_changes.CHANGE_TYPES["封涨停板"] == 4
    assert em_changes.CHANGE_TYPES["打开跌停板"] == 32
    assert em_changes.CHANGE_TYPES["有大买盘"] == 64
    assert em_changes.CHANGE_TYPES["60日新高"] == 8213


# ---------------------------------------------------------------------------
# 时间戳
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    "raw,expected",
    [
        ("95949", "09:59:49"),
        ("92431", "09:24:31"),
        ("150000", "15:00:00"),
        ("93003", "09:30:03"),
        ("144506", "14:45:06"),
    ],
)
def test_norm_time_restores_leading_zeros(raw, expected):
    assert em_changes._norm_time(raw) == expected


def test_norm_time_handles_junk():
    assert em_changes._norm_time("") == ""
    assert em_changes._norm_time(None) == ""
    assert em_changes._norm_time("abc") == ""


# ---------------------------------------------------------------------------
# 字段单位
# ---------------------------------------------------------------------------
def test_pct_is_ratio_converted_to_percent():
    """东财的涨跌幅是小数比例（0.032 → 3.2%），不是百分数。"""
    out = em_changes._normalize({
        "t": 8193, "c": "002467", "m": 0, "n": "二六三", "tm": "145554",
        "i": "1971412,7.70000,0.032215,15179872.40",
    })
    assert out is not None
    assert out["info"]["涨跌幅"] == pytest.approx(3.2215, rel=1e-3)
    assert out["pct"] == pytest.approx(3.2215, rel=1e-3)


def test_volume_unit_is_shares_not_lots():
    """成交量单位是「股」—— 1971412 股 × 7.70 元 = 15,179,872 元，与成交额吻合。"""
    out = em_changes._normalize({
        "t": 8193, "c": "002467", "m": 0, "n": "二六三", "tm": "145554",
        "i": "1971412,7.70000,0.032215,15179872.40",
    })
    assert out is not None
    vol = out["info"]["成交量"]
    amt = out["info"]["成交额"]
    assert vol == 1971412
    assert vol * out["info"]["价格"] == pytest.approx(amt, rel=1e-4)


def test_normalize_symbol_market_prefix():
    deep = em_changes._normalize({
        "t": 8193, "c": "002467", "m": 0, "n": "x", "tm": "145554", "i": "1,2,0.1,3",
    })
    sh = em_changes._normalize({
        "t": 8193, "c": "600397", "m": 1, "n": "x", "tm": "145554", "i": "1,2,0.1,3",
    })
    assert deep["symbol"] == "sz002467"
    assert sh["symbol"] == "sh600397"


def test_tone_mapping():
    up = em_changes._normalize({
        "t": 8193, "c": "1", "m": 0, "n": "x", "tm": "100000", "i": "1,2,0.1,3",
    })
    down = em_changes._normalize({
        "t": 8194, "c": "1", "m": 0, "n": "x", "tm": "100000", "i": "1,2,0.1,3",
    })
    flat = em_changes._normalize({
        "t": 16, "c": "1", "m": 0, "n": "x", "tm": "100000", "i": "1,2",
    })
    assert up["tone"] == "up"
    assert down["tone"] == "down"
    assert flat["tone"] == "flat"


def test_unknown_type_returns_none():
    assert em_changes._normalize({
        "t": 999999, "c": "1", "m": 0, "n": "x", "tm": "100000", "i": "1",
    }) is None


# ---------------------------------------------------------------------------
# 交易日推断
# ---------------------------------------------------------------------------
def test_resolve_trade_date_during_session():
    """交易日盘中（10:00）→ 当天。"""
    from data.trading_calendar import is_trading_day

    d = datetime(2026, 12, 17, 10, 0)
    if is_trading_day(d.date()):
        assert em_changes._resolve_trade_date(d) == ("2026-12-17", True)


def test_resolve_trade_date_after_close():
    """交易日收盘后（16:00）→ 仍是当天（接口当天数据仍在）。"""
    d = datetime(2026, 12, 17, 16, 0)
    date_str, is_today = em_changes._resolve_trade_date(d)
    assert date_str == "2026-12-17"
    assert is_today is True


def test_resolve_trade_date_non_trading_day():
    """非交易日（周六）→ 上一交易日，且 is_today=False。"""
    d = datetime(2026, 12, 19, 10, 0)   # 周六
    date_str, is_today = em_changes._resolve_trade_date(d)
    assert date_str == "2026-12-18"
    assert is_today is False


# ---------------------------------------------------------------------------
# 分组完整性
# ---------------------------------------------------------------------------
def test_kind_groups_cover_all_types():
    grouped = {k for ks in em_changes.KIND_GROUPS.values() for k in ks}
    assert grouped == set(em_changes.CHANGE_TYPES)


def test_up_down_kinds_have_no_overlap():
    assert not (em_changes.UP_KINDS & em_changes.DOWN_KINDS)
    assert not (em_changes.UP_KINDS & em_changes.NEUTRAL_KINDS)
    assert not (em_changes.DOWN_KINDS & em_changes.NEUTRAL_KINDS)


def test_up_down_cover_all_non_neutral():
    covered = em_changes.UP_KINDS | em_changes.DOWN_KINDS | em_changes.NEUTRAL_KINDS
    assert covered == set(em_changes.CHANGE_TYPES)


# ---------------------------------------------------------------------------
# 离线降级（不发网络请求）
# ---------------------------------------------------------------------------
def test_fetch_changes_rejects_unknown_kind():
    out = em_changes.fetch_changes(kinds=["不存在的标签"])
    assert out["available"] is False
    assert "不存在" in out["reason"]
    assert out["events"] == []


def test_fetch_changes_by_kind_shape():
    """不发真实请求，用 monkeypatch 替掉 _fetch_type。"""
    def fake_fetch(code: int, pagesize: int = 5000, timeout: int = 20):
        return [
            {"tm": "100001", "c": "002467", "m": 0, "n": "二六三", "t": 8193,
             "i": "100,7.70,0.032,770.00"},
            {"tm": "100002", "c": "002584", "m": 0, "n": "西陇科学", "t": 8194,
             "i": "200,7.74,-0.051,1548.00"},
        ]

    orig = em_changes._fetch_type
    em_changes._fetch_type = fake_fetch
    try:
        out = em_changes.fetch_changes(kinds=["大笔买入", "大笔卖出"])
    finally:
        em_changes._fetch_type = orig

    assert out["available"] is True
    assert out["n_total"] == 4
    assert set(out["kinds"]) == {"大笔买入", "大笔卖出"}
    # 时间倒序
    assert out["events"][0]["time"] >= out["events"][-1]["time"]
    assert out["events"][0]["kind"] == "大笔卖出"


def test_fetch_changes_records_failed_types():
    def fake_fetch(code: int, pagesize: int = 5000, timeout: int = 20):
        if code == em_changes.CHANGE_TYPES["大笔买入"]:
            return []
        return [{"tm": "100001", "c": "1", "m": 0, "n": "x", "t": 8194, "i": "1,2,0.1,3"}]

    orig = em_changes._fetch_type
    em_changes._fetch_type = fake_fetch
    try:
        out = em_changes.fetch_changes(kinds=["大笔买入", "大笔卖出"])
    finally:
        em_changes._fetch_type = orig

    assert out["failed"] == ["大笔买入"]
    assert out["available"] is True
