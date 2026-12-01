from __future__ import annotations

from functools import lru_cache

from nexusflow_agents.agents.rag.core.config import get_settings
from nexusflow_agents.agents.rag.graph import ChatGraph, RetrievalOptions
from nexusflow_agents.agents.rag.services.chat import ChatService
from nexusflow_agents.agents.rag.services.corrected import HttpCorrectedAnswerProvider
from nexusflow_agents.agents.rag.services.hub_agents import (
    HubIntentClassifier,
    HubMemory,
    HubSummarizer,
)
from nexusflow_agents.agents.rag.services.llm import AnswerGenerator
from nexusflow_agents.agents.rag.services.nl2sql import NL2SQLService
from nexusflow_agents.agents.rag.services.query_plan import QueryPlanner
from nexusflow_agents.agents.rag.services.reasoning import ReasoningLoop
from nexusflow_agents.agents.rag.services.retrieval import GatewayRetriever
from nexusflow_agents.agents.rag.services.skills import SkillRouter
from nexusflow_agents.agents.rag.services.store import (
    ConversationStore,
    InMemoryConversationStore,
    PostgresConversationStore,
)
from nexusflow_agents.core.config import get_hub_settings
from nexusflow_agents.core.runtime import get_tools


@lru_cache
def get_store() -> ConversationStore:
    settings = get_settings()
    if settings.database_url:
        return PostgresConversationStore(settings.database_url)
    return InMemoryConversationStore()


@lru_cache
def get_generator() -> AnswerGenerator:
    settings = get_settings()
    return AnswerGenerator(
        base_url=settings.llm_base_url,
        api_key=settings.llm_api_key,
        model=settings.llm_model,
        timeout_seconds=settings.llm_timeout_seconds,
        max_context_chars=settings.max_context_chars,
        guardrail_token=settings.guardrail_token,
        guardrail_checked=bool(settings.guardrail_url),
    )


@lru_cache
def get_chat_graph() -> ChatGraph:
    settings = get_settings()
    retriever = GatewayRetriever(settings.gateway_url, settings.search_timeout_seconds)
    planner: QueryPlanner | None = None
    if settings.llm_enabled:
        planner = QueryPlanner(
            settings.llm_base_url,
            settings.llm_api_key,
            settings.llm_model,
            timeout_seconds=settings.query_plan_timeout_seconds,
            max_queries=settings.multi_query_max,
        )
    options = RetrievalOptions(
        multi_query_enabled=bool(planner) and settings.multi_query_enabled,
        max_queries=settings.multi_query_max,
        multi_query_min_results=settings.multi_query_min_results,
        hyde_enabled=bool(planner) and settings.hyde_enabled,
        hyde_min_results=settings.hyde_min_results,
        score_threshold=settings.score_threshold,
        adaptive_top_k=settings.adaptive_top_k_enabled,
    )
    return ChatGraph(retriever, get_generator(), planner=planner, options=options)


@lru_cache
def get_skill_router() -> SkillRouter:
    return SkillRouter()


@lru_cache
def get_reasoning() -> ReasoningLoop | None:
    hub_settings = get_hub_settings()
    if not hub_settings.reasoning_enabled:
        return None
    from nexusflow_agents.agents.rag.services.approvals import (
        approval_checker,
        get_approvals,
    )

    return ReasoningLoop(
        get_generator(),
        get_tools(),
        hub_settings,
        approval_checker=approval_checker(),
        approvals=get_approvals(),
    )


@lru_cache
def get_nl2sql() -> NL2SQLService:
    settings = get_settings()
    hub_settings = get_hub_settings()
    return NL2SQLService(
        hub_settings.workflow_url,
        hub_settings.workflow_service_token,
        timeout_seconds=settings.nl2sql_timeout_seconds,
        max_display_rows=settings.nl2sql_max_display_rows,
        enabled=settings.nl2sql_enabled,
    )


@lru_cache
def get_intent_classifier() -> HubIntentClassifier:
    return HubIntentClassifier()


@lru_cache
def get_summarizer() -> HubSummarizer:
    return HubSummarizer(budget_chars=get_settings().summary_budget_chars)


@lru_cache
def get_memory_client() -> HubMemory:
    return HubMemory(top_k=get_settings().memory_top_k)


@lru_cache
def get_corrected_provider() -> HttpCorrectedAnswerProvider:
    settings = get_settings()
    return HttpCorrectedAnswerProvider(
        settings.gateway_url,
        settings.corrected_timeout_seconds,
        settings.corrected_top_k,
    )


@lru_cache
def get_service() -> ChatService:
    return ChatService(
        get_store(),
        get_chat_graph(),
        get_settings(),
        get_intent_classifier(),
        get_summarizer(),
        get_memory_client(),
        get_corrected_provider(),
        get_reasoning(),
        get_skill_router(),
        nl2sql=get_nl2sql(),
    )
