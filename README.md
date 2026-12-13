# L3Agent

[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

基于 **Pi SDK** 的长期维护型 CLI Coding Agent。仓库只包含 TypeScript 实现，直接使用 Pi 的 Agent 循环、模型与认证体系、内置工具、会话持久化、自动重试和上下文压缩。

包名是 `l3agent`，安装后的命令名是 **`l3a`**。

- 仓库：<https://github.com/lm327043/L3agent>
- 问题反馈：<https://github.com/lm327043/L3agent/issues>
- 许可证：MIT（见 [LICENSE](./LICENSE)）

## 功能

- 一次性命令与交互式终端
- 常驻守护进程：一次性提示自动转发、按配置复用会话，免每次启动开销
- 文本流式输出、工具调用状态及自动重试事件
- Pi 内置 `read` / `bash` / `edit` / `write` 等 Coding 工具
- 安全的 `calculate` / `get_time` Pi `customTools`
- 可配置 `--max-steps` 模型轮次预算
- 模型与 thinking level 选择，交互中可用 `/model`、`/thinking` 切换
- 管道 stdin 作为提示或上下文（`git diff | l3a "审查这个 diff"`）
- 每次提示与会话累计的 token / 成本统计（`/cost`、`--no-usage`）
- 持久会话、`--continue`、`/clear` 新会话、自动压缩及分支感知上下文
- 手动 `/compact` 压缩、`/skills` 列表、`/skill:<name>` 等技能与扩展命令透传
- `!command` 直接执行 shell（`!!command` 不计入上下文）
- `--read-only` 检查和 `--no-session` 临时运行
- 面向自动化的 JSONL 事件流
- 可编程 TypeScript API，入口为 `src/index.ts`

## 环境与认证

- Node.js **22.19+**
- 至少一个已认证的 Pi Provider

默认复用 Pi 的 agent 目录，包括 `auth.json`、`models.json`、设置、技能、提示模板和上下文文件。可以先运行 `pi`，通过 `/login` 完成认证；也可以配置 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY` 等 Provider 环境变量。

```bash
l3a --list-models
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

l3a "这个项目是做什么的？"
l3a --model anthropic/claude-sonnet-4-6 --thinking high
l3a --continue
```

`bin` 只暴露 `l3a` 一个命令；早先的 `l3agent` / `l3pi` 命令名不再提供。配置仍沿用 `L3AGENT_*` 环境变量和 `~/.l3agent/sessions` 会话目录，不受命令名变化影响。

### 单文件产物

`dist/cli.js` 由 esbuild 打包，**内联了 Pi SDK 及其传递依赖**，单文件即可运行：

```bash
node dist/cli.js --version   # 仅需 Node.js 22.19+，无 node_modules 也能运行
```

- 运行 CLI：只需 Node.js + 已认证的 Pi 配置目录（`~/.pi/agent` 或 `L3AGENT_AGENT_DIR`），不依赖安装目录中的 `node_modules`
- 作为库使用（`import { openAgent } from "l3agent"`）：`dist/index.js` 未打包，`@earendil-works/pi-coding-agent` 与 `typebox` 仍是 `dependencies`，`npm install l3agent` 后开箱即用
- 单独拷贝 `dist/cli.js` 到任意目录运行时，请一并带上 `dist/photon_rs_bg.wasm`（读图缩放用），并把文件改名为 `.mjs` 或放在含 `"type": "module"` 的目录中，避免 Node 的模块类型警告

## CLI

```text
-C, --cwd <dir>             工具执行和资源发现的工作目录
-m, --model <provider/id>   选择模型
-t, --thinking <level>      off / minimal / low / medium / high / xhigh / max
    --max-steps <n>         每次提示允许的模型轮次，默认 20，范围 1–1000
    --read-only             只启用检查工具及安全计算/时间工具
    --extensions            加载 Pi 扩展
    --no-mcp                不加载 MCP 服务器、tool search 与 codemode
    --trust                 本次运行信任该项目的 .pi 资源
    --no-trust              本次运行不加载该项目的 .pi 资源
    --tools <list>          只启用这些工具（逗号分隔，可重复）
    --exclude-tools <list>  禁用这些工具（逗号分隔，可重复）
-c, --continue              继续当前工作目录最近一次 L3Agent 会话
    --no-session           只在内存中保存历史
    --session-dir <dir>     自定义会话目录
    --json                  为一次性提示输出 JSONL
    --local                 即使守护进程在运行也在本进程执行
    --daemon                强制走守护进程，未运行则报错
    --idle-timeout <分钟>   守护进程空闲会话回收时间，0 表示不回收（默认 30）
    --no-stdin              忽略管道 stdin
    --no-usage              不打印每次提示的 [usage] 行
    --list-models           列出已认证模型
```

守护进程子命令：`l3a daemon start`（后台启动）、`l3a daemon stop`、`l3a daemon status`（未运行时退出码 1）、`l3a daemon run`（前台运行，供调试或服务管理器托管）。详见「守护进程」一节。

### 工具策略

`--tools` 与 `--exclude-tools` 直接透传给 Pi 的工具选择，语义与 Pi 一致：

- `--tools read,grep`：白名单，只启用匹配的工具；名称支持 `*` 通配。宿主工具 `calculate` / `get_time` 同样受白名单约束，需要保留就写进列表
- `--tools +bash` / `--tools -write`：只含 `+name` / `-name` 时不是白名单，而是在默认集合上增删；这类条目只能写精确名称，且不能与普通名称混用（混用会在启动前报用法错误）
- `--exclude-tools bash,write`：拒绝列表，在 `tools` 之后生效，同样支持通配
- 两个开关都可重复传入并累加；`--read-only` 与 `--tools` 互斥，`--exclude-tools` 可以和任一方组合

```bash
l3a --tools read,grep "只读地看看这个仓库"
l3a --exclude-tools bash,write "不要执行命令也不要改文件"
l3a --read-only --exclude-tools read "连读文件也不允许"
```

### MCP

内置 MCP 支持默认开启，不需要 `--extensions`。服务器配置与其他 MCP 客户端通用：

- `<agent 目录>/mcp.json`（默认 `~/.pi/agent/mcp.json`，可用 `L3AGENT_AGENT_DIR` 覆盖）
- 受信任项目的 `<cwd>/.pi/mcp.json`（是否加载遵循上文「项目信任」的规则）

```json
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] }
  }
}
```

- 工具名为 `mcp__<server>__<tool>`，在 `--tools` / `--exclude-tools` 里可用 `mcp__` 前缀控制
- `exposure` 四档：`codemode`（Pi 的默认，工具只在脚本里可见）、`deferred`（`tool_search` 按需加载）、`direct`（直接声明给模型）、`hidden`（不可达）
- **单文件产物没有 codemode**：独立拷贝 `dist/cli.js` 运行时，请把服务器的 `exposure` 设为 `deferred` 或 `direct`，否则 `codemode` 档的工具不可用
- 连接失败或需要登录的服务器会写到 stderr；OAuth 服务器需先在 Pi 里用 `/mcp` 完成登录（凭据存于 agent 目录的 `mcp-auth.json`，L3Agent 共用），L3Agent 本身不提供 `/mcp` 管理命令
- `--no-mcp` 可整体关闭这套集成（跳过 MCP、tool search 与 codemode）

交互命令：

| 命令 | 作用 |
| --- | --- |
| `/help` | 显示帮助 |
| `/model` | 查看当前模型、thinking level 和可用模型 |
| `/model <provider/id>` | 在当前会话内切换模型（不写全局默认） |
| `/thinking` | 查看当前 thinking level 和模型支持的档位 |
| `/thinking <level>` | 设置 thinking level（按模型能力自动收敛） |
| `/clear` | 在当前工作目录开启新会话，保留模型与 thinking level |
| `/compact [focus]` | 立即压缩历史，可给摘要一句重点提示；返回压缩前后的 token 数 |
| `/cost` | 查看当前会话的 token、成本和上下文占用 |
| `/tools` | 查看当前启用的工具 |
| `/skills` | 列出已安装技能及其调用方式 |
| `/session` | 查看会话 ID 和文件 |
| `/exit`、`/quit` | 退出 |

除此之外：

- **斜杠透传**：`/skill:<name>` 调用已安装技能，`/<name>` 命中提示模板或扩展命令时同样交给 Pi 处理；三者都未命中的 `/xxx` 只提示 `/help`，不会当成提示发给模型
- **`!command`**：直接执行 shell 命令并流式输出，结果计入上下文；`!!command` 执行但不计入上下文（与 Pi 的约定一致）
- `[compacting: manual]` 与压缩结果行由 Pi 的压缩事件驱动；历史里没有可切分的消息段时，Pi 会回 `Nothing to compact (session too small)`，这不是错误

运行中按 Ctrl+C 中止当前提示；空闲时按 Ctrl+C 或 Ctrl+D 退出。

### 管道输入

stdin 不是终端时，L3Agent 会读取全部管道内容：

```bash
git diff | l3a "审查这个 diff"        # 管道内容 + 空行 + 提示
cat error.log | l3a                   # 管道内容即提示，按一次性模式运行
cat error.log | l3a --json            # 同上，输出 JSONL
l3a --no-stdin "忽略管道"             # 明确不读 stdin
```

管道内容为空或只有空白时视为没有输入；stdin 读取失败时按无输入处理，不会挂起。`--json` 允许提示来自 stdin。

### Token 与成本

每次提示结束后，stderr 会打印一行用量（`--no-usage` 可关闭）：

```text
[usage] 12,340 in / 1,205 out · cache 8,000r / 0w · $0.0412 · ctx 37.0% (74,000/200,000)
```

数据来自 Pi 的 `session.getSessionStats()`（聚合并压缩掉的历史，反映实际计费）和 `session.getContextUsage()`。金额是模型目录价估算，个别 provider 上报实际计费时以 provider 为准。交互中 `/cost` 给出会话累计明细。

### 会话

默认保存在 `~/.l3agent/sessions`，按工作目录选择最近会话：

```bash
l3a --continue "继续上一个任务"
l3a --session-dir /path/to/sessions
l3a --no-session "不要写入会话文件"
```

旧环境变量 `L3PI_AGENT_DIR` 和 `L3PI_SESSION_DIR` 仍兼容；新名称分别为 `L3AGENT_AGENT_DIR` 和 `L3AGENT_SESSION_DIR`。

### JSONL 自动化

```bash
l3a --json --no-session "列出 package.json 中的 scripts" > events.jsonl
```

stdout 只包含 JSON 记录：`session_start`、`text`、`tool_start`、`tool_end`、`settled` 和 `result`。诊断信息写入 stderr。最终 `result` 包含完整回答、停止原因和会话 ID；达到轮次预算时 `stopReason` 为 `max_steps`。

`result` 还包含用量字段（`--no-usage` 只影响人类可读输出，JSONL 始终携带）：

| 字段 | 含义 |
| --- | --- |
| `usage` | 本次提示消耗的 `input` / `output` / `cacheRead` / `cacheWrite` / `total` token 与 `cost` |
| `sessionUsage` | 会话累计的同名字段 |
| `context` | 上下文占用 `{ tokens, contextWindow, percent }`，无法估算时省略 |

## 守护进程

L3Agent 可以作为常驻守护进程运行，一次性提示默认优先转发给它，避免每次提示都重新加载 SDK、MCP 和会话的开销：

```bash
l3a daemon start        # 后台启动（detached），返回时守护进程已就绪
l3a daemon status       # pid、版本、运行时长、缓存会话数；未运行时退出码 1
l3a daemon stop         # 优雅停止（IPC shutdown，超时后按 pid 终止）
l3a daemon run          # 前台运行，日志直接打到 stderr，适合 systemd 等服务管理器

