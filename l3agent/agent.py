"""Agent 核心循环。

一个最小的 ReAct 式循环：

    用户输入 → 模型输出
                 ├─ 只有文本 → 结束，返回最终回答
                 └─ 有工具调用 → 逐个执行工具 → 结果回填 → 再次调用模型
                                              （超过 max_steps 强制停下）

循环本身不知道模型是哪家、工具是什么，因此 Provider / Tool / 记忆与策略
都可以独立替换或扩展（见 README 的“扩展点”）。

run() 等完整结果；run_stream() 走提供方的流式接口，边生成边产出 AgentEvent。
两者共用同一个循环，只是取模型输出的方式不同。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Generator, Iterable, Iterator, Literal, Sequence

from .messages import Message, ToolCall
from .providers.base import Provider, ProviderResponse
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
class AgentEvent:
    """run_stream() 产出的一个事件。

    type 取值：
        ``"text"``        模型输出的一段增量文本，见 text
        ``"tool_call"``   模型请求执行一个工具，见 tool_call
        ``"tool_result"`` 一个工具执行完毕，见 tool_result（工具名, 结果内容）
        ``"final"``       本轮结束，见 result（完整的 RunResult）；总是最后一个事件
    """

    type: Literal["text", "tool_call", "tool_result", "final"]
    text: str = ""
    tool_call: ToolCall | None = None
    tool_result: tuple[str, str] | None = None
    result: RunResult | None = None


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
        """跑一轮，等完整结果。"""
        result: RunResult | None = None
        for event in self._loop(user_input, stream=False):
            if event.type == "final":
                result = event.result
        if result is None:  # 不会发生：_loop 总是以 final 事件收尾
            raise RuntimeError("Agent 循环没有产出最终结果")
        return result

    def run_stream(self, user_input: str) -> Iterator[AgentEvent]:
        """流式版 run()：边生成边产出 AgentEvent，最后一个事件是 final。

        文本增量来自 ``provider.generate_stream()``；只实现了 generate() 的提供方
        会退化成一次性产出整段文本。生成器是惰性的：开始迭代才会发起模型调用。
        """
        return self._loop(user_input, stream=True)

    def _loop(self, user_input: str, stream: bool) -> Iterator[AgentEvent]:
        messages: list[Message] = [Message(role="system", content=self.config.system_prompt)]
        messages.extend(self.history)
        messages.append(Message(role="user", content=user_input))

        specs = self.tools.specs()
        steps: list[Step] = []

        for index in range(1, self.config.max_steps + 1):
            step = Step(index=index)
            steps.append(step)
            if stream:
                response = yield from self._stream_model(messages, specs)
            else:
                response = self.provider.generate(messages, specs)
            calls = list(response.tool_calls)
            step.text = response.text
            step.tool_calls = calls
            messages.append(Message(role="assistant", content=response.text, tool_calls=calls))

            if not calls:
                self._remember(messages)
                yield AgentEvent(
                    type="final",
                    result=RunResult(
                        text=response.text,
                        steps=steps,
                        stopped_reason="final",
                        messages=messages,
                    ),
                )
                return

            for call in calls:
                yield AgentEvent(type="tool_call", tool_call=call)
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
                yield AgentEvent(type="tool_result", tool_result=(call.name, content))

        self._remember(messages)
        last_text = steps[-1].text if steps else ""
        yield AgentEvent(
            type="final",
            result=RunResult(
                text=last_text or "达到最大步数上限，未得到最终回答。",
                steps=steps,
                stopped_reason="max_steps",
                messages=messages,
            ),
        )

    def _stream_model(
        self,
        messages: Sequence[Message],
        specs: Sequence[dict[str, Any]],
    ) -> Generator[AgentEvent, None, ProviderResponse]:
        """调用流式提供方：把文本增量包装成 text 事件，并透传完整响应。"""
        chunks = self.provider.generate_stream(messages, specs)
        while True:
            try:
                delta = next(chunks)
            except StopIteration as stop:
                if stop.value is None:
                    raise TypeError(
                        "generate_stream() 结束时必须 return 完整的 ProviderResponse"
                    ) from None
                return stop.value
            if delta:
                yield AgentEvent(type="text", text=delta)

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
