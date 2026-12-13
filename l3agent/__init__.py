"""L3agent —— 零依赖、可离线运行的最小 Agent 运行时骨架。"""

from .agent import DEFAULT_SYSTEM_PROMPT, Agent, AgentConfig, AgentEvent, RunResult, Step
from .messages import Message, ToolCall
from .providers import (
    MockProvider,
    MockRule,
    OpenAICompatProvider,
    Provider,
    ProviderError,
    ProviderResponse,
)
from .tools import Tool, ToolError, ToolRegistry, build_default_registry

__version__ = "0.1.0"

__all__ = [
    "Agent",
    "AgentConfig",
    "AgentEvent",
    "RunResult",
    "Step",
    "DEFAULT_SYSTEM_PROMPT",
    "Message",
    "ToolCall",
    "Provider",
    "ProviderError",
    "ProviderResponse",
    "MockProvider",
    "MockRule",
    "OpenAICompatProvider",
    "Tool",
    "ToolError",
    "ToolRegistry",
    "build_default_registry",
    "__version__",
]
