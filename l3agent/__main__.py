"""命令行入口：``python -m l3agent``。

    python -m l3agent "现在几点"                 # 离线 Mock，单轮
    python -m l3agent --trace "1 + 2 * 3 等于几"  # 打印每一步模型输出与工具结果
    python -m l3agent --list-tools               # 列出内置工具
    python -m l3agent                            # 交互模式
    python -m l3agent --provider openai "..."    # 走 OpenAI 兼容接口（读环境变量）
"""

from __future__ import annotations

import argparse
import sys
from typing import Sequence

from . import __version__
from .agent import Agent, AgentConfig, RunResult
from .providers import MockProvider, OpenAICompatProvider, Provider, ProviderError
from .tools import ToolRegistry, build_default_registry


def build_agent(provider_name: str = "mock", max_steps: int = 6) -> Agent:
    provider: Provider = OpenAICompatProvider() if provider_name == "openai" else MockProvider()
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


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="l3agent",
        description="零依赖的最小 Agent 运行时骨架（默认使用离线 Mock 提供方）。",
    )
    parser.add_argument("prompt", nargs="*", help="交给 Agent 的一句话；留空则进入交互模式")
    parser.add_argument("--provider", choices=("mock", "openai"), default="mock")
    parser.add_argument("--max-steps", type=int, default=6, help="单轮最多模型调用次数（默认 6）")
    parser.add_argument("--trace", action="store_true", help="打印每一步模型输出与工具结果")
    parser.add_argument("--list-tools", action="store_true", help="列出已注册工具后退出")
    parser.add_argument("--version", action="version", version=f"l3agent {__version__}")
    args = parser.parse_args(argv)

    registry: ToolRegistry = build_default_registry()

    if args.list_tools:
        for spec in registry.specs():
            function = spec["function"]
            print(f"- {function['name']}: {function['description']}")
        return 0

    agent = Agent(
        provider=OpenAICompatProvider() if args.provider == "openai" else MockProvider(),
        tools=registry,
        config=AgentConfig(max_steps=args.max_steps),
    )

    prompt = " ".join(args.prompt).strip()
    try:
        if prompt:
            result = agent.run(prompt)
            if args.trace:
                print_trace(result)
            else:
                print(result.text)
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
            result = agent.run(line)
            if args.trace:
                print_trace(result)
            else:
                print(f"agent> {result.text}")
    except ProviderError as exc:
        print(f"模型调用失败: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
