"""AstrBot QQ <-> Minecraft Dual-Brain Bot Bridge Plugin (GPL-3.0-or-later).

Connects QQ (via AstrBot + OneBot v11 / NapCat / SnowLuma) to the local
mc-dual-brain-bot HTTP bridge (http://127.0.0.1:8777):
  - /mc 状态      Query live position, health, inventory, and active goal
  - /mc 问 <话>   Forward natural language to the in-game bot (triggers GoalManager / Dialogue Brain)
  - /mc 目标 <话> Set or update the bot's autonomous goal directly from QQ
  - /mc 停        Stop current actions & clear active goal
"""
from __future__ import annotations

from typing import Any
import httpx

from astrbot.api import logger
from astrbot.api.event import AstrMessageEvent, filter
from astrbot.api.star import Context, Star, register
from astrbot.core.star.filter.command import GreedyStr

DEFAULTS: dict[str, Any] = {
    "bridge_url": "http://127.0.0.1:8777",
    "agent_name": "CompanionBot",
}


@register("astrbot_plugin_mc_dual_brain", "mc-dual-brain-bot", "QQ <-> Minecraft Dual-Brain Bot Bridge", "2.0.0", "")
class MCDualBrainBridge(Star):
    def __init__(self, context: Context, config: dict | None = None):
        super().__init__(context)
        cfg = {**DEFAULTS, **(config or {})}
        self.base = str(cfg["bridge_url"]).rstrip("/")
        self.agent = str(cfg["agent_name"])
        self.client = httpx.AsyncClient(timeout=httpx.Timeout(30.0, connect=3.0))

    @filter.command("mc")
    async def cmd_mc(self, event: AstrMessageEvent, args: GreedyStr = ""):
        raw = str(args or "").strip()
        try:
            if not raw or raw in ("状态", "status"):
                r = (await self.client.get(f"{self.base}/status")).json()
                st = (r.get("state") or {}).get("gameplay") or {}
                pos = st.get("position") or {}
                yield event.plain_result(
                    f"[{self.agent}] 在线={r.get('connected')} 位置=({pos.get('x')},{pos.get('y')},{pos.get('z')}) "
                    f"血量={st.get('health')}/20 饥饿={st.get('hunger')}/20\n当前目标：{r.get('goal') or '无'}"
                )
                return
            if raw.startswith("目标 "):
                goal = raw[3:].strip()
                await self.client.post(f"{self.base}/goal", json={"goal": goal})
                yield event.plain_result(f"已下发新目标：{goal}")
                return
            if raw in ("停", "stop"):
                await self.client.post(f"{self.base}/stop", json={})
                yield event.plain_result("已让机器人停下当前目标。")
                return
            msg = raw[2:].strip() if raw.startswith("问 ") else raw
            sender = event.get_sender_name() or "QQ玩家"
            r = (await self.client.post(f"{self.base}/say", json={"from": sender, "message": msg})).json()
            replies = [x for x in (r.get("replies") or []) if x and not x.startswith("[进度")]
            yield event.plain_result("\n".join(replies[:3]) if replies else "已转达给游戏内机器人。")
        except Exception as exc:
            logger.warning("[mc_dual_brain] bridge error: %s", exc)
            yield event.plain_result(f"MC 桥接暂不可用：{exc}")
