#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""On-demand live progress watcher for the Minecraft Dual-Brain AI Bot.

Pulls live bot telemetry from the local bridge (/status) and optional systemd
journal over SSH (or direct HTTP), prints a structured console snapshot, and
optionally invokes a local Claude Code / DeepSeek runner for an AI progress
diagnosis. Zero hardcoded IPs, zero hardcoded secrets, zero background daemon.

Usage:
  python tools/watch_mc_progress.py --ssh-alias my-mc-host --once
  python tools/watch_mc_progress.py --ssh-alias my-mc-host --once --deepseek
  python tools/watch_mc_progress.py --ssh-alias my-mc-host --interval 30 --rounds 10
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any


def fetch_status_via_http(url: str, timeout: int = 10) -> dict[str, Any]:
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def fetch_status_via_ssh(
    ssh_alias: str,
    bridge_url: str,
    ssh_config: str | None = None,
    known_hosts: str | None = None,
    log_lines: int = 25,
) -> tuple[dict[str, Any], str]:
    cmd = ["ssh"]
    if ssh_config:
        cmd += ["-F", ssh_config]
    if known_hosts:
        cmd += ["-o", f"UserKnownHostsFile={known_hosts}"]
    remote_cmd = (
        f"curl -s {bridge_url} ; echo '' ; echo '___LOG_SPLIT___' ; "
        f"journalctl -u mc-bot -n {log_lines} --no-pager 2>/dev/null || true"
    )
    cmd += [ssh_alias, remote_cmd]
    out = subprocess.check_output(cmd, text=True, encoding="utf-8", errors="replace", timeout=25)
    parts = out.split("___LOG_SPLIT___", 1)
    status_data = json.loads(parts[0].strip())
    logs = parts[1].strip() if len(parts) > 1 else ""
    return status_data, logs


def summarize_snapshot(data: dict[str, Any]) -> str:
    state = data.get("state") or {}
    gameplay = state.get("gameplay") or {}
    pos = gameplay.get("position") or {}
    action = state.get("action") or {}
    inv = (state.get("inventory") or {}).get("counts") or {}
    key_mats = {
        k: inv[k]
        for k in (
            "oak_planks",
            "oak_log",
            "cobblestone",
            "oak_door",
            "glass",
            "glass_pane",
            "torch",
            "crafting_table",
            "furnace",
            "chest",
            "white_bed",
        )
        if k in inv
    }
    recent = [r.get("text", "") for r in (data.get("recent") or [])[-6:]]
    lines = [
        f"Agent: {data.get('agent', 'unknown')} | Connected: {data.get('connected')}",
        f"Pos: ({pos.get('x')}, {pos.get('y')}, {pos.get('z')}) | "
        f"HP: {gameplay.get('health')} | Food: {gameplay.get('hunger')} | "
        f"Time: {gameplay.get('timeLabel')}",
        f"Action: {action.get('current')} (kind={action.get('kind')}, idle={action.get('isIdle')})",
        f"Key Materials: {json.dumps(key_mats, ensure_ascii=False)}",
        "Recent Chat/Progress:",
    ]
    for msg in recent:
        lines.append(f"  - {msg}")
    return "\n".join(lines)


def analyze_with_deepseek(summary: str, logs: str, runner_path: str) -> str:
    prompt = (
        "你是 Minecraft AI 机器人实时监工。根据下面最新快照与日志，用不超过 4 行中文输出："
        "1) 当前施工阶段与消耗材料变化；2) 双脑批量队列/后台预取是否顺畅；3) 有无卡死/缺料/报错风险及建议。\n\n"
        f"[SNAPSHOT]\n{summary}\n\n[RECENT_LOGS]\n{logs[-2500:]}"
    )
    cmd = [sys.executable, runner_path, "batch", "--mode", "api", "--concurrency", "1", "--task", prompt]
    out = subprocess.check_output(cmd, text=True, encoding="utf-8", errors="replace", timeout=60)
    return out.strip()


def main() -> int:
    parser = argparse.ArgumentParser(description="On-demand Minecraft Dual-Brain Bot Progress Watcher")
    parser.add_argument("--ssh-alias", default=os.environ.get("MC_BOT_SSH_ALIAS", ""), help="SSH host alias")
    parser.add_argument("--ssh-config", default=os.environ.get("MC_BOT_SSH_CONFIG", ""), help="Optional SSH config path")
    parser.add_argument("--known-hosts", default=os.environ.get("MC_BOT_KNOWN_HOSTS", ""), help="Optional known_hosts path")
    parser.add_argument("--bridge-url", default="http://127.0.0.1:8777/status", help="Bot bridge status URL")
    parser.add_argument("--once", action="store_true", help="Run a single check and exit")
    parser.add_argument("--interval", type=int, default=30, help="Polling interval in seconds")
    parser.add_argument("--rounds", type=int, default=5, help="Max rounds when not --once")
    parser.add_argument("--deepseek", action="store_true", help="Summarize progress using local Claude Code DeepSeek runner")
    parser.add_argument(
        "--runner",
        default=os.environ.get("CLAUDE_RUNNER_PATH", ""),
        help="Path to claude_runner.py for --deepseek mode",
    )
    args = parser.parse_args()

    rounds = 1 if args.once else max(1, args.rounds)
    for i in range(rounds):
        ts = time.strftime("%H:%M:%S")
        print(f"\n=== [{ts}] Check {i + 1}/{rounds} ===")
        if args.ssh_alias:
            data, logs = fetch_status_via_ssh(
                args.ssh_alias,
                args.bridge_url,
                args.ssh_config or None,
                args.known_hosts or None,
            )
        else:
            data = fetch_status_via_http(args.bridge_url)
            logs = ""

        summary = summarize_snapshot(data)
        print(summary)

        if args.deepseek:
            runner = args.runner
            if not runner:
                default_runner = Path(__file__).resolve().parents[3] / "ops" / "agent-bridge" / "claude_runner.py"
                if default_runner.exists():
                    runner = str(default_runner)
            if runner and Path(runner).exists():
                print("\n--- DeepSeek Diagnosis ---")
                print(analyze_with_deepseek(summary, logs, runner))
            else:
                print("\n[warn] --deepseek requested but claude_runner.py not found; pass --runner <path>.")

        if i + 1 < rounds:
            time.sleep(args.interval)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