l3a "解释这个仓库"           # 守护进程在运行 → 转发；不在运行 → 自动回退到本进程
l3a --daemon "解释这个仓库"   # 强制走守护进程，未运行则报错
l3a --local "解释这个仓库"    # 强制本进程执行
```

行为约定：

- **会话复用**：守护进程按配置指纹（cwd、模型、thinking、工具策略、只读、会话选项等）缓存会话；相同配置的后续提示复用同一会话，`sessionUsage` 持续累计，等价于始终开着 `--continue`。不同配置各自独立会话
- **串行与并行**：同一会话上的提示排队串行执行；不同会话之间互不影响
- **空闲回收**：会话默认空闲 30 分钟后关闭（`--idle-timeout`，0 表示不回收）；`daemon stop` 会关闭全部会话
- **输出一致**：守护进程无损转发 `AgentSessionEvent`，客户端用本地同一套 presenter 渲染，人类输出与 `--json` JSONL（含 `session_start`、`result`、usage 字段）与本进程运行一致
- **中断**：客户端 Ctrl+C 断开连接，守护进程会中止该请求的会话运行
- **交互式 REPL 不转发**：`l3a` 无提示词进入的交互模式始终在本进程运行（斜杠命令、readline 都是宿主侧行为）
- **凭据**：守护进程使用启动它时的环境与 Pi 认证目录；之后修改 API key / `auth.json` 需要 `l3a daemon stop && l3a daemon start` 才会生效

进程与通信：

- 端点是本机 IPC：Windows 为命名管道（`\\.\pipe\l3agent-<hash>`），其他平台为 Unix socket（权限 0600），不接受网络连接；协议为 JSONL，记录类型有 `prompt` / `ping` / `shutdown` 请求与 `hello` / `event` / `result` / `pong` / `error` 响应
- 状态目录默认 `~/.l3agent/daemon`（可用 `L3AGENT_DAEMON_DIR` 覆盖），包含端点、`daemon.json`（pid、端点、启动时间）和 `daemon.log`（`daemon start` 的 stdout/stderr）
- 目录或端点按状态目录隔离，多套配置互不影响；重复 `daemon start` / `daemon run` 会检测到已有实例，不会起第二个

## 架构

```text
src/cli.ts        命令入口、进程退出码和信号处理
src/options.ts    纯参数与模型引用解析
src/stdin.ts      管道 stdin 读取与一次性/交互判定
src/session.ts    ModelRuntime、资源、设置、会话和生命周期
src/controller.ts 当前 agent、订阅与提示执行的唯一持有者（/clear 换会话）
src/runner.ts     一次性/交互共用的提示执行、轮次预算与用量差值
src/repl.ts       交互输入与本地命令
src/repl-commands.ts  REPL 行的纯解析
src/usage.ts      token / 成本快照、差值与格式化
src/presenter.ts  人类可读输出与 JSONL 事件
src/daemon/protocol.ts  IPC 请求/响应记录与会话配置指纹
src/daemon/paths.ts     端点、状态文件与日志路径
src/daemon/server.ts    IPC 服务、会话缓存、串行执行与空闲回收
src/daemon/client.ts    连接、无损事件转发与 ping/shutdown
src/daemon/lifecycle.ts daemon run / start / stop / status
src/tools.ts      安全计算、本地时间及 Pi customTools
src/index.ts      可编程公共 API
scripts/build.mjs esbuild 单文件打包（内联 Pi SDK，jiti 外置 + Pi 扩展 alias 补丁）
```

Pi `AgentSession` 负责模型调用、工具执行、上下文、重试和压缩；本项目只负责 CLI 产品行为、宿主工具和生命周期。SDK 在当前 Node.js 进程内运行，不需要启动 Pi 子进程。

## 验证

```bash
npm run check
npm test
```

构建：`npm run build` = `tsc`（类型声明、库入口、测试产物）+ `scripts/build.mjs`（单文件 CLI）。打包脚本可选参数：

```bash
node scripts/build.mjs --no-minify   # 保留可读代码，便于调试
node scripts/build.mjs --sourcemap   # 额外生成 dist/cli.js.map（体积很大，默不生成）
```

测试使用 Node 内置测试运行器，不调用真实模型。CI 在 Node.js 22.19 和 24 上执行依赖安装、TypeScript 严格检查及完整测试，并额外执行一次打包冒烟测试。

## 打包与发布

产物是一个标准 npm tarball，只包含 `dist/`（不含测试产物）、`src/`（供 source map 调试）、`README.md`、`LICENSE` 和 `package.json`。项目以 **MIT** 许可发布（`package.json` 的 `license` 字段为 `MIT`，版权人见根目录 `LICENSE`）。

CLI 入口 `dist/cli.js` 是 esbuild 打包的单文件 ESM（约 8.2 MB，已压缩；未压缩约 15.3 MB，2333 个模块），内联 Pi SDK，tarball 约 2.8 MB。`@earendil-works/pi-coding-agent` 与 `typebox` 仍保留在 `dependencies` 中，保证未打包的库入口 `dist/index.js` 安装后零额外配置可用；CLI 本身不依赖这份依赖树。

单文件模式的已知限制：

- 读图缩放不使用 worker 线程，自动回退到进程内 Photon（需要 `dist/photon_rs_bg.wasm`；缺失时图片会被省略并提示 `[Image omitted: ...]`）
- Pi 的 codemode 沙箱需要 `quickjs-wasi` 的 wasm 与 worker 入口，单文件产物中不可用；仅在 `--extensions` 加载了使用 codemode 的 Pi 扩展时才会涉及
- `--extensions` 可以正常工作，但扩展加载依赖磁盘上的包：jiti 在打包时保持 external，Pi 的扩展 alias 指向已安装的 `@earendil-works/pi-coding-agent`，`typebox` 也从磁盘解析。因此**独立拷贝的 `dist/cli.js`（无 `node_modules`）无法加载扩展**，会直接报出缺少的包；通过 npm 安装的 `l3a` 不受影响。扩展自身的依赖仍需用户安装。
- 扩展加载失败（单个扩展）不会中断运行，错误会打印到 stderr：`Extension failed to load: <path>` 加原因。

```bash
npm run pack:smoke   # 构建 → npm pack → 校验包内容 → 临时目录安装 → 运行已安装的 CLI
npm pack             # 只生成 l3agent-<version>.tgz
```

`npm run pack:smoke` 是发布前的门禁，会确认：

- tarball 含 `dist/cli.js`、`dist/photon_rs_bg.wasm`、`dist/index.js`、类型声明、`README.md` 和 `LICENSE`
- 安装后的包仍声明 Pi SDK 依赖（库入口可用）
- 单独拷贝的 `dist/cli.js` 在没有 `node_modules` 的临时目录中可运行（验证单文件自包含）
- 安装后的包声明 `license: MIT` 且附带 `LICENSE` 文件
- 测试文件、构建脚本和 workflow 不会泄漏进包
- `bin` 指向的文件存在且带 shebang
- 安装后的 `l3a --version` 与 `package.json` 版本一致

版本号只在 `package.json` 维护，CLI 通过 `src/version.ts` 读取，并有测试防止漂移。

发布流程（`.github/workflows/release.yml`）：推送 `v<version>` 标签后，先执行检查、测试和打包冒烟测试，校验标签与 `package.json` 版本一致，上传 tarball 为构件；随后在配置了 `NPM_TOKEN` secret 时执行 `npm publish --provenance`，并创建 GitHub Release。仓库名未加 `private` 字段即可发布，若不希望对外发布请恢复 `"private": true`。

安装发布包：

```bash
npm install -g l3agent
l3a "解释这个仓库"

