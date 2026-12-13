"""工具层：Tool 定义、注册表与内置工具。"""

from .base import Tool, ToolError, ToolRegistry
from .builtin import build_default_registry, make_calculate, make_get_time, make_read_file

__all__ = [
    "Tool",
    "ToolError",
    "ToolRegistry",
    "build_default_registry",
    "make_get_time",
    "make_calculate",
    "make_read_file",
]
