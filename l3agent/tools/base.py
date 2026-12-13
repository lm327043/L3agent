"""工具定义与注册表。

一个 Tool = 名称 + 描述 + JSON Schema 参数 + 一个普通 Python 函数。
注册表负责生成模型可读的规格，并在真正执行前做参数校验。
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Callable, Iterable


class ToolError(Exception):
    """工具执行失败。Agent 会把它转成一条工具结果交回模型，让循环有机会自我修正。"""


@dataclass(frozen=True)
class Tool:
    name: str
    description: str
    parameters: dict[str, Any]
    handler: Callable[..., Any]

    def spec(self) -> dict[str, Any]:
        """模型可读的工具规格（OpenAI function calling 格式）。"""
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            },
        }

    def validate(self, arguments: dict[str, Any]) -> None:
        schema = self.parameters or {}
        properties = schema.get("properties", {}) or {}
        required = schema.get("required", []) or []
        missing = [key for key in required if key not in arguments]
        if missing:
            raise ToolError(f"缺少必填参数: {missing}")
        if schema.get("additionalProperties") is not True:
            unknown = [key for key in arguments if key not in properties]
            if unknown:
                raise ToolError(f"未知参数: {unknown}")

    def invoke(self, arguments: dict[str, Any]) -> str:
        """校验参数并执行，返回可直接作为工具结果的字符串。"""
        if not isinstance(arguments, dict):
            raise ToolError("arguments 必须是对象")
        self.validate(arguments)
        try:
            result = self.handler(**arguments)
        except ToolError:
            raise
        except TypeError as exc:
            raise ToolError(f"参数不匹配: {exc}") from exc
        except Exception as exc:  # 工具内部异常不应炸掉整个循环
            raise ToolError(f"{type(exc).__name__}: {exc}") from exc
        if isinstance(result, str):
            return result
        return json.dumps(result, ensure_ascii=False, default=str)


class ToolRegistry:
    """按名称管理工具。"""

    def __init__(self, tools: Iterable[Tool] = ()) -> None:
        self._tools: dict[str, Tool] = {}
        for tool in tools:
            self.register(tool)

    def register(self, tool: Tool) -> Tool:
        if tool.name in self._tools:
            raise ValueError(f"工具已注册: {tool.name}")
        self._tools[tool.name] = tool
        return tool

    def get(self, name: str) -> Tool:
        try:
            return self._tools[name]
        except KeyError:
            raise ToolError(f"未注册的工具: {name}") from None

    def names(self) -> list[str]:
        return sorted(self._tools)

    def specs(self) -> list[dict[str, Any]]:
        return [self._tools[name].spec() for name in self.names()]

    def call(self, name: str, arguments: dict[str, Any]) -> str:
        return self.get(name).invoke(arguments)

    def __contains__(self, name: object) -> bool:
        return name in self._tools

    def __len__(self) -> int:
        return len(self._tools)
