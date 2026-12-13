"""任何 OpenAI 兼容的 ``/chat/completions`` 端点（云端或本地推理服务）。

配置全部来自环境变量，密钥不会出现在代码、异常信息或日志里：

===========================  ==========================================
环境变量                      含义
===========================  ==========================================
``L3AGENT_BASE_URL``         默认 ``https://api.openai.com/v1``
``L3AGENT_API_KEY``          本地推理服务可留空
``L3AGENT_MODEL``            默认 ``gpt-4o-mini``
===========================  ==========================================

只用标准库 ``urllib``，不引入第三方 SDK。
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Any, Sequence

from ..messages import Message, ToolCall
from .base import Provider, ProviderError, ProviderResponse

DEFAULT_BASE_URL = "https://api.openai.com/v1"
DEFAULT_MODEL = "gpt-4o-mini"


class OpenAICompatProvider(Provider):
    """通过 HTTP 调用 OpenAI 兼容接口的提供方。"""

    name = "openai"

    def __init__(
        self,
        base_url: str | None = None,
        api_key: str | None = None,
        model: str | None = None,
        timeout: float = 60.0,
        extra_body: dict[str, Any] | None = None,
    ) -> None:
        self.base_url = (
            base_url or os.environ.get("L3AGENT_BASE_URL") or DEFAULT_BASE_URL
        ).rstrip("/")
        self.api_key = api_key if api_key is not None else os.environ.get("L3AGENT_API_KEY", "")
        self.model = model or os.environ.get("L3AGENT_MODEL") or DEFAULT_MODEL
        self.timeout = timeout
        self.extra_body = dict(extra_body or {})

    @property
    def endpoint(self) -> str:
        return f"{self.base_url}/chat/completions"

    def build_payload(
        self,
        messages: Sequence[Message],
        tools: Sequence[dict[str, Any]],
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": [message.to_wire() for message in messages],
        }
        if tools:
            payload["tools"] = list(tools)
            payload["tool_choice"] = "auto"
        payload.update(self.extra_body)
        return payload

    def generate(
        self,
        messages: Sequence[Message],
        tools: Sequence[dict[str, Any]],
    ) -> ProviderResponse:
        body = json.dumps(self.build_payload(messages, tools), ensure_ascii=False).encode("utf-8")
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        request = urllib.request.Request(self.endpoint, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                text = response.read().decode("utf-8")
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:500]
            raise ProviderError(f"HTTP {exc.code} from {self.endpoint}: {detail}") from exc
        except urllib.error.URLError as exc:
            raise ProviderError(f"无法连接 {self.endpoint}: {exc.reason}") from exc
        return self.parse_response(text)

    @staticmethod
    def parse_response(body: str) -> ProviderResponse:
        """把 OpenAI 兼容响应解析成 ProviderResponse。"""
        try:
            data = json.loads(body)
            message = data["choices"][0]["message"]
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise ProviderError(f"响应格式不符合 OpenAI 兼容约定: {exc}") from exc

        calls: list[ToolCall] = []
        for raw in message.get("tool_calls") or []:
            function = raw.get("function") or {}
            arguments = function.get("arguments") or "{}"
            if isinstance(arguments, str):
                try:
                    parsed = json.loads(arguments)
                except ValueError:
                    parsed = {}
            else:
                parsed = dict(arguments)
            if not isinstance(parsed, dict):
                parsed = {}
            calls.append(
                ToolCall(
                    id=raw.get("id") or f"call_{len(calls)}",
                    name=function.get("name", ""),
                    arguments=parsed,
                )
            )

        return ProviderResponse(
            text=message.get("content") or "",
            tool_calls=calls,
            raw=data,
        )
