"""盘中进攻方向 API — 东财涨停池按行业聚合的攻击顺序。

端点（前端经 api.tools 代理访问）：
  GET /tools/attack-direction   实时进攻方向（板块攻击顺序排名）

数据/聚合在根项目 data/attack_direction.py（东财涨停池 + 行业聚合）。
"""

from __future__ import annotations

import sys
from pathlib import Path

from fastapi import APIRouter

_TREE_ROOT = Path(__file__).resolve().parents[4]  # trading 根

if str(_TREE_ROOT) not in sys.path:
    sys.path.insert(0, str(_TREE_ROOT))

router = APIRouter(prefix="/tools/attack-direction", tags=["attack-direction"])


@router.get("")
def attack_direction():
    """盘中进攻方向：实时涨停总数 + 按行业聚合的攻击顺序排名。"""
    from data.attack_direction import fetch_attack_direction

    return fetch_attack_direction()


def register_attack_direction_routes(app):  # pragma: no cover - 注册入口
    """Register 盘中进攻方向 routes on the FastAPI app."""
    app.include_router(router)
