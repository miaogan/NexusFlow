from __future__ import annotations

from nexusflow_agents.agents.intent.rules import classify_rules


def test_greeting_is_chitchat() -> None:
    result = classify_rules("你好")
    assert result.intent == "chitchat"
    assert result.need_retrieval is False


def test_question_is_knowledge_qa() -> None:
    result = classify_rules("NexusFlow 的检索链路是如何工作的？")
    assert result.intent == "knowledge_qa"
    assert result.need_retrieval is True


def test_greeting_with_question_is_not_chitchat() -> None:
    result = classify_rules("你好，请问检索链路怎么工作？")
    assert result.intent == "knowledge_qa"


def test_unsupported_action_needs_clarification() -> None:
    result = classify_rules("帮我删除所有文档")
    assert result.intent == "clarify"
    assert result.need_retrieval is False


def test_short_ambiguous_message_needs_clarification() -> None:
    result = classify_rules("这个呢")
    assert result.intent == "clarify"


def test_skill_keyword_routes_to_skill() -> None:
    result = classify_rules(
        "please translate this paragraph", ["translate", "expense.approval"]
    )
    assert result.intent == "skill"
    assert result.skill == "translate"
    assert result.need_retrieval is False


def test_unknown_skill_is_not_selected() -> None:
    result = classify_rules("please translate this paragraph", ["expense.approval"])
    assert result.intent == "knowledge_qa"
    assert result.skill is None


def test_data_metric_question_routes_to_nl2sql() -> None:
    result = classify_rules("统计一下上个月各产品的销售额排名")
    assert result.intent == "nl2sql"
    assert result.need_retrieval is False


def test_document_question_with_metric_word_stays_knowledge_qa() -> None:
    result = classify_rules("文档里对订单数量的统计是怎么解释的？")
    assert result.intent == "knowledge_qa"
    assert result.need_retrieval is True
