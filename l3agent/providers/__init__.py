"""模型提供方：统一接口 + 离线替身 + OpenAI 兼容实现。"""

from .base import Provider, ProviderError, ProviderResponse
from .mock import DEFAULT_RULES, MockProvider, MockRule
from .openai_compat import OpenAICompatProvider

__all__ = [
    "Provider",
    "ProviderError",
    "ProviderResponse",
    "MockProvider",
    "MockRule",
    "DEFAULT_RULES",
    "OpenAICompatProvider",
]
