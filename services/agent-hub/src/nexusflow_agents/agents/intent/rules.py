from __future__ import annotations

import re

from nexusflow_agents.agents.intent.schemas import IntentResult

GREETINGS = (
    "你好",
    "您好",
    "hi",
    "hello",
    "hey",
    "在吗",
    "谢谢",
    "感谢",
    "再见",
    "bye",
)

ACTION_HINTS = (
    "帮我",
    "生成",
    "创建",
    "删除",
    "执行",
    "部署",
    "发送",
    "修改",
    "更新",
    "上传",
)

QUESTION_HINTS = (
    "?",
    "？",
    "怎么",
    "如何",
    "为什么",
    "是什么",
    "哪些",
    "多少",
    "是否",
    "能否",
    "介绍",
    "解释",
    "区别",
)

# 结构化数据问题：命中业务指标或统计措辞时走 NL2SQL 只读查询。
DATA_HINTS = (
    "统计",
    "总数",
    "数量",
    "多少条",
    "多少行",
    "几条",
    "排名",
    "排行",
    "销售额",
    "营收",
    "占比",
    "比例",
    "同比",
    "环比",
    "平均值",
    "均值",
    "求和",
    "明细",
    "数据库",
    "数据表",
    "sql",
)
# 文档类问题即便带指标词也应走知识库检索。
DOC_HINTS = ("文档", "知识库", "资料", "手册", "wiki")

_TOP_N = re.compile(r"\btop\s*\d{1,3}\b")


def _looks_like_data_query(lowered: str) -> bool:
    if any(hint in lowered for hint in DOC_HINTS):
        return False
    return bool(_TOP_N.search(lowered)) or any(
        hint in lowered for hint in DATA_HINTS
    )


def match_skill(message: str, skills: list[str] | None) -> str | None:
    """Cheap keyword match used by the no-LLM fallback."""
    lowered = message.lower()
    for skill in sorted(skills or []):
        candidates = {
            skill.lower(),
            skill.split(".")[-1].lower(),
            skill.replace(".", " ").lower(),
        }
        if any(candidate and candidate in lowered for candidate in candidates):
            return skill
    return None


def classify_rules(
    message: str, skills: list[str] | None = None
) -> IntentResult:
    """Deterministic fallback used when no LLM is configured or it fails."""
    text = message.strip()
    lowered = text.lower()
    has_question = any(hint in lowered for hint in QUESTION_HINTS)

    if not text:
        return IntentResult(
            intent="clarify",
            confidence=0.9,
            need_retrieval=False,
            reason="空消息，需要用户补充问题",
            source="rules",
        )

    if any(g in lowered for g in GREETINGS) and not has_question and len(text) <= 20:
        return IntentResult(
            intent="chitchat",
            confidence=0.8,
            need_retrieval=False,
            reason="检测到问候或寒暄",
            source="rules",
        )

    if skill := match_skill(text, skills):
        return IntentResult(
            intent="skill",
            confidence=0.75,
            need_retrieval=False,
            skill=skill,
            reason=f"命中技能 {skill}",
            source="rules",
        )

    if _looks_like_data_query(lowered):
        return IntentResult(
            intent="nl2sql",
            confidence=0.7,
            need_retrieval=False,
            reason="检测到结构化数据查询，转 NL2SQL 只读查询",
            source="rules",
        )

    if any(a in text for a in ACTION_HINTS) and not has_question:
        return IntentResult(
            intent="clarify",
            confidence=0.65,
            need_retrieval=False,
            reason="检测到操作类请求，当前版本暂不支持，需向用户澄清",
            source="rules",
        )

    if len(text) <= 3 and not has_question:
        return IntentResult(
            intent="clarify",
            confidence=0.55,
            need_retrieval=False,
            reason="问题过短且意图不明确",
            source="rules",
        )

    return IntentResult(
        intent="knowledge_qa",
        confidence=0.7,
        need_retrieval=True,
        reason="默认按知识库问答处理",
        source="rules",
    )
