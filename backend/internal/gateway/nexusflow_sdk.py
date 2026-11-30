"""NexusFlow 沙箱 SDK（仅依赖标准库）。

网关在执行 Python 沙箱前会把本文件写入 ``/tmp/nexusflow_sdk.py``，并注入：

- ``NEXUSFLOW_GATEWAY_URL``：回调网关地址
- ``NEXUSFLOW_TOKEN``：短时效、作用域受限的沙箱令牌
- ``NEXUSFLOW_KB_IDS`` / ``NEXUSFLOW_TOOLS``：允许访问的知识库与工具清单

脚本中可直接 ``import nexusflow_sdk``，然后调用 ``search`` / ``call_tool``。
"""

from __future__ import annotations

import json
import os
from urllib import error, parse, request

DEFAULT_INPUT_PATH = "/tmp/input.json"
STEP_MARKER = "__NEXUSFLOW_STEP__"


class SandboxSDKError(RuntimeError):
    """回调失败、令牌缺失或作用域不允许时抛出。"""


def gateway_url() -> str:
    return str(os.environ.get("NEXUSFLOW_GATEWAY_URL") or "").rstrip("/")


def available_tools() -> list[str]:
    return _split_env("NEXUSFLOW_TOOLS")


def kb_ids() -> list[str]:
    return _split_env("NEXUSFLOW_KB_IDS")


def step(
    label: str,
    detail: str = "",
    status: str = "done",
    round_number: int = 1,
) -> None:
    """上报一条结构化调试步骤，优先于普通 stdout 日志展示。"""
    payload = {
        "label": str(label or "步骤"),
        "detail": str(detail or ""),
        "status": str(status or "done"),
        "round": max(1, int(round_number or 1)),
    }
    print(
        STEP_MARKER + json.dumps(payload, ensure_ascii=False),
        flush=True,
    )


def load_input(path: str = DEFAULT_INPUT_PATH) -> dict:
    """读取网关写入的 ``/tmp/input.json``；不存在时返回空字典。"""
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {"value": data}


def search(
    query: str,
    top_k: int = 10,
    final_top_n: int = 5,
    kb_id: str | None = None,
    timeout: float = 20.0,
) -> dict:
    """调用网关混合检索，返回 ``{"chunks": [...], "trace_id": ...}``。"""
    payload: dict = {
        "query": str(query),
        "top_k": int(top_k),
        "final_top_n": int(final_top_n),
    }
    if kb_id:
        payload["kb_id"] = str(kb_id)
    return _post("/v1/sandbox/callback/search", payload, timeout)


def call_tool(name: str, payload: dict | None = None, timeout: float = 30.0) -> dict:
    """调用作用域内允许的网关工具（当前支持 ``search.query``）。"""
    tool = str(name or "").strip()
    if not tool:
        raise SandboxSDKError("tool name is required")
    path = "/v1/sandbox/callback/tools/" + parse.quote(tool, safe="")
    return _post(path, payload or {}, timeout)


def _split_env(name: str) -> list[str]:
    raw = str(os.environ.get(name) or "")
    return [item.strip() for item in raw.split(",") if item.strip()]


def _post(path: str, payload: dict, timeout: float) -> dict:
    base = gateway_url()
    token = str(os.environ.get("NEXUSFLOW_TOKEN") or "")
    if not base or not token:
        raise SandboxSDKError(
            "sandbox callback is not configured (NEXUSFLOW_GATEWAY_URL / NEXUSFLOW_TOKEN missing)"
        )
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = request.Request(
        base + path,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + token,
        },
    )
    try:
        with request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
    except error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise SandboxSDKError(
            f"NexusFlow callback failed: HTTP {exc.code} {detail[:300]}"
        ) from exc
    except error.URLError as exc:
        raise SandboxSDKError(f"NexusFlow callback unreachable: {exc.reason}") from exc
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise SandboxSDKError("NexusFlow callback returned invalid JSON") from exc
    return data if isinstance(data, dict) else {"result": data}
