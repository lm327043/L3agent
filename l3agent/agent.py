"""Agent 核心循环。

一个最小的 ReAct 式循环：

    用户输入 → 模型输出
                 ├─ 只有文本 → 结束，返回最终回答
                 └─ 有工具调用 → 逐个执行工具 → 结果回填 → 再次调用模型
                                              （超过 max_steps 强制停下）

循环本身不知道模型是哪家、工具是什么，因此 Provider / Tool / 记忆与策略
都可以独立替换或扩展（见 README 的“扩展点”）。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterable

from .messages import Message, ToolCall
from .providers.base import Provider
from .tools.base import Tool, ToolError, ToolRegistry

DEFAULT_SYSTEM_PROMPT = (
    "你是一个运行在端侧的 Agent。"
    "需要外部信息或计算时，优先调用工具；拿到工具结果后再给出最终回答。"
)


@dataclass(slots=True)
class Step:
    """一次模型调用，以及它引发的工具执行。"""

    index: int
    text: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    tool_results: list[tuple[str, str]] = field(default_factory=list)  # (工具名, 结果内容)


@dataclass(slots=True)
class RunResult:
    """一次 run() 的完整结果。"""

    text: str
    steps: list[Step] = field(default_factory=list)
    stopped_reason: str = "final"  # final | max_steps
    messages: list[Message] = field(default_factory=list)

    @property
    def tool_names(self) -> list[str]:
        return [name for step in self.steps for name, _ in step.tool_results]


@dataclass(slots=True)
class AgentConfig:
    system_prompt: str = DEFAULT_SYSTEM_PROMPT
    max_steps: int = 6
    keep_history: bool = True


class Agent:
    """模型 + 工具 + 循环。"""

    def __init__(
        self,
        provider: Provider,
        tools: ToolRegistry | Iterable[Tool] | None = None,
        config: AgentConfig | None = None,
    ) -> None:
        self.provider = provider
        if isinstance(tools, ToolRegistry):
            self.tools = tools
        else:
            self.tools = ToolRegistry(tools or ())
        self.config = config or AgentConfig()
        self.history: list[Message] = []

    def reset(self) -> None:
        """清空多轮对话历史。"""
        self.history.clear()

    def run(self, user_input: str) -> RunResult:
        messages: list[Message] = [Message(role="system", content=self.config.system_prompt)]
        messages.extend(self.history)
        messages.append(Message(role="user", content=user_input))

        specs = self.tools.specs()
        steps: list[Step] = []

        for index in range(1, self.config.max_steps + 1):
            response = self.provider.generate(messages, specs)
            calls = list(response.tool_calls)
            step = Step(index=index, text=response.text, tool_calls=calls)
            messages.append(Message(role="assistant", content=response.text, tool_calls=calls))

            if not calls:
                steps.append(step)
                self._remember(messages)
                return RunResult(
                    text=response.text,
                    steps=steps,
                    stopped_reason="final",
                    messages=messages,
                )

            for call in calls:
                content = self._run_tool(call)
                step.tool_results.append((call.name, content))
                messages.append(
                    Message(
                        role="tool",
                        content=content,
                        tool_call_id=call.id,
                        name=call.name,
                    )
                )
            steps.append(step)

        self._remember(messages)
        last_text = steps[-1].text if steps else ""
        return RunResult(
            text=last_text or "达到最大步数上限，未得到最终回答。",
            steps=steps,
            stopped_reason="max_steps",
            messages=messages,
        )

    def _run_tool(self, call: ToolCall) -> str:
        """执行一次工具调用；失败时把错误当成结果交回模型，而不是中断循环。"""
        try:
            return self.tools.call(call.name, call.arguments)
        except ToolError as exc:
            return f"ERROR: {exc}"

    def _remember(self, messages: list[Message]) -> None:
        if self.config.keep_history:
            # 去掉开头的 system 提示词，下一轮会重新加上
            self.history = messages[1:]
