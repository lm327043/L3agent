# L3agent

零依赖、可离线运行的最小 Agent 运行时骨架。

只用 Python 标准库：没有第三方包，没有构建步骤，克隆下来就能跑。
默认使用内置的离线 Mock 提供方，**不需要任何 API key 就能把“模型 → 工具 → 结果回填”整条链路跑通**。

| 特性 | 说明 |
| --- | --- |
| 零运行时依赖 | 仅标准库（`dataclasses` / `json` / `urllib` / `ast`），端侧移植友好 |
| 离线可跑 | `MockProvider` 确定性替身，不联网、不需要密钥 |
| 模型可替换 | `Provider` 抽象 + OpenAI 兼容实现（云端或本地推理服务通用） |
| 工具可扩展 | `Tool` = 名称 + 描述 + JSON Schema + 普通函数，注册表负责校验 |
| 循环可控 | 单轮最多 `max_steps` 次模型调用，工具报错不会炸掉循环 |
| 流式输出 | `run_stream()` 边生成边产出事件；OpenAI 兼容接口走 SSE，CLI `--stream` 边生成边打印 |
| 有测试有 CI | `unittest` 全离线测试 + GitHub Actions 多版本矩阵 |

## 快速开始

```bash
# 1. 单轮运行（离线 Mock）
python -m l3agent "现在几点？"

# 2. 打印每一步：模型输出 / 工具调用 / 工具结果
python -m l3agent --trace "1 + 2 * 3 等于几？"

# 3. 流式输出：边生成边打印
python -m l3agent --stream "现在几点？"

# 4. 列出内置工具
python -m l3agent --list-tools

# 5. 交互模式（输入 exit 退出）
python -m l3agent

# 6. 跑完整演示 + 测试
python examples/demo_mock.py
python examples/demo_stream.py
python -m unittest discover -s tests -v
```

可选安装（装成命令行工具）：

```bash
pip install -e .   # 之后可直接用 l3agent "..."
```

要求 Python ≥ 3.10。

## 目录结构

```
l3agent/
├── l3agent/
│   ├── __init__.py          # 公共 API 导出
│   ├── __main__.py          # CLI 入口：python -m l3agent
│   ├── agent.py             # 核心循环 + AgentConfig / RunResult / Step
│   ├── messages.py          # Message / ToolCall 及 OpenAI 兼容序列化
│   ├── providers/
│   │   ├── base.py          # Provider 抽象、ProviderResponse、ProviderError
│   │   ├── mock.py          # 离线确定性替身
│   │   └── openai_compat.py # OpenAI 兼容 HTTP 实现（urllib）
│   └── tools/
│       ├── base.py          # Tool / ToolRegistry / ToolError
│       └── builtin.py       # get_time / calculate / read_file
├── examples/demo_mock.py    # 离线演示脚本
├── examples/demo_stream.py  # 流式输出演示脚本
├── tests/test_agent.py      # 单元测试
├── .github/workflows/ci.yml # CI
└── pyproject.toml
```

## 核心循环

```
用户输入 → Provider.generate(messages, tools)
             ├─ 只有文本            → 结束，返回最终回答
             └─ 有 tool_calls       → 逐个执行工具 → 结果作为 tool 消息回填 → 再次调用模型
                                        （达到 max_steps 强制停下，stopped_reason="max_steps"）
```

工具执行失败（未注册、参数不合法、函数抛异常）不会中断循环，
而是以 `ERROR: ...` 文本作为工具结果交回模型，让模型有机会自我修正。

`Agent.run()` 等完整结果；`Agent.run_stream()` 走同一个循环，只是改用提供方的流式接口，
边生成边产出事件（见下文“流式输出”）。

## 接真实模型

`OpenAICompatProvider` 走标准 `/chat/completions`，云端服务和本地推理服务都能用：

| 环境变量 | 含义 | 默认值 |
| --- | --- | --- |
| `L3AGENT_BASE_URL` | 接口基础地址 | `https://api.openai.com/v1` |
| `L3AGENT_API_KEY` | 密钥，本地服务可留空 | 空 |
| `L3AGENT_MODEL` | 模型名 | `gpt-4o-mini` |

```bash
export L3AGENT_BASE_URL="http://localhost:8000/v1"
export L3AGENT_MODEL="your-model"
python -m l3agent --provider openai --trace "现在几点？"
```

密钥只从环境变量读取，不会出现在代码、异常信息或日志里。

## 流式输出

`Agent.run_stream()` 边生成边产出 `AgentEvent`，最后一个事件总是 `final`：

