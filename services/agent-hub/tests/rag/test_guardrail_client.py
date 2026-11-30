from __future__ import annotations

import pytest

from nexusflow_agents.core import guardrail as guardrail_module
from nexusflow_agents.core.guardrail import GuardrailClient


class FakeResponse:
    def __init__(self, payload: dict) -> None:
        self._payload = payload

    def raise_for_status(self) -> None:
        return None

    def json(self) -> dict:
        return self._payload


def test_guardrail_client_parses_block_verdict(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict = {}

    def fake_post(url, json, headers, timeout):
        captured.update({"url": url, "json": json, "headers": headers})
        return FakeResponse(
            {
                "action": "block",
                "categories": [{"category": "porn", "score": 1.0}],
                "policy_version": "v1",
                "refusal": "blocked",
            }
        )

    monkeypatch.setattr(guardrail_module.httpx, "post", fake_post)
    client = GuardrailClient("http://gateway:8082", token="svc")

    verdict = client.check("bad text", "input", tenant_id="t1", trace_id="tr1")

    assert verdict.blocked
    assert verdict.categories == ["porn"]
    assert verdict.refusal == "blocked"
    assert captured["url"] == "http://gateway:8082/internal/guardrail/check"
    assert captured["headers"]["x-service-token"] == "svc"
    assert captured["headers"]["x-tenant-id"] == "t1"


def test_guardrail_client_disabled_skips_network(monkeypatch: pytest.MonkeyPatch) -> None:
    def fail_post(*args, **kwargs):
        raise AssertionError("disabled client must not call the network")

    monkeypatch.setattr(guardrail_module.httpx, "post", fail_post)
    client = GuardrailClient("")

    verdict = client.check("anything")

    assert not verdict.blocked
    assert verdict.action == "allow"


def test_guardrail_client_fail_open_and_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    def boom(*args, **kwargs):
        raise RuntimeError("unavailable")

    monkeypatch.setattr(guardrail_module.httpx, "post", boom)

    assert not GuardrailClient("http://x", fail_mode="open").check("t").blocked
    assert GuardrailClient("http://x", fail_mode="closed").check("t").blocked
