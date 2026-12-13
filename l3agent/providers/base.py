"""模型提供方抽象。

Agent 核心循环只依赖这里的 Provider 接口，
因此换模型、换推理后端（云端 / 端侧 / 离线替身）都不需要改循环本身。
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Sequence

from ..messages import Message, ToolCall


class ProviderError(RuntimeError):
    """模型提供方调用失败（网络、鉴权、响应格式等）。"""


@dataclass(slots=True)
class ProviderResponse:
    """一次模型输出：可能有文本，也可能有工具调用请求。"""

    text: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    raw: Any = None


class Provider(ABC):
    """所有模型后端的统一入口。"""

    name: str = "provider"

    @abstractmethod
    def generate(
        self,
        messages: Sequence[Message],
        tools: Sequence[dict[str, Any]],
    ) -> ProviderResponse:
        """根据消息历史和可用工具规格，返回一次模型输出。

        参数
        ----
        messages:
            完整消息历史（含 system）。实现方不应修改它。
        tools:
            工具规格列表，元素形如
            ``{"type": "function", "function": {"name", "description", "parameters"}}``。
            传空序列表示本轮不提供工具。
        """