| 事件 `type` | 含义 | 字段 |
| --- | --- | --- |
| `text` | 模型输出的一段增量文本 | `text` |
| `tool_call` | 模型请求执行一个工具 | `tool_call` |
| `tool_result` | 一个工具执行完毕 | `tool_result` = (工具名, 结果内容) |
| `final` | 本轮结束 | `result` = 完整的 `RunResult` |

```python
from l3agent import Agent, MockProvider, build_default_registry

agent = Agent(provider=MockProvider(), tools=build_default_registry())
for event in agent.run_stream("现在几点？"):
    if event.type == "text":
        print(event.text, end="", flush=True)
    elif event.type == "final":
        print()
        print(event.result.stopped_reason)
```

命令行：

```bash
python -m l3agent --stream "现在几点？"                   # 边生成边打印
python -m l3agent --stream --trace "1 + 2 * 3 等于几？"   # 流式输出后，再打印每一步明细
python examples/demo_stream.py                           # 离线演示
```

### 提供方这一侧

`generate_stream(messages, tools)` 是一个生成器：每收到一段文本就 `yield` 它，
结束时 `return` 完整的 `ProviderResponse`（用 `response = yield from provider.generate_stream(...)` 取回）。
Agent 以 `return` 的完整结果为准，增量只用于边生成边展示。

- `OpenAICompatProvider` 发 `stream=true` 请求，按 SSE 协议边读边产出；工具调用按 `index` 累积分片，
  流结束后再解析。流被截断、服务端中途报错都会抛 `ProviderError`。
- `MockProvider` 把文本切成小块依次产出（`stream_chunk_size` / `stream_delay`）。
- 基类的默认实现退化为一次性调用 `generate()`，所以**只实现了 `generate()` 的提供方不用改代码
  就能用在流式循环里**，只是没有增量效果。

自己实现流式提供方：

```python
class MyProvider(Provider):
    def generate(self, messages, tools):
        ...

    def generate_stream(self, messages, tools):
        text = ""
        for piece in my_backend.stream(messages, tools):
            text += piece
            yield piece
        return ProviderResponse(text=text)
```

## 加一个工具

```python
from l3agent import Agent, MockProvider, Tool, ToolRegistry

def get_battery() -> str:
    return "87%"

registry = ToolRegistry([
    Tool(
        name="get_battery",
        description="读取设备电量百分比。",
        parameters={"type": "object", "properties": {}, "additionalProperties": False},
        handler=get_battery,
    )
])

agent = Agent(provider=MockProvider(), tools=registry)
print(agent.run("电量还有多少？").text)
```

注册表在执行前会校验必填参数、拒绝未知参数；返回非字符串会自动 JSON 编码。

## 扩展点

当前骨架刻意**不定死 “L3” 的具体语义**，先把四个切面留出来：

| 切面 | 现状 | 怎么扩展 |
| --- | --- | --- |
| 模型层 | `Provider` 抽象 + Mock / OpenAI 兼容两个实现 | 新增子类实现 `generate()`，例如端侧推理后端、分级路由（端侧小模型 + 云端大模型）；要流式输出再覆盖 `generate_stream()` |
| 工具层 | `ToolRegistry` + 3 个内置工具 | 注册自己的 `Tool`；需要审批/限权的工具可在 handler 外包一层策略 |
| 记忆层 | `Agent.history` 保存本进程内的多轮消息 | 换成带裁剪、摘要或持久化的实现，替换 `_remember()` |
| 策略层 | `AgentConfig`（system prompt / max_steps / keep_history） | 需要“关键动作需人工确认”之类的闸门时，在 `_run_tool()` 前插入检查 |

## 测试与 CI

```bash
python -m unittest discover -s tests -v
```

测试全部离线：工具校验与安全计算、受限读文件、Agent 循环（正常收敛 / 步数上限 / 工具报错回填）、
消息序列化、OpenAI 兼容请求构造与响应解析（`urlopen` 被 mock，不发真实请求）、
流式输出（SSE 解析、工具调用分片、截断与报错、事件序列、CLI `--stream`）。

CI 在 push 与 PR 上跑 Python 3.10–3.14 矩阵，并做一次离线冒烟运行。

## 当前限制

- `MockProvider` 只是规则匹配，**不具备任何真实模型能力**，仅用于验证链路。
- 没有持久化记忆：进程退出即丢失对话历史。
- `read_file` 限定在 root 目录内、单文件 ≤ 64 KB；`calculate` 只支持数字与 `+ - * / // % **`。
- 尚未提供并发工具执行、工具审批与审计日志。
