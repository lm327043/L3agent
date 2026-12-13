# L3Agent

[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

基于 **Pi SDK** 的长期维护型 CLI Coding Agent。仓库只包含 TypeScript 实现，直接使用 Pi 的 Agent 循环、模型与认证体系、内置工具、会话持久化、自动重试和上下文压缩。

## 功能

- 一次性命令与交互式终端
- 文本流式输出、工具调用状态及自动重试事件
- Pi 内置 `read` / `bash` / `edit` / `write` 等 Coding 工具
- 安全的 `calculate` / `get_time` Pi `customTools`
- 可配置 `--max-steps` 模型轮次预算
- 模型与 thinking level 选择
- 持久会话、`--continue`、自动压缩及分支感知上下文
- `--read-only` 检查和 `--no-session` 临时运行
- 面向自动化的 JSONL 事件流
- 可编程 TypeScript API，入口为 `src/index.ts`

## 环境与认证

- Node.js **22.19+**
- 至少一个已认证的 Pi Provider

默认复用 Pi 的 agent 目录，包括 `auth.json`、`models.json`、设置、技能、提示模板和上下文文件。可以先运行 `pi`，通过 `/login` 完成认证；也可以配置 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY` 等 Provider 环境变量。

```bash
l3agent --list-models
```

如需隔离配置，设置 `L3AGENT_AGENT_DIR` 指向另一个 Pi 兼容配置目录。

## 安装与运行

```bash
npm install --ignore-scripts
npm run build

node dist/cli.js "解释这个仓库"
node dist/cli.js --read-only "审查 src/"
node dist/cli.js --list-models
```

安装本地命令：

```bash
npm link

l3agent "这个项目是做什么的？"
l3agent --model anthropic/claude-sonnet-4-6 --thinking high
l3agent --continue
```

`l3pi` 暂时保留为同一命令的过渡别名。

## CLI

```text
-C, --cwd <dir>             工具执行和资源发现的工作目录
-m, --model <provider/id>   选择模型
-t, --thinking <level>      off / minimal / low / medium / high / xhigh / max
    --max-steps <n>         每次提示允许的模型轮次，默认 20，范围 1–1000
    --read-only             只启用检查工具及安全计算/时间工具
    --extensions            加载 Pi 扩展
-c, --continue              继续当前工作目录最近一次 L3Agent 会话
    --no-session           只在内存中保存历史
    --session-dir <dir>     自定义会话目录
    --json                  为一次性提示输出 JSONL
    --list-models           列出已认证模型
```

交互命令：

| 命令 | 作用 |
| --- | --- |
| `/help` | 显示帮助 |
| `/model` | 查看模型和 thinking level |
| `/tools` | 查看当前启用的工具 |
| `/session` | 查看会话 ID 和文件 |
| `/exit`、`/quit` | 退出 |

运行中按 Ctrl+C 中止当前提示；空闲时按 Ctrl+C 或 Ctrl+D 退出。

### 会话

默认保存在 `~/.l3agent/sessions`，按工作目录选择最近会话：

```bash
l3agent --continue "继续上一个任务"
l3agent --session-dir /path/to/sessions
l3agent --no-session "不要写入会话文件"
```

旧环境变量 `L3PI_AGENT_DIR` 和 `L3PI_SESSION_DIR` 仍兼容；新名称分别为 `L3AGENT_AGENT_DIR` 和 `L3AGENT_SESSION_DIR`。

### JSONL 自动化

```bash
l3agent --json --no-session "列出 package.json 中的 scripts" > events.jsonl
```

stdout 只包含 JSON 记录：`session_start`、`text`、`tool_start`、`tool_end`、`settled` 和 `result`。诊断信息写入 stderr。最终 `result` 包含完整回答、停止原因和会话 ID；达到轮次预算时 `stopReason` 为 `max_steps`。

## 架构

```text
src/cli.ts        命令入口、进程退出码和信号处理
src/options.ts    纯参数与模型引用解析
src/session.ts    ModelRuntime、资源、设置、会话和生命周期
src/runner.ts     一次性/交互共用的提示执行与轮次预算
src/repl.ts       交互输入与本地命令
src/presenter.ts  人类可读输出与 JSONL 事件
src/tools.ts      安全计算、本地时间及 Pi customTools
src/index.ts      可编程公共 API
```

Pi `AgentSession` 负责模型调用、工具执行、上下文、重试和压缩；本项目只负责 CLI 产品行为、宿主工具和生命周期。SDK 在当前 Node.js 进程内运行，不需要启动 Pi 子进程。

## 验证

```bash
npm run check
npm test
```

测试使用 Node 内置测试运行器，不调用真实模型。CI 在 Node.js 22.19 和 24 上执行依赖安装、TypeScript 严格检查及完整测试。

## 安全

默认 Coding 工具可以修改文件并执行命令，权限与当前 OS 用户相同。检查项目时使用 `--read-only`；需要强隔离时使用容器或沙箱。

扩展默认禁用，因为它们会在 Agent 进程内执行。只有使用 `--extensions` 时才加载 Pi 扩展。未知仓库中的上下文文件、技能和命令输出也应视为不可信输入。
