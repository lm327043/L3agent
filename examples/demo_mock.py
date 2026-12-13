"""离线演示：用 Mock 提供方把三个内置工具各跑一次，并打印每一步。

    python examples/demo_mock.py
"""

from __future__ import annotations

import sys
from pathlib import Path

# 允许直接从仓库根目录运行，无需安装
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from l3agent import Agent, MockProvider, build_default_registry  # noqa: E402
from l3agent.__main__ import print_trace  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
PROMPTS = [
    "现在几点？",
    "1 + 2 * 3 等于几？",
    "读取文件 examples/sample.txt",
]


def main() -> int:
    agent = Agent(provider=MockProvider(), tools=build_default_registry(ROOT))
    for prompt in PROMPTS:
        print(f"\n=== you> {prompt}")
        result = agent.run(prompt)
        print_trace(result)
        print(f"agent> {result.text}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
