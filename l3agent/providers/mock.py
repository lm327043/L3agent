"""确定性的离线替身：不联网、不需要任何密钥。

它只做一件事——证明 Agent 循环和工具调用链路是通的。
规则很简单：

1. 用户消息命中某条规则、且对应工具已注册 → 返回一次 tool_call；
2. 上一条消息是工具结果 → 把结果整理成一句最终回答；
3. 其余情况 → 返回一句回声。

注意：MockProvider 不具备任何真实模型能力，不要用它评估效果。
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass
from typing import Any, Callable, Generator, Sequence

from ..messages import Message, ToolCall
from .base import Provider, ProviderResponse


@dataclass(frozen=True)
class MockRule:
    """一条“用户说什么 → 调哪个工具”的规则。"""

    tool: str
    pattern: re.Pattern[str]
    build_arguments: Callable[[re.Match[str]], dict[str, Any]]


DEFAULT_RULES: tuple[MockRule, ...] = (
    MockRule(
        tool="get_time",
        pattern=re.compile(r"(几点|时间|time|date)", re.IGNORECASE),
        build_arguments=lambda _m: {},
    ),
    MockRule(
        tool="calculate",
        pattern=re.compile(r"(-?\d+(?:\.\d+)?(?:\s*[-+*/%]\s*-?\d+(?:\.\d+)?)+)"),
        build_arguments=lambda m: {"expression": m.group(1)},
    ),
    MockRule(
        tool="read_file",
        pattern=re.compile(
            r"(?:读取|read)\s*(?:文件|file)\s*[\"']?([^\s\"']+)[\"']?",
            re.IGNORECASE,
        ),
        build_arguments=lambda m: {"path": m.group(1)},
    ),
)


class MockProvider(Provider):
    """离线替身提供方。"""

    name = "mock"

    def __init__(
        self,
        rules: Sequence[MockRule] | None = None,
        stream_chunk_size: int = 4,
        stream_delay: float = 0.0,
    ) -> None:
        self._rules: tuple[MockRule, ...] = tuple(rules) if rules is not None else DEFAULT_RULES
        self._counter = 0
        self._chunk_size = max(1, stream_chunk_size)
        self._stream_delay = max(0.0, stream_delay)

    def generate(
        self,
        messages: Sequence[Message],
        tools: Sequence[dict[str, Any]],
    ) -> ProviderResponse:
        available = {
            spec.get("function", {}).get("name")
            for spec in tools
            if isinstance(spec, dict)
        }
        last = messages[-1]

        if last.role == "tool":
            return ProviderResponse(
                text=f"工具 {last.name} 返回：{last.content}",
                raw={"mock": True},
            )

        if last.role == "user":
            for rule in self._rules:
                if rule.tool not in available:
                    continue
                match = rule.pattern.search(last.content)
                if match is None:
                    continue
                self._counter += 1
                return ProviderResponse(
                    tool_calls=[
                        ToolCall(
                            id=f"call_{self._counter}",
                            name=rule.tool,
                            arguments=rule.build_arguments(match),
                        )
                    ],
                    raw={"mock": True},
                )

        return ProviderResponse(
            text=f"[mock] 没有匹配到可用工具，原样回声：{last.content}",
            raw={"mock": True},
        )

    def generate_stream(
        self,
        messages: Sequence[Message],
        tools: Sequence[dict[str, Any]],
    ) -> Generator[str, None, ProviderResponse]:
        """把 generate() 的文本切成小块依次产出；stream_delay 用来模拟生成速度。"""
        response = self.generate(messages, tools)
        text = response.text
        for start in range(0, len(text), self._chunk_size):
            if start and self._stream_delay:
                time.sleep(self._stream_delay)
            yield text[start : start + self._chunk_size]
        return response
