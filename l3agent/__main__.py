"""命令行入口：``python -m l3agent``。

    python -m l3agent "现在几点"                 # 离线 Mock，单轮
    python -m l3agent --trace "1 + 2 * 3 等于几"  # 打印每一步模型输出与工具结果
    python -m l3agent --stream "现在几点"         # 边生成边打印
    python -m l3agent --list-tools               # 列出内置工具
    python -m l3agent                            # 交互模式
    python -m l3agent --provider openai "..."    # 走 OpenAI 兼容接口（读环境变量）
"""

from __future__ import annotations

import argparse
import sys
from typing import Iterable, Sequence

from . import __version__
from .agent import Agent, AgentConfig, AgentEvent, RunResult
from .providers import MockProvider, OpenAICompatProvider, Provider, ProviderError
from .tools import ToolRegistry, build_default_registry


def build_agent(provider_name: str = "mock", max_steps: int = 6, stream: bool = False) -> Agent:
    if provider_name == "openai":
        provider: Provider = OpenAICompatProvider()
    else:
        # 流式时放慢一点，否则 Mock 的输出瞬间打完，看不出“边生成边打印”
        provider = MockProvider(stream_delay=0.03 if stream else 0.0)
    return Agent(
        provider=provider,
        tools=build_default_registry(),
        config=AgentConfig(max_steps=max_steps),
    )


def print_trace(result: RunResult, stream=None) -> None:
    out = stream or sys.stdout
    for step in result.steps:
        print(f"[step {step.index}] model: {step.text or '(无文本，仅请求工具)'}", file=out)
        for call in step.tool_calls:
            print(f"    -> tool {call.name}({call.arguments})", file=out)
        for name, content in step.tool_results:
            print(f"    <- {name}: {content}", file=out)
    print(f"[stopped: {result.stopped_reason}]", file=out)


def print_stream(events: Iterable[AgentEvent], stream=None) -> RunResult | None:
    """边生成边打印文本增量，返回最终结果。"""
    out = stream or sys.stdout
    result: RunResult | None = None
    for event in events:
        if event.type == "text":
            print(event.text, end="", flush=True, file=out)
        elif event.type == "final":
            result = event.result
    print(file=out)
    return result


def respond(
    agent: Agent,
    prompt: str,
    *,
    trace: bool = False,
    stream: bool = False,
    prefix: str = "",
) -> None:
    """跑一轮并打印：流式时先打印 prefix，再边生成边输出；trace 追加每一步的明细。"""
    if stream:
        if prefix:
            print(prefix, end="", flush=True)
        result = print_stream(agent.run_stream(prompt))
        if trace and result is not None:
            print_trace(result)
        return
    result = agent.run(prompt)
    if trace:
        print_trace(result)
    else:
        print(f"{prefix}{result.text}")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="l3agent",
        description="零依赖的最小 Agent 运行时骨架（默认使用离线 Mock 提供方）。",
    )
    parser.add_argument("prompt", nargs="*", help="交给 Agent 的一句话；留空则进入交互模式")
    parser.add_argument("--provider", choices=("mock", "openai"), default="mock")
    parser.add_argument("--max-steps", type=int, default=6, help="单轮最多模型调用次数（默认 6）")
    parser.add_argument("--trace", action="store_true", help="打印每一步模型输出与工具结果")
    parser.add_argument("--stream", action="store_true", help="边生成边打印（流式输出）")
    parser.add_argument("--list-tools", action="store_true", help="列出已注册工具后退出")
    parser.add_argument("--version", action="version", version=f"l3agent {__version__}")
    args = parser.parse_args(argv)

    registry: ToolRegistry = build_default_registry()

    if args.list_tools:
        for spec in registry.specs():
            function = spec["function"]
            print(f"- {function['name']}: {function['description']}")
        return 0

    agent = build_agent(args.provider, args.max_steps, stream=args.stream)

    prompt = " ".join(args.prompt).strip()
    try:
        if prompt:
            respond(agent, prompt, trace=args.trace, stream=args.stream)
            return 0

        print(f"l3agent {__version__} · provider={agent.provider.name} · 输入 exit 退出")
        while True:
            try:
                line = input("\nyou> ").strip()
            except (EOFError, KeyboardInterrupt):
                print()
                return 0
            if not line:
                continue
            if line.lower() in {"exit", "quit"}:
                return 0
            respond(agent, line, trace=args.trace, stream=args.stream, prefix="agent> ")
    except ProviderError as exc:
        print(f"模型调用失败: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
