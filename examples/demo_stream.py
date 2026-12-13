"""离线演示：流式输出。Mock 提供方把文本切成小块依次产出，Agent 边生成边产出事件。

    python examples/demo_stream.py
"""

from __future__ import annotations

import sys
from pathlib import Path

# 允许直接从仓库根目录运行，无需安装
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from l3agent import Agent, MockProvider, build_default_registry  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
PROMPTS = [
    "现在几点？",
    "1 + 2 * 3 等于几？",
]


def main() -> int:
    # stream_delay 模拟生成速度，方便看清“边生成边打印”
    agent = Agent(
        provider=MockProvider(stream_delay=0.05),
        tools=build_default_registry(ROOT),
    )
    for prompt in PROMPTS:
        print(f"\n=== you> {prompt}")
        print("agent> ", end="", flush=True)
        for event in agent.run_stream(prompt):
            if event.type == "text":
                print(event.text, end="", flush=True)
            elif event.type == "tool_call":
                print(f"\n    -> tool {event.tool_call.name}({event.tool_call.arguments})", flush=True)
            elif event.type == "tool_result":
                name, content = event.tool_result
                print(f"    <- {name}: {content}", flush=True)
            elif event.type == "final":
                print(f"\n[stopped: {event.result.stopped_reason}]")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