npx --package l3agent l3a "解释这个仓库"
```

npm 包页面会通过 `package.json` 的 `repository` / `homepage` / `bugs` 字段链接到 GitHub 仓库、README 和 issue 列表。

## 安全

默认 Coding 工具可以修改文件并执行命令，权限与当前 OS 用户相同。检查项目时使用 `--read-only`；需要强隔离时使用容器或沙箱。

扩展默认禁用，因为它们会在 Agent 进程内执行。只有使用 `--extensions` 时才加载 Pi 扩展。未知仓库中的上下文文件、技能和命令输出也应视为不可信输入。

Pi 加载扩展失败时不会抛错，只把错误收集到 `extensionErrors`。L3Agent 会在启动后把每条失败写到 stderr（`Extension failed to load: <path>` 加原因），因此扩展未生效时不会静默。

### 项目信任

项目自带的 `.pi` 资源（`settings.json`、`mcp.json`、`extensions`、`skills`）以及目录链上的 `.agents/skills` 属于**受信任才加载**的内容。判定顺序与 Pi 一致：

1. `--trust` / `--no-trust` 显式覆盖，只对本次运行生效
2. 项目里没有需要管控的资源时，默认信任
3. agent 目录 `trust.json` 中已有的决定（与 Pi 共用同一份文件）
4. 全局设置 `defaultProjectTrust`：`always` 信任，`never` 不信任，`ask` 在没有 UI 的一次性 / JSON 运行中按**不信任**处理

资源被跳过时会在 stderr 打印一行说明，可用 `--trust` 放行。L3Agent 目前不弹交互式信任询问，交互式 REPL 同样按不信任处理；扩展的 `project_trust` 处理器也不参与判定（SDK 未从包根导出该入口）。`session_start` 事件带有 `projectTrusted` 字段供自动化判断。
