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
``generate()`` 走一次性响应，``generate_stream()`` 走 ``stream=true`` 的 SSE 响应。
"""

from __future__ import annotations

import http.client
import json
import os
import urllib.error
import urllib.request
from typing import Any, Generator, Iterable, Iterator, Sequence

from ..messages import Message, ToolCall
from .base import Provider, ProviderError, ProviderResponse

DEFAULT_BASE_URL = "https://api.openai.com/v1"
DEFAULT_MODEL = "gpt-4o-mini"


def _parse_arguments(arguments: Any) -> dict[str, Any]:
    """把 tool_call 的 arguments（通常是 JSON 字符串）解析成字典；解析不了就返回空字典。"""
    if isinstance(arguments, str):
        try:
            parsed = json.loads(arguments or "{}")
        except ValueError:
            return {}
    elif isinstance(arguments, dict):
        parsed = dict(arguments)
    else:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _read_blocks(response: Any, size: int = 8192) -> Iterator[bytes]:
    """把响应体按“当前已经到达的字节”分块读出，不等到收满。

    不直接按行迭代响应对象：流被截断时（chunked 响应没发结束块就断开），
    迭代会安静地结束，半截内容会被当成完整回答；readinto() 则会抛 IncompleteRead。
    """
    buffer = bytearray(size)
    while True:
        count = response.readinto(buffer)
        if not count:
            return
        yield bytes(buffer[:count])


def _iter_lines(blocks: Iterable[bytes]) -> Iterator[bytes]:
    """把任意分块的字节流切成行（以 ``\\n`` 结尾；块边界可以落在行中间）。"""
    pending = b""
    for block in blocks:
        *lines, pending = (pending + block).split(b"\n")
        yield from lines
    if pending:
        yield pending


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

    def generate_stream(
        self,
        messages: Sequence[Message],
        tools: Sequence[dict[str, Any]],
    ) -> Generator[str, None, ProviderResponse]:
        """流式调用：边读 SSE 数据块边 yield 文本增量，最后 return 完整结果。"""
        payload = self.build_payload(messages, tools)
        payload["stream"] = True
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        request = urllib.request.Request(self.endpoint, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return (yield from self._read_stream(_read_blocks(response)))
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:500]
            raise ProviderError(f"HTTP {exc.code} from {self.endpoint}: {detail}") from exc
        except (OSError, http.client.HTTPException) as exc:  # 连接中断、超时、响应不完整
            raise ProviderError(f"读取 {self.endpoint} 的流式响应失败: {exc}") from exc

    @staticmethod
    def _read_stream(blocks: Iterable[bytes]) -> Generator[str, None, ProviderResponse]:
        """解析 SSE 行（``data: {...}``），yield 文本增量，最后 return 完整结果。

        工具调用在流里是按 index 分片下发的（先 id / name，arguments 字符串再逐段拼接），
        这里累积到流结束再一次性解析成 ToolCall。
        """
        text_parts: list[str] = []
        partial_calls: dict[int, dict[str, str]] = {}
        finish_reason: str | None = None
        usage: Any = None
        chunks = 0

        for raw_line in _iter_lines(blocks):
            line = raw_line.decode("utf-8", "replace").strip()
            if not line or line.startswith(":") or not line.startswith("data:"):
                continue  # 空行、注释（心跳）、event:/id: 等字段
            data = line[5:].strip()
            if data == "[DONE]":
                break
            if not data:
                continue
            try:
                chunk = json.loads(data)
            except ValueError as exc:
                raise ProviderError(f"无法解析流式数据块: {data[:200]}") from exc
            if not isinstance(chunk, dict):
                raise ProviderError(f"流式数据块不是 JSON 对象: {data[:200]}")

            error = chunk.get("error")
            if error:
                message = error.get("message") if isinstance(error, dict) else error
                raise ProviderError(f"流式响应报错: {message}")

            choices = chunk.get("choices") or []
            if not choices:  # 例如只带 usage 的收尾块
                usage = chunk.get("usage") or usage
                continue
            chunks += 1
            choice = choices[0]
            delta = choice.get("delta") or {}
            content = delta.get("content")
            if isinstance(content, str) and content:
                text_parts.append(content)
                yield content
            for raw_call in delta.get("tool_calls") or []:
                index = raw_call.get("index", 0)
                if not isinstance(index, int):
                    index = 0
                partial = partial_calls.setdefault(index, {"id": "", "name": "", "arguments": ""})
                if raw_call.get("id"):
                    partial["id"] = raw_call["id"]
                function = raw_call.get("function") or {}
                if function.get("name"):
                    partial["name"] = function["name"]
                arguments = function.get("arguments")
                if isinstance(arguments, str):
                    partial["arguments"] += arguments
            if choice.get("finish_reason"):
                finish_reason = choice["finish_reason"]

        if not chunks:
            raise ProviderError("流式响应为空：没有收到任何数据块（服务端可能不支持 stream=true）")

        calls = [
            ToolCall(
                id=partial["id"] or f"call_{position}",
                name=partial["name"],
                arguments=_parse_arguments(partial["arguments"]),
            )
            for position, partial in enumerate(partial_calls[key] for key in sorted(partial_calls))
        ]
        raw: dict[str, Any] = {"stream": True, "chunks": chunks, "finish_reason": finish_reason}
        if usage is not None:
            raw["usage"] = usage
        return ProviderResponse(text="".join(text_parts), tool_calls=calls, raw=raw)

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
            calls.append(
                ToolCall(
                    id=raw.get("id") or f"call_{len(calls)}",
                    name=function.get("name", ""),
                    arguments=_parse_arguments(function.get("arguments")),
                )
            )

        return ProviderResponse(
            text=message.get("content") or "",
            tool_calls=calls,
            raw=data,
        )
