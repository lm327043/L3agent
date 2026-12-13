"""内置工具：取时间、安全计算、受限读文件。

三个工具都刻意做得很小，用来演示“模型请求 → 工具执行 → 结果回填”这条链路。
"""

from __future__ import annotations

import ast
import operator
from datetime import datetime
from pathlib import Path
from typing import Callable

from .base import Tool, ToolError, ToolRegistry

# --------------------------------------------------------------------------- #
# get_time
# --------------------------------------------------------------------------- #


def _get_time() -> str:
    now = datetime.now().astimezone()
    return f"{now.isoformat(timespec='seconds')} ({now.strftime('%A')})"


def make_get_time() -> Tool:
    return Tool(
        name="get_time",
        description="获取当前本地时间（ISO 8601，含时区与星期）。",
        parameters={"type": "object", "properties": {}, "additionalProperties": False},
        handler=_get_time,
    )


# --------------------------------------------------------------------------- #
# calculate
# --------------------------------------------------------------------------- #

_BINARY_OPS: dict[type[ast.operator], Callable[[float, float], float]] = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
}
_UNARY_OPS: dict[type[ast.unaryop], Callable[[float], float]] = {
    ast.UAdd: operator.pos,
    ast.USub: operator.neg,
}
_MAX_DEPTH = 20


def _eval_node(node: ast.AST, depth: int = 0) -> float:
    if depth > _MAX_DEPTH:
        raise ToolError("表达式嵌套过深")
    if isinstance(node, ast.Expression):
        return _eval_node(node.body, depth + 1)
    if (
        isinstance(node, ast.Constant)
        and isinstance(node.value, (int, float))
        and not isinstance(node.value, bool)
    ):
        return node.value
    if isinstance(node, ast.BinOp) and type(node.op) in _BINARY_OPS:
        left = _eval_node(node.left, depth + 1)
        right = _eval_node(node.right, depth + 1)
        if isinstance(node.op, ast.Pow) and (abs(right) > 64 or abs(left) > 10**6):
            raise ToolError("幂运算规模过大")
        return _BINARY_OPS[type(node.op)](left, right)
    if isinstance(node, ast.UnaryOp) and type(node.op) in _UNARY_OPS:
        return _UNARY_OPS[type(node.op)](_eval_node(node.operand, depth + 1))
    raise ToolError("只支持数字和 + - * / // % ** 运算")


def _calculate(expression: str) -> str:
    try:
        tree = ast.parse(expression, mode="eval")
    except SyntaxError as exc:
        raise ToolError(f"无法解析表达式: {exc.msg}") from exc
    value = _eval_node(tree)
    return f"{expression} = {value}"


def make_calculate() -> Tool:
    return Tool(
        name="calculate",
        description="计算一个只含数字和 + - * / // % ** 的算术表达式。",
        parameters={
            "type": "object",
            "properties": {
                "expression": {
                    "type": "string",
                    "description": "算术表达式，例如 '1 + 2 * 3'",
                }
            },
            "required": ["expression"],
            "additionalProperties": False,
        },
        handler=_calculate,
    )


# --------------------------------------------------------------------------- #
# read_file
# --------------------------------------------------------------------------- #


def make_read_file(root: Path | str | None = None, max_bytes: int = 64 * 1024) -> Tool:
    """读文件工具，限定在 root（默认当前工作目录）之内。"""
    base = Path(root or Path.cwd()).resolve()

    def _read_file(path: str) -> str:
        target = (base / path).resolve()
        if not target.is_relative_to(base):
            raise ToolError(f"路径超出允许范围: {path}")
        if not target.is_file():
            raise ToolError(f"不是文件或不存在: {path}")
        size = target.stat().st_size
        if size > max_bytes:
            raise ToolError(f"文件过大 ({size} bytes > {max_bytes} bytes)")
        return target.read_text(encoding="utf-8", errors="replace")

    return Tool(
        name="read_file",
        description=f"读取 root 目录下的一个文本文件（相对路径，大小上限 {max_bytes} 字节）。",
        parameters={
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "相对于 root 的文件路径，例如 'README.md'",
                }
            },
            "required": ["path"],
            "additionalProperties": False,
        },
        handler=_read_file,
    )


# --------------------------------------------------------------------------- #
# 默认注册表
# --------------------------------------------------------------------------- #


def build_default_registry(root: Path | str | None = None) -> ToolRegistry:
    """内置三件套：get_time / calculate / read_file。"""
    return ToolRegistry([make_get_time(), make_calculate(), make_read_file(root)])
